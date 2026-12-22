// supabase_* tools: everything about the Supabase projects on the Hangar servers.

import { savingsFor } from '../savings.ts';
import { groupRef } from '../groups.ts';
import { serverName as serverNameOf } from '../nodes.ts';
import { agent } from '../agent.ts';
import { audit, db, type Project } from '../db.ts';
import { newToken } from '../auth.ts';
import * as P from '../projects.ts';
import * as fns from '../functions.ts';
import * as smtp from '../smtp.ts';
import { backupHistory, backupProject, backupsConfigured, backupStatus } from '../backups.ts';
import { startUpgrade, upgradePlan } from '../upgrades.ts';
import { pitrStatus, setPitr } from '../pitr.ts';
import { projectStats } from '../stats.ts';
import * as mig from '../migrate.ts';
import { HttpError } from '../errors.ts';
import { isAdmin } from '../scope.ts';
import { type Ctx, type Tool, confirmArg, failoverArgs, failoverTool, need, projectArg, str, waitFor } from './tool.ts';

// The project a call is about: the token's project if it reaches only one.
export function projectOf(args: Record<string, any>, ctx: Ctx): Project {
  const slug = str(args.project) || ctx.onlyProject || '';
  if (!slug) throw new HttpError(400, 'MCP_PROJECT_REQUIRED');
  return P.projectForUser(ctx.user, slug);
}

function running(args: Record<string, any>, ctx: Ctx) {
  const p = projectOf(args, ctx);
  if (p.status !== 'running')
    throw new HttpError(409, 'MCP_PROJECT_NOT_RUNNING', { project: p.slug, status: p.status });
  return p;
}

const sql = async <T = Record<string, unknown>>(
  slug: string,
  query: string,
  readOnly = false,
  parameters?: unknown[],
) => (await agent<{ rows: T[] }>('POST', `/projects/${slug}/sql`, { query, readOnly, parameters }, 180_000)).rows;

function projectInfo(p: Project) {
  const apps = db.prepare('SELECT slug FROM apps WHERE supabase_project = ?').all(p.slug) as { slug: string }[];
  return {
    slug: p.slug,
    server: p.server_id ? (serverNameOf(p.server_id) ?? 'main') : 'main',
    components: P.componentsOf(p),
    // Components it runs but has not used lately (turn off with supabase_manage_project action components, if the user agrees).
    unused_components: savingsFor(p).map((x) => ({ component: x.component, saves_mb: x.mb, days_without_use: x.days })),
    name: p.name,
    group: groupRef(p),
    status: p.status,
    status_message: p.status_message || undefined,
    url: P.publicUrl(p),
    // Where the API gateway listens on its server; with proxy mode none, the user's proxy forwards here.
    local_address: P.localAddress(p),
    domains: [p.domain, ...P.extraDomains(p)].filter(Boolean),
    linked_apps: apps.map((a) => a.slug),
    created_at: p.created_at,
  };
}

// ---- Auth settings: friendly names <-> the project's GoTrue env ----

// [name, env key, Auth's default, description]
const RATE_LIMITS: [string, string, number, string][] = [
  ['emails_per_hour', 'RATE_LIMIT_EMAIL_SENT', 30, 'E-mails of the whole project per hour (default 30).'],
  ['signups_and_codes', 'RATE_LIMIT_OTP', 30, 'Sign-ups and requested codes or links, per visitor in 5 minutes.'],
  ['verifications', 'RATE_LIMIT_VERIFY', 30, 'Codes and links tried, per visitor in 5 minutes.'],
  ['token_refreshes', 'RATE_LIMIT_TOKEN_REFRESH', 150, 'Sign-ins and session refreshes, per visitor in 5 minutes.'],
  ['anonymous_signins_per_hour', 'RATE_LIMIT_ANONYMOUS_USERS', 30, 'Anonymous sign-ins, per visitor in an hour.'],
];

const PROVIDERS = ['google', 'github', 'apple', 'azure', 'discord', 'gitlab'];
const bool = (v: unknown) => v === true || v === 'true';

async function authConfig(p: Project) {
  const s = await P.readSettings(p);
  return {
    site_url: s.SITE_URL,
    redirect_urls: String(s.ADDITIONAL_REDIRECT_URLS ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
    signup_enabled: !bool(s.DISABLE_SIGNUP),
    email_signup: bool(s.ENABLE_EMAIL_SIGNUP),
    email_confirmation_required: !bool(s.ENABLE_EMAIL_AUTOCONFIRM),
    anonymous_signins: bool(s.ENABLE_ANONYMOUS_USERS),
    manual_linking: bool(s.ENABLE_MANUAL_LINKING),
    google_skip_nonce_check: bool(s.EXTERNAL_SKIP_NONCE_CHECK),
    // Empty in projects that never set them: Auth's defaults.
    email_otp_expiry_seconds: Number(s.MAILER_OTP_EXP) || 86_400,
    email_otp_length: Number(s.MAILER_OTP_LENGTH) || 6,
    audit_log_in_database: !bool(s.AUDIT_LOG_DISABLE_POSTGRES),
    // null: kept without end.
    audit_log_keep_days: Number(s.HANGAR_AUTH_LOG_DAYS) || null,
    rate_limits: Object.fromEntries(RATE_LIMITS.map(([name, env, def]) => [name, Number(s[env]) || def])),
    jwt_expiry_seconds: Number(s.JWT_EXPIRY) || null,
    smtp: {
      host: s.SMTP_HOST,
      port: s.SMTP_PORT,
      user: s.SMTP_USER,
      sender_email: s.SMTP_ADMIN_EMAIL,
      sender_name: s.SMTP_SENDER_NAME,
      password_set: s.SMTP_PASS === true,
    },
    providers: Object.fromEntries(
      PROVIDERS.map((x) => {
        const K = x.toUpperCase();
        return [
          x,
          {
            enabled: bool(s[`${K}_ENABLED`]),
            client_id: s[`${K}_CLIENT_ID`] || '',
            secret_set: s[`${K}_SECRET`] === true,
            callback_url: `${P.publicUrl(p)}/auth/v1/callback`,
          },
        ];
      }),
    ),
  };
}

function mailTemplatesView(r: { templates: P.MailTemplate[] }, type = '') {
  const list = r.templates.filter((t) => !type || t.type === type);
  if (!list.length) throw new HttpError(400, 'MAIL_TEMPLATE_UNKNOWN', { template: type });
  return {
    // Their own text when not customized; the defaults themselves are left out.
    templates: list.map(({ default_subject: _s, default_body: _b, variables, ...t }) => ({
      ...t,
      variables: variables.map((v) => `{{ .${v} }}`),
    })),
  };
}

// ---- tools ----

export function supabaseTools(): Tool[] {
  const t: Tool[] = [
    {
      name: 'supabase_list_projects',
      title: 'List Supabase projects',
      description:
        'Lists the Supabase projects on the Hangar servers (each is a full self-hosted Supabase: Postgres, Auth, Storage, Realtime, Edge Functions) with their address and state.',
      input: { type: 'object', properties: {} },
      read: true,
      limited: 'project',
      run: async (_a, ctx) => P.listProjects(ctx.user).map(projectInfo),
    },
    {
      name: 'supabase_get_project',
      title: 'Get Supabase project',
      description:
        "A project's state, API URL, addresses, linked apps and its client keys (publishable and legacy anon; safe in browsers, protected by RLS). Use the URL and keys in apps; for apps in Hangar, link the project with app_create/app_update (supabase_project) instead of copying keys.",
      input: { type: 'object', properties: { project: projectArg } },
      read: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = projectOf(a, ctx);
        const keys = p.status === 'running' ? await P.projectKeys(p, false).catch(() => null) : null;
        return {
          ...projectInfo(p),
          publishable_key: keys?.SUPABASE_PUBLISHABLE_KEY ?? null,
          anon_key: keys?.ANON_KEY ?? null,
        };
      },
    },
    {
      name: 'supabase_get_secret_keys',
      title: 'Get secret keys',
      description:
        "A project's secret key and legacy service_role key. They bypass RLS: only for server-side code the user controls, never in a browser or a public repo. Apps in Hangar get them as env variables with app_update supabase_secret: true; prefer that.",
      input: { type: 'object', properties: { project: projectArg } },
      limited: 'project',
      run: async (a, ctx) => {
        const p = running(a, ctx);
        const k = await P.projectKeys(p, true);
        audit(ctx.user.id, 'mcp.project.keys', p.slug);
        return { secret_key: k.SUPABASE_SECRET_KEY, service_role_key: k.SERVICE_ROLE_KEY };
      },
    },
    {
      name: 'supabase_create_project',
      title: 'Create Supabase project',
      description:
        'Creates a new Supabase project with its own database, Auth, Storage, Realtime and Edge Functions, at https://<domain>. Takes about 15-60 seconds; this call waits up to 50 s, then returns the state (call supabase_get_project until status is running). The shared SMTP is applied if the admin set it to.',
      input: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Display name.' },
          slug: {
            type: 'string',
            description: 'Short unique name: 3-32 lowercase letters, digits and dashes, starting with a letter.',
          },
          domain: {
            type: 'string',
            description:
              'Address of the API and Studio, e.g. api.example.com, or a short name ("todo-api" -> todo-api.<default domain>). Default: <slug>.<default domain>. Check DNS with hangar_check_domain.',
          },
          server: {
            type: 'string',
            description:
              'Optional: which server it runs on (see hangar_status servers; mind their free memory, a project needs ~0.4 GB). Default: the main server.',
          },
          realtime: { type: 'boolean', description: 'Shortcut for components.realtime.' },
          cpus: {
            type: 'number',
            description:
              'Optional CPU cap per service in cores (e.g. 0.5, 1). Users with a quota get their per-resource maximum by default and cannot go above it (hangar_status quota).',
          },
          components: {
            type: 'object',
            description:
              'Which Supabase services the project runs (only what the app needs: each costs memory). Presets as in the panel: database only {} (all false); lite {auth}; standard {auth, rest, storage} (the default); full (all true). auth = sign-up/sign-in (~10-30 MB); rest = Data API, supabase.from() (~130 MB); storage = files (~85 MB); imgproxy = image transformations, needs storage (~60 MB); realtime = supabase.channel(), postgres changes/broadcast/presence (~250 MB). The database and gateway always run; Studio, SQL tools and Edge Functions start when needed. Change later with supabase_manage_project (action components).',
            properties: {
              auth: { type: 'boolean' },
              rest: { type: 'boolean' },
              storage: { type: 'boolean' },
              imgproxy: { type: 'boolean' },
              realtime: { type: 'boolean' },
            },
          },
        },
        required: ['name', 'slug'],
      },
      run: async (a, ctx) => {
        const p = await P.createProject(ctx.user, {
          name: a.name,
          slug: a.slug,
          domain: a.domain,
          server: a.server,
          realtime: a.realtime === true,
          components: a.components,
          cpus: a.cpus,
        });
        audit(ctx.user.id, 'mcp.project.create', p.slug);
        await waitFor(() => P.getProject(p.slug)?.status !== 'creating', 50_000);
        const now = P.getProject(p.slug)!;
        return {
          ...projectInfo(now),
          ...(now.status === 'creating'
            ? { next: 'Still being created; call supabase_get_project in a little while.' }
            : {}),
        };
      },
    },
    {
      name: 'supabase_manage_project',
      title: 'Start, stop or restart project; turn Realtime on or off',
      description:
        'Starts, stops or restarts a project (a stopped project uses no memory; its data stays), or changes which Supabase services it runs: action components with components {auth, rest, storage, imgproxy, realtime} (only the ones to change; see supabase_create_project for what each does). realtime_on / realtime_off are shortcuts. Turning a service off makes the app features that use it fail (auth: sign-in; rest: supabase.from(); storage: files).',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          action: { type: 'string', enum: ['start', 'stop', 'restart', 'components', 'realtime_on', 'realtime_off'] },
          components: {
            type: 'object',
            properties: {
              auth: { type: 'boolean' },
              rest: { type: 'boolean' },
              storage: { type: 'boolean' },
              imgproxy: { type: 'boolean' },
              realtime: { type: 'boolean' },
            },
          },
        },
        required: ['action'],
      },
      limited: 'project',
      run: async (a, ctx) => {
        const p = projectOf(a, ctx);
        if (a.action === 'components' || a.action === 'realtime_on' || a.action === 'realtime_off') {
          if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
          const want = a.action === 'components' ? a.components : { realtime: a.action === 'realtime_on' };
          const r = await P.setComponents(ctx.user, p, want);
          return { ...projectInfo(P.getProject(p.slug)!), components: r };
        }
        await P.projectAction(ctx.user, p, need(a, 'action'));
        await P.waitForJob(p.slug);
        return projectInfo(P.getProject(p.slug)!);
      },
    },
    {
      name: 'supabase_delete_project',
      title: 'Delete project',
      description:
        'Deletes a project with all its data, files and settings. A final backup is taken first if backups are set up. Ask the user before calling.',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          confirm: confirmArg('project'),
          skip_backup: { type: 'boolean', description: 'Do not take the final backup.' },
        },
        required: ['project', 'confirm'],
      },
      destructive: true,
      run: async (a, ctx) => {
        const p = projectOf(a, ctx);
        await P.deleteProject(ctx.user, p, a.confirm, { skipBackup: a.skip_backup === true });
        await P.waitForJob(p.slug);
        return { deleted: !P.getProject(p.slug) };
      },
    },
    {
      name: 'supabase_clone_project',
      title: 'Copy project',
      description:
        'Makes a new project from a project as it is now: database (with Auth users), Storage files, Edge Functions and their secrets, Auth settings; new keys. Use it for a staging copy, then supabase_diff_schema to bring schema changes back.',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          name: { type: 'string' },
          slug: { type: 'string' },
          domain: { type: 'string', description: 'Default: <slug>.<default domain>.' },
        },
        required: ['project', 'name', 'slug'],
      },
      run: async (a, ctx) => {
        const src = projectOf(a, ctx);
        const p = await P.cloneProject(ctx.user, src, { name: a.name, slug: a.slug, domain: a.domain });
        await waitFor(() => P.getProject(p.slug)?.status !== 'creating', 50_000);
        const now = P.getProject(p.slug)!;
        return {
          ...projectInfo(now),
          ...(now.status === 'creating' ? { next: 'Still copying; call supabase_get_project in a little while.' } : {}),
        };
      },
    },

    // ---- database ----
    {
      name: 'supabase_execute_sql',
      title: 'Run SQL',
      description:
        "Runs SQL on the project's Postgres and returns the rows. For schema changes use supabase_apply_migration (tracked). read_only (always on for read-only tokens) runs one statement in a read-only transaction as a read-only role that can read every table. Never read server files or run OS commands through SQL.",
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          query: { type: 'string' },
          read_only: { type: 'boolean' },
          parameters: { type: 'array', description: 'Values for $1, $2…' },
        },
        required: ['query'],
      },
      readOnlyOk: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = running(a, ctx);
        return sql(
          p.slug,
          need(a, 'query'),
          ctx.readOnly || a.read_only === true,
          Array.isArray(a.parameters) ? a.parameters : undefined,
        );
      },
    },
    {
      name: 'supabase_apply_migration',
      title: 'Apply migration',
      description:
        'Applies a DDL migration in one transaction and records it in supabase_migrations (like `supabase migration`). Use it for tables, columns, indexes, RLS policies, functions, triggers. Always enable RLS on new public tables and add policies.',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          name: { type: 'string', description: 'snake_case name, e.g. create_todos.' },
          query: { type: 'string', description: 'The SQL.' },
        },
        required: ['name', 'query'],
      },
      limited: 'project',
      run: async (a, ctx) => {
        const p = running(a, ctx);
        const query = need(a, 'query');
        const name = need(a, 'name')
          .replace(/[^A-Za-z0-9_\- ]/g, '_')
          .slice(0, 100);
        const tag = `$hangar_${newToken(9).replace(/[^A-Za-z0-9]/g, '')}$`;
        if (query.includes(tag)) throw new HttpError(400, 'MIGRATION_RESERVED_MARKER');
        await sql(
          p.slug,
          `create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (version text not null primary key);
alter table supabase_migrations.schema_migrations add column if not exists statements text[];
alter table supabase_migrations.schema_migrations add column if not exists name text;`,
        );
        await sql(
          p.slug,
          `begin;
${query};
insert into supabase_migrations.schema_migrations (version, name, statements)
values (to_char(clock_timestamp(), 'YYYYMMDDHH24MISSMS'), ${tag}${name}${tag}, array[${tag}${query}${tag}]);
commit;`,
        );
        audit(ctx.user.id, 'mcp.migration', p.slug, name);
        return { applied: name };
      },
    },
    {
      name: 'supabase_list_migrations',
      title: 'List migrations',
      description: 'The migrations applied to the project (version and name).',
      input: { type: 'object', properties: { project: projectArg } },
      read: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = running(a, ctx);
        try {
          return await sql(
            p.slug,
            'select version, name from supabase_migrations.schema_migrations order by version',
            true,
          );
        } catch (e) {
          if (/does not exist|42P01/.test((e as Error).message)) return [];
          throw e;
        }
      },
    },
    {
      name: 'supabase_list_tables',
      title: 'List tables',
      description:
        'Tables with their columns, primary keys, row estimate and whether RLS is on. Default schema: public.',
      input: {
        type: 'object',
        properties: { project: projectArg, schemas: { type: 'array', items: { type: 'string' } } },
      },
      read: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = running(a, ctx);
        const schemas = Array.isArray(a.schemas) && a.schemas.length ? a.schemas.map(String) : ['public'];
        return sql(
          p.slug,
          `select n.nspname as schema, c.relname as name, c.relrowsecurity as rls_enabled, c.reltuples::bigint as rows_estimate,
             (select json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'nullable', not a.attnotnull,
                'default', pg_get_expr(d.adbin, d.adrelid)) order by a.attnum)
              from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
              where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
             (select json_agg(a.attname) from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
              where i.indrelid = c.oid and i.indisprimary) as primary_key
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where c.relkind in ('r', 'p') and n.nspname = any($1) order by 1, 2`,
          true,
          [schemas],
        );
      },
    },
    {
      name: 'supabase_list_extensions',
      title: 'List extensions',
      description: 'Postgres extensions: installed ones with their schema, and available ones.',
      input: { type: 'object', properties: { project: projectArg } },
      read: true,
      limited: 'project',
      run: async (a, ctx) =>
        sql(
          running(a, ctx).slug,
          `select e.name, e.default_version, x.extversion as installed_version, n.nspname as schema, e.comment
           from pg_available_extensions e left join pg_extension x on x.extname = e.name left join pg_namespace n on n.oid = x.extnamespace order by (x.extname is null), e.name`,
          true,
        ),
    },
    {
      name: 'supabase_generate_types',
      title: 'Generate TypeScript types',
      description:
        'TypeScript types of the database (like `supabase gen types typescript`), for supabase-js: createClient<Database>(…).',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          schemas: { type: 'array', items: { type: 'string' }, description: 'Default: public.' },
        },
      },
      read: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = running(a, ctx);
        const q =
          Array.isArray(a.schemas) && a.schemas.length ? `?schemas=${encodeURIComponent(a.schemas.join(','))}` : '';
        return agent<{ types: string }>('GET', `/projects/${p.slug}/types${q}`);
      },
    },
    {
      name: 'supabase_get_advisors',
      title: 'Security and performance advice',
      description:
        "Supabase's database linter (splinter): security problems (tables without RLS, exposed views, mutable search_path…) and performance problems (missing indexes on foreign keys…), each with how to fix it. Run it after schema changes.",
      input: {
        type: 'object',
        properties: { project: projectArg, type: { type: 'string', enum: ['security', 'performance', 'all'] } },
      },
      read: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = running(a, ctx);
        const rows = (await agent<{ rows: { categories: string[] }[] }>('GET', `/projects/${p.slug}/lints`)).rows;
        const want = str(a.type) || 'all';
        return want === 'all' ? rows : rows.filter((r) => r.categories?.includes(want.toUpperCase()));
      },
    },
    {
      name: 'supabase_get_logs',
      title: 'Get service logs',
      description:
        "Recent logs of one of the project's services: api (gateway), postgres, auth, storage, realtime, functions (Edge Functions runtime), rest (PostgREST).",
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          service: { type: 'string', enum: ['api', 'postgres', 'auth', 'storage', 'realtime', 'functions', 'rest'] },
          minutes: { type: 'integer', description: 'How far back (default 60, max 1440).' },
          lines: { type: 'integer', description: 'At most this many lines (default 300).' },
        },
        required: ['service'],
      },
      read: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = projectOf(a, ctx);
        const svc = {
          api: 'api-gw',
          postgres: 'db',
          auth: 'auth',
          storage: 'storage',
          realtime: 'realtime',
          functions: 'functions',
          rest: 'rest',
        }[need(a, 'service')];
        if (!svc) throw new HttpError(400, 'MCP_LOG_SERVICE_UNKNOWN');
        const since = new Date(
          Date.now() - Math.min(Math.max(Number(a.minutes) || 60, 1), 1440) * 60_000,
        ).toISOString();
        const lines = Math.min(Math.max(Number(a.lines) || 300, 1), 2000);
        return agent<{ text: string }>(
          'GET',
          `/projects/${p.slug}/logs/${svc}?lines=${lines}&since=${encodeURIComponent(since)}`,
        );
      },
    },

    // ---- Auth ----
    {
      name: 'supabase_get_auth_config',
      title: 'Get Auth settings',
      description:
        "The project's Auth settings: site URL, allowed redirect URLs, sign-up, e-mail confirmation, anonymous sign-ins, account linking, e-mail code length and lifetime, rate limits, JWT expiry, SMTP and OAuth providers (secrets are only reported as set or not). The e-mails' texts: supabase_get_email_templates.",
      input: { type: 'object', properties: { project: projectArg } },
      read: true,
      limited: 'project',
      run: async (a, ctx) => authConfig(running(a, ctx)),
    },
    {
      name: 'supabase_update_auth_config',
      title: 'Update Auth settings',
      description:
        'Changes Auth settings; only the fields given change. For an app at https://app.example.com set site_url to it and add "https://app.example.com/**" to redirect_urls, or e-mail links and OAuth sign-in will not come back to the app. E-mail confirmation needs working SMTP (use_shared_smtp applies Hangar\'s shared SMTP). To let anonymous users keep their account by linking Google or Apple (linkIdentity), turn on manual_linking and the provider. Auth restarts for a few seconds.',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          site_url: { type: 'string' },
          redirect_urls: {
            type: 'array',
            items: { type: 'string' },
            description: 'Replaces the list. Wildcards like https://app.example.com/** are allowed.',
          },
          signup_enabled: { type: 'boolean' },
          email_signup: { type: 'boolean' },
          email_confirmation_required: { type: 'boolean' },
          anonymous_signins: { type: 'boolean' },
          manual_linking: {
            type: 'boolean',
            description:
              'Signed-in users, anonymous ones too, may link another sign-in method with linkIdentity() and remove one with unlinkIdentity().',
          },
          google_skip_nonce_check: {
            type: 'boolean',
            description: 'For native Google sign-in on iOS, whose SDK puts its own nonce in the ID token.',
          },
          email_otp_expiry_seconds: {
            type: 'integer',
            description: 'How long e-mail links and codes work (default 86400; 3600 on supabase.com).',
          },
          email_otp_length: { type: 'integer', description: 'Digits of an e-mail code, 6 to 10.' },
          audit_log_in_database: {
            type: 'boolean',
            description: 'Whether Auth also writes its events to auth.audit_log_entries (default true).',
          },
          audit_log_keep_days: {
            type: 'integer',
            description:
              'Hangar deletes events older than this from auth.audit_log_entries once a day (1 to 3650; 0: keep all, the default).',
          },
          jwt_expiry_seconds: { type: 'integer' },
          rate_limits: {
            type: 'object',
            description:
              "Only the ones given change. A visitor is an IP address: requests from an app's own server count as one visitor.",
            properties: Object.fromEntries(
              RATE_LIMITS.map(([name, , , description]) => [name, { type: 'integer', description }]),
            ),
          },
          use_shared_smtp: { type: 'boolean', description: "Apply Hangar's shared SMTP (Hangar settings → E-mail)." },
          smtp: {
            type: 'object',
            properties: {
              host: { type: 'string' },
              port: { type: 'integer' },
              user: { type: 'string' },
              password: { type: 'string' },
              sender_email: { type: 'string' },
              sender_name: { type: 'string' },
            },
          },
          providers: {
            type: 'object',
            description:
              'e.g. {"google": {"enabled": true, "client_id": "…", "secret": "…"}}. Providers: google, github, apple, azure, discord, gitlab. client_id takes several IDs separated by commas (web first, then iOS and Android). Apple needs no secret when only native sign-in (ID tokens) is used. Callback URL to register at the provider: <project url>/auth/v1/callback.',
            additionalProperties: {
              type: 'object',
              properties: { enabled: { type: 'boolean' }, client_id: { type: 'string' }, secret: { type: 'string' } },
            },
          },
        },
      },
      limited: 'project',
      run: async (a, ctx) => {
        const p = running(a, ctx);
        const v: Record<string, unknown> = {};
        if (a.site_url !== undefined) v.SITE_URL = str(a.site_url);
        if (Array.isArray(a.redirect_urls)) v.ADDITIONAL_REDIRECT_URLS = a.redirect_urls.map(String).join(',');
        if (a.signup_enabled !== undefined) v.DISABLE_SIGNUP = !a.signup_enabled;
        if (a.email_signup !== undefined) v.ENABLE_EMAIL_SIGNUP = !!a.email_signup;
        if (a.email_confirmation_required !== undefined) v.ENABLE_EMAIL_AUTOCONFIRM = !a.email_confirmation_required;
        if (a.anonymous_signins !== undefined) v.ENABLE_ANONYMOUS_USERS = !!a.anonymous_signins;
        if (a.manual_linking !== undefined) v.ENABLE_MANUAL_LINKING = !!a.manual_linking;
        if (a.google_skip_nonce_check !== undefined) v.EXTERNAL_SKIP_NONCE_CHECK = !!a.google_skip_nonce_check;
        if (a.email_otp_expiry_seconds !== undefined) v.MAILER_OTP_EXP = Number(a.email_otp_expiry_seconds);
        if (a.email_otp_length !== undefined) v.MAILER_OTP_LENGTH = Number(a.email_otp_length);
        if (a.audit_log_in_database !== undefined) v.AUDIT_LOG_DISABLE_POSTGRES = !a.audit_log_in_database;
        if (a.jwt_expiry_seconds !== undefined) v.JWT_EXPIRY = Number(a.jwt_expiry_seconds);
        if (a.audit_log_keep_days !== undefined)
          v.HANGAR_AUTH_LOG_DAYS = Number(a.audit_log_keep_days) === 0 ? '' : Number(a.audit_log_keep_days);
        if (a.rate_limits && typeof a.rate_limits === 'object')
          for (const [name, env] of RATE_LIMITS)
            if (a.rate_limits[name] !== undefined) v[env] = Number(a.rate_limits[name]);
        if (a.smtp && typeof a.smtp === 'object') {
          const m = {
            host: 'SMTP_HOST',
            port: 'SMTP_PORT',
            user: 'SMTP_USER',
            password: 'SMTP_PASS',
            sender_email: 'SMTP_ADMIN_EMAIL',
            sender_name: 'SMTP_SENDER_NAME',
          } as const;
          for (const [k, env] of Object.entries(m)) if (a.smtp[k] !== undefined) v[env] = String(a.smtp[k]);
        }
        if (a.providers && typeof a.providers === 'object')
          for (const [name, cfg] of Object.entries(a.providers as Record<string, any>)) {
            if (!PROVIDERS.includes(name)) throw new HttpError(400, 'AUTH_PROVIDER_UNKNOWN', { provider: name });
            const K = name.toUpperCase();
            if (cfg?.enabled !== undefined) v[`${K}_ENABLED`] = !!cfg.enabled;
            if (cfg?.client_id !== undefined) v[`${K}_CLIENT_ID`] = String(cfg.client_id);
            if (cfg?.secret !== undefined) v[`${K}_SECRET`] = String(cfg.secret);
          }
        if (a.use_shared_smtp === true) await smtp.applyToProject(ctx.user, p);
        if (Object.keys(v).length) await P.writeSettings(ctx.user, p, v);
        return authConfig(p);
      },
    },

    {
      name: 'supabase_get_email_templates',
      title: 'Get Auth e-mail templates',
      description:
        "The e-mails Auth sends: subject, HTML body, the variables each one can use and whether it differs from Auth's own text. Sign-in e-mails: confirmation, invite, magic_link, email_change, recovery, reauthentication. Security notices, sent only while enabled: password_changed, email_changed, phone_changed, identity_linked, identity_unlinked, mfa_factor_enrolled, mfa_factor_unenrolled.",
      input: {
        type: 'object',
        properties: { project: projectArg, type: { type: 'string', description: 'Only this e-mail.' } },
      },
      read: true,
      limited: 'project',
      run: async (a, ctx) => mailTemplatesView(await P.readMailTemplates(running(a, ctx)), str(a.type)),
    },
    {
      name: 'supabase_update_email_templates',
      title: 'Update Auth e-mail templates',
      description:
        'Changes the subject and HTML body of the e-mails Auth sends, and turns security notices on or off; only the fields given change. Go template syntax: {{ .ConfirmationURL }} is the link, {{ .Token }} the code to type in, {{ .Data.name }} a field of the user metadata; supabase_get_email_templates lists the variables of each e-mail. A template that does not parse or uses an unknown variable is refused. An empty string puts back the default. E-mails need working SMTP. Auth restarts for a few seconds.',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          templates: {
            type: 'object',
            description:
              'e.g. {"confirmation": {"subject": "Welcome", "body": "<h2>Your code: {{ .Token }}</h2>"}, "identity_linked": {"enabled": true}}',
            additionalProperties: {
              type: 'object',
              properties: {
                subject: { type: 'string' },
                body: { type: 'string', description: 'HTML, at most 256 KB.' },
                enabled: { type: 'boolean', description: 'Security notices only.' },
              },
            },
          },
        },
        required: ['templates'],
      },
      limited: 'project',
      run: async (a, ctx) => {
        const r = await P.writeMailTemplates(ctx.user, running(a, ctx), a.templates);
        return {
          templates: mailTemplatesView(r).templates.filter((t) => Object.hasOwn(a.templates, t.type)),
        };
      },
    },

    // ---- Edge Functions ----
    {
      name: 'supabase_list_functions',
      title: 'List Edge Functions',
      description:
        'Edge Functions of the project with version and entrypoint, the names of their secrets, and whether JWT checking is on.',
      input: { type: 'object', properties: { project: projectArg } },
      read: true,
      limited: 'project',
      run: async (a, ctx) => fns.functionsStatus(running(a, ctx)),
    },
    {
      name: 'supabase_get_function',
      title: 'Get Edge Function code',
      description: 'The files of one Edge Function.',
      input: { type: 'object', properties: { project: projectArg, name: { type: 'string' } }, required: ['name'] },
      read: true,
      limited: 'project',
      run: async (a, ctx) => fns.getFunction(running(a, ctx), need(a, 'name')),
    },
    {
      name: 'supabase_deploy_function',
      title: 'Deploy Edge Function',
      description:
        'Creates or updates an Edge Function (Deno; supabase-js via "npm:@supabase/supabase-js@2" or "jsr:@supabase/supabase-js@2"). SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are available as env; other secrets with supabase_set_function_secrets. Live at <project url>/functions/v1/<name> right after this returns.',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          name: { type: 'string', description: 'Function name: lowercase letters, digits, dashes.' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: { name: { type: 'string' }, content: { type: 'string' } },
              required: ['name', 'content'],
            },
          },
          entrypoint: { type: 'string', description: 'Default index.ts.' },
          import_map: { type: 'string', description: 'Path of an import map / deno.json among the files.' },
          verify_jwt: {
            type: 'boolean',
            description: 'Require a valid user/anon JWT (project-wide on Hangar). Turn off for public webhooks.',
          },
        },
        required: ['name', 'files'],
      },
      limited: 'project',
      run: async (a, ctx) =>
        fns.deployFunction(
          ctx.user,
          running(a, ctx),
          need(a, 'name'),
          { files: a.files, entrypoint: a.entrypoint, importMapPath: a.import_map, verifyJwt: a.verify_jwt },
          'mcp',
        ),
    },
    {
      name: 'supabase_delete_function',
      title: 'Delete Edge Function',
      description: 'Deletes an Edge Function.',
      input: { type: 'object', properties: { project: projectArg, name: { type: 'string' } }, required: ['name'] },
      destructive: true,
      limited: 'project',
      run: async (a, ctx) => fns.deleteFunction(ctx.user, running(a, ctx), need(a, 'name')),
    },
    {
      name: 'supabase_set_function_secrets',
      title: 'Set Edge Function secrets',
      description:
        'Sets and/or removes Edge Function secrets (env variables of all functions of the project, e.g. STRIPE_SECRET_KEY). Values are never returned; the runtime restarts.',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          set: { type: 'object', additionalProperties: { type: 'string' } },
          unset: { type: 'array', items: { type: 'string' } },
        },
      },
      limited: 'project',
      run: async (a, ctx) => fns.setSecrets(ctx.user, running(a, ctx), { set: a.set, unset: a.unset }),
    },
    {
      name: 'supabase_invoke_function',
      title: 'Call Edge Function',
      description:
        'Calls an Edge Function through the project gateway with the anon key (like a browser would) and returns status, time and body.',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          name: { type: 'string' },
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
          body: { type: 'string', description: 'Request body (JSON text).' },
        },
        required: ['name'],
      },
      limited: 'project',
      run: async (a, ctx) => fns.invokeFunction(running(a, ctx), need(a, 'name'), { method: a.method, body: a.body }),
    },

    // ---- Storage ----
    {
      name: 'supabase_list_buckets',
      title: 'List Storage buckets',
      description: 'Storage buckets with whether they are public, size limit and allowed file types.',
      input: { type: 'object', properties: { project: projectArg } },
      read: true,
      limited: 'project',
      run: async (a, ctx) =>
        sql(
          running(a, ctx).slug,
          `select b.id, b.public, b.file_size_limit, b.allowed_mime_types, (select count(*) from storage.objects o where o.bucket_id = b.id) as objects from storage.buckets b order by b.id`,
          true,
        ),
    },
    {
      name: 'supabase_create_bucket',
      title: 'Create Storage bucket',
      description:
        'Creates a Storage bucket. Public buckets serve files at <project url>/storage/v1/object/public/<bucket>/<path> without a key; access to private ones is controlled with RLS policies on storage.objects (add them with supabase_apply_migration).',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          id: { type: 'string', description: 'Bucket name.' },
          public: { type: 'boolean' },
          file_size_limit: { type: 'integer', description: 'Bytes.' },
          allowed_mime_types: { type: 'array', items: { type: 'string' }, description: 'e.g. ["image/*"]' },
        },
        required: ['id'],
      },
      limited: 'project',
      run: async (a, ctx) => {
        const p = running(a, ctx);
        const id = need(a, 'id');
        if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(id)) throw new HttpError(400, 'BUCKET_NAME_INVALID');
        await sql(
          p.slug,
          `insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ($1, $1, $2, $3, $4)`,
          false,
          [
            id,
            a.public === true,
            a.file_size_limit ?? null,
            Array.isArray(a.allowed_mime_types) ? a.allowed_mime_types : null,
          ],
        );
        audit(ctx.user.id, 'mcp.storage.bucket', p.slug, id);
        return { created: id };
      },
    },
    {
      name: 'supabase_delete_bucket',
      title: 'Delete Storage bucket',
      description: 'Deletes an empty bucket (delete its files first).',
      input: { type: 'object', properties: { project: projectArg, id: { type: 'string' } }, required: ['id'] },
      destructive: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = running(a, ctx);
        const id = need(a, 'id');
        const [{ n }] = await sql<{ n: number }>(
          p.slug,
          'select count(*)::int as n from storage.objects where bucket_id = $1',
          true,
          [id],
        );
        if (n) throw new HttpError(409, 'BUCKET_NOT_EMPTY', { count: n });
        await sql(p.slug, 'delete from storage.buckets where id = $1', false, [id]);
        return { deleted: id };
      },
    },

    // ---- addresses, backups, versions, limits, stats ----
    {
      name: 'supabase_manage_domains',
      title: 'Project addresses',
      description:
        "Lists, adds or removes a project's addresses, or makes one the main address (used in e-mail links; Auth and Storage restart). Certificates are automatic once DNS points at the project's server (hangar_check_domain with its server).",
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          action: { type: 'string', enum: ['list', 'add', 'remove', 'set_primary'] },
          domain: { type: 'string' },
        },
        required: ['action'],
      },
      readOnlyOk: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = projectOf(a, ctx);
        const act = need(a, 'action');
        if (act !== 'list' && ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        if (act === 'add') await P.addDomain(ctx.user, p, a.domain);
        if (act === 'remove') await P.removeDomain(ctx.user, p, need(a, 'domain'));
        if (act === 'set_primary') await P.setPrimaryDomain(ctx.user, p, a.domain, true);
        const now = P.getProject(p.slug)!;
        return { primary: now.domain, domains: [now.domain, ...P.extraDomains(now)].filter(Boolean) };
      },
    },
    {
      name: 'supabase_backup',
      title: 'Back up project',
      description:
        'Takes an encrypted backup now (database, files, settings) or lists the backups. Restoring needs the private key: the user does it in the panel.',
      input: {
        type: 'object',
        properties: { project: projectArg, action: { type: 'string', enum: ['run', 'list'] } },
        required: ['action'],
      },
      readOnlyOk: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = projectOf(a, ctx);
        if (need(a, 'action') === 'list')
          return { configured: (await backupStatus()).configured, backups: backupHistory(p.slug, 20) };
        if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        return backupProject(p.slug, 'manual', ctx.user.id);
      },
    },
    {
      name: 'supabase_pitr',
      title: 'Point-in-time recovery',
      description:
        'Status of point-in-time recovery, or turn it on/off (the database restarts for a few seconds). When on, any moment since it was turned on can be restored as a new project from the panel (needs the backup private key).',
      input: {
        type: 'object',
        properties: { project: projectArg, action: { type: 'string', enum: ['status', 'enable', 'disable'] } },
        required: ['action'],
      },
      readOnlyOk: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = projectOf(a, ctx);
        const act = need(a, 'action');
        if (act === 'status') return pitrStatus(p);
        if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        return setPitr(ctx.user, p, act === 'enable');
      },
    },
    {
      name: 'supabase_failover',
      title: 'Failover of a project',
      description:
        'Failover (optional): the project has a ready copy on a second server, which starts it by itself within about two and a half minutes when the first one is lost; never on both at once. Its database is copied live and moves along, with the apps linked to it (turning it on or off restarts the database once). Storage files on the disk (filesOnDisk) are copied every 15 seconds, in a bucket none can be missing. The two servers are paired in the panel (Settings → Servers). Actions: status (where it runs, whether the copy is ready, what would move along, what is in the way), protect {way_back?} (also changes way_back), unprotect, switch (moves it to the other server now, also the way back; visitors wait a few seconds, nothing is lost). Admin only.',
      input: {
        type: 'object',
        properties: { project: projectArg, ...failoverArgs },
        required: ['action'],
      },
      admin: true,
      readOnlyOk: true,
      run: async (a, ctx) => failoverTool({ kind: 'project', x: projectOf(a, ctx) }, a, ctx),
    },
    {
      name: 'supabase_upgrade',
      title: 'Supabase version',
      description:
        "The project's Supabase version and what an upgrade changes (plan), or start the upgrade (backup first; the project is offline for a few minutes; there is no automatic way back once new containers ran). Ask the user before start.",
      input: {
        type: 'object',
        properties: { project: projectArg, action: { type: 'string', enum: ['plan', 'start'] } },
        required: ['action'],
      },
      readOnlyOk: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = projectOf(a, ctx);
        if (need(a, 'action') === 'plan') return upgradePlan(p);
        if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        await startUpgrade(ctx.user, p);
        return { started: true, next: 'Call supabase_get_project until status is running again.' };
      },
    },
    {
      name: 'supabase_get_stats',
      title: 'Project statistics',
      description:
        'Requests, client (4xx) and server (5xx) errors, requests per API, database and Storage size, over 24h, 7d or 30d.',
      input: {
        type: 'object',
        properties: { project: projectArg, range: { type: 'string', enum: ['24h', '7d', '30d'] } },
      },
      read: true,
      limited: 'project',
      run: async (a, ctx) => {
        const s = projectStats(projectOf(a, ctx), str(a.range) || '24h');
        return {
          range: s.range,
          total: s.total,
          api: s.api,
          size: s.latestSize,
          series_step_seconds: s.step,
          series: s.series.filter((x) => x.n),
        };
      },
    },
    {
      name: 'supabase_limits',
      title: 'Resource limits',
      description: "The project's memory limit per service and CPU cap, or set them (admin). Changed services restart.",
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          action: { type: 'string', enum: ['get', 'set'] },
          memory: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Per service: {"db": "2g", "realtime": "256m"}; "" = default.',
          },
          cpus: { type: 'string', description: 'Cores per service, e.g. "1"; "" = no limit.' },
        },
        required: ['action'],
      },
      readOnlyOk: true,
      limited: 'project',
      run: async (a, ctx) => {
        const p = projectOf(a, ctx);
        if (need(a, 'action') === 'get') return agent('GET', `/projects/${p.slug}/limits`);
        if (!isAdmin(ctx.user) || ctx.readOnly) throw new HttpError(403, 'MCP_LIMITS_ADMIN_ONLY');
        return P.setLimits(ctx.user, p, { memory: a.memory, cpus: a.cpus });
      },
    },
    {
      name: 'supabase_diff_schema',
      title: 'Schema difference (staging -> live)',
      description:
        "The SQL that turns the target project's schema into the source project's (tables, columns, indexes, RLS policies, functions, triggers, grants; no data), made with Supabase's pg-delta engine. Show it to the user, then supabase_apply_schema_diff.",
      input: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Target (live) project.' },
          source: { type: 'string', description: 'Source (staging) project.' },
        },
        required: ['project', 'source'],
      },
      read: true,
      run: async (a, ctx) => {
        const target = running(a, ctx);
        const source = P.projectForUser(ctx.user, need(a, 'source'));
        if ((source.server_id ?? null) !== (target.server_id ?? null))
          throw new HttpError(400, 'PROJECTS_DIFFERENT_SERVERS');
        const plan = await agent<{ id: string }>(
          'POST',
          `/projects/${target.slug}/schema-diff`,
          { source: source.slug },
          15 * 60_000,
        );
        (await import('../nodes.ts')).rememberPlan(plan.id, target.server_id);
        return plan;
      },
    },
    {
      name: 'supabase_apply_schema_diff',
      title: 'Apply schema difference',
      description:
        'Applies a plan from supabase_diff_schema to the target project, after a backup. Ask the user first; set allow_data_loss only if they agreed to dropped tables/columns.',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          plan_id: { type: 'string' },
          confirm: confirmArg('project'),
          allow_data_loss: { type: 'boolean' },
        },
        required: ['project', 'plan_id', 'confirm'],
      },
      destructive: true,
      run: async (a, ctx) => {
        const p = running(a, ctx);
        if (a.confirm !== p.slug) throw new HttpError(400, 'MCP_CONFIRM_SLUG_MISMATCH');
        let backup = null;
        if (await backupsConfigured()) {
          const r = await backupProject(p.slug, 'manual', ctx.user.id);
          if (r.status !== 'ok') throw new HttpError(500, 'MCP_PRE_CHANGE_BACKUP_FAILED', { detail: r.message });
          backup = r.prefix;
        }
        const r = await agent(
          'POST',
          `/schema-diff/${encodeURIComponent(need(a, 'plan_id'))}/apply`,
          { allowDataLoss: a.allow_data_loss === true },
          60 * 60_000,
        );
        audit(ctx.user.id, 'project.schema_apply', p.slug, `mcp${backup ? ` (backup ${backup})` : ''}`);
        return { ...(r as object), backup };
      },
    },
    {
      name: 'supabase_search_docs',
      title: 'Search Supabase docs',
      description:
        "Searches Supabase's documentation (guides, API references, troubleshooting) and returns the matching pages' text. Use it before writing Supabase code you are unsure about.",
      input: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer', description: 'Default 3, max 8.' } },
        required: ['query'],
      },
      read: true,
      limited: 'project',
      external: true,
      run: async (a) => {
        const res = await fetch('https://supabase.com/docs/api/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: 'query($q: String!, $n: Int) { searchDocs(query: $q, limit: $n) { nodes { title href content } } }',
            variables: { q: need(a, 'query'), n: Math.min(Math.max(Number(a.limit) || 3, 1), 8) },
          }),
          signal: AbortSignal.timeout(20_000),
        });
        const j = (await res.json()) as {
          data?: { searchDocs?: { nodes: { title: string; href: string; content: string }[] } };
        };
        return (j.data?.searchDocs?.nodes ?? []).map((n) => ({
          title: n.title,
          url: n.href,
          content: n.content.slice(0, 12_000),
        }));
      },
    },

    // ---- supabase.com <-> Hangar (admins) ----
    {
      name: 'supabase_cloud_list_projects',
      title: 'List supabase.com projects',
      description:
        "Projects in the user's supabase.com account (Supabase Cloud), with the access token saved in Hangar. For moving projects between supabase.com and Hangar.",
      input: { type: 'object', properties: {} },
      read: true,
      admin: true,
      external: true,
      run: async () => {
        if (!mig.hasToken()) throw new HttpError(400, 'MCP_SUPABASE_TOKEN_MISSING');
        return mig.cloudProjects();
      },
    },
    {
      name: 'supabase_cloud_import',
      title: 'Move a supabase.com project here',
      description:
        'Copies a supabase.com project into a NEW Hangar project: database (with Auth users), Storage files, Edge Functions, Auth settings. The supabase.com project is only read. Runs in the background (supabase_cloud_move_status). Secret values cannot be read from supabase.com; they come back as todo_for_user.',
      input: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'supabase.com project ref.' },
          db_password: { type: 'string', description: "The supabase.com project's database password (ask the user)." },
          name: { type: 'string' },
          slug: { type: 'string' },
          domain: { type: 'string' },
          server: {
            type: 'string',
            description:
              'Optional: which server the new project goes to (see hangar_status servers). Default: the main server.',
          },
        },
        required: ['ref', 'db_password'],
      },
      admin: true,
      external: true,
      run: async (a, ctx) =>
        mig.startImport(ctx.user, {
          ref: a.ref,
          dbPassword: a.db_password,
          name: a.name,
          slug: a.slug,
          domain: a.domain,
          server: a.server,
        }),
    },
    {
      name: 'supabase_cloud_export',
      title: 'Move a project to supabase.com',
      description:
        'Copies a Hangar project into an EXISTING, EMPTY supabase.com project (database, files, Edge Functions with secrets, Auth settings). The Hangar project is not changed.',
      input: {
        type: 'object',
        properties: {
          project: projectArg,
          ref: { type: 'string' },
          db_password: { type: 'string' },
          force: { type: 'boolean', description: 'Only if the user agrees to load into a non-empty project.' },
        },
        required: ['project', 'ref', 'db_password'],
      },
      admin: true,
      external: true,
      run: async (a, ctx) =>
        mig.startExport(ctx.user, {
          project: a.project,
          ref: a.ref,
          dbPassword: a.db_password,
          force: a.force === true,
        }),
    },
    {
      name: 'supabase_cloud_move_status',
      title: 'Move status',
      description:
        'Progress and result of a move between supabase.com and Hangar (log, errors, and what the user still has to do). Without id: recent moves.',
      input: { type: 'object', properties: { id: { type: 'string' } } },
      read: true,
      admin: true,
      run: async (a) => (str(a.id) ? mig.getJob(str(a.id)) : mig.listJobs().slice(0, 10)),
    },
  ];
  return t;
}
