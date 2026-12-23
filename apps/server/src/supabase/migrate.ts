// Moving projects between supabase.com and Hangar, either way.
//
// Hangar does the heavy part on the server (database dump/load the way the
// Supabase CLI does it, Storage files, Edge Functions, Auth settings); an AI
// agent can drive it through the MCP tools and prompts (mcp/supabase.ts), or a
// person through the panel. supabase.com is reached with the user's personal
// access token (Management API) and the project's database password.

import { randomBytes } from 'node:crypto';
import { createSupabaseApiPlatform } from '@supabase/mcp-server-supabase/platform/api';
import { agent } from '../lib/agent.ts';
import { audit, db, kvGet, kvSet, type Project, type User } from '../lib/db.ts';

// The project's API from this process: localhost on the main server, its
// address (https) on a joined server.
function gatewayUrl(p: Project) {
  if (!p.server_id) return `http://127.0.0.1:${p.gw_port}`;
  if (!p.domain)
    throw new Error('This project is on another server and has no domain. Add a domain to copy its files.');
  return `https://${p.domain}`;
}
import { decrypt, encrypt } from '../users/security.ts';
import {
  createProject,
  getProject,
  projectKeys,
  publicUrl,
  readMailTemplates,
  settingValues,
  splitList,
  waitForJob,
  writeMailTemplates,
  writeSettings,
  type MailTemplate,
} from './projects.ts';
import { HttpError } from '../lib/errors.ts';
import { config } from '../lib/config.ts';
import * as fns from './functions.ts';
import { functionFiles } from './function-files.ts';
import { log as logger } from '../../../agent/src/lib/log.ts';

const API = config.supabaseApi;
const REF_RE = /^[a-z]{20}$/;

// ---- access token ----

export function hasToken() {
  return !!kvGet('supabase_token');
}

function token(): string {
  const v = kvGet('supabase_token');
  if (!v) throw new HttpError(400, 'SUPABASE_TOKEN_MISSING');
  return decrypt(v);
}

async function sb<T = any>(method: string, path: string, body?: unknown, tok = token()): Promise<T> {
  const res = await fetch(`${API}/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${tok}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (res.status === 401) throw new HttpError(400, 'SUPABASE_TOKEN_INVALID');
  if (!res.ok)
    throw new HttpError(502, 'SUPABASE_API_ERROR', {
      method,
      path: path.split('?')[0],
      status: res.status,
      detail: text.slice(0, 300),
    });
  return (text ? JSON.parse(text) : null) as T;
}

export async function saveToken(user: User, raw: unknown) {
  const tok = typeof raw === 'string' ? raw.trim() : '';
  if (!/^sbp_[A-Za-z0-9_]{20,}$/.test(tok)) throw new HttpError(400, 'SUPABASE_TOKEN_FORMAT');
  const projects = await sb<unknown[]>('GET', '/projects', undefined, tok);
  kvSet('supabase_token', encrypt(tok));
  audit(user.id, 'migration.token', '', 'saved');
  return { projects: projects.length };
}

export function removeToken(user: User) {
  db.prepare(`DELETE FROM kv WHERE key = 'supabase_token'`).run();
  audit(user.id, 'migration.token', '', 'removed');
}

export type CloudProject = {
  ref: string;
  name: string;
  region: string;
  status: string;
  createdAt: string;
  postgres: string;
};

export async function cloudProjects(): Promise<CloudProject[]> {
  const list = await sb<any[]>('GET', '/projects');
  return list.map((p) => ({
    ref: p.id ?? p.ref,
    name: p.name,
    region: p.region,
    status: p.status,
    createdAt: p.created_at,
    postgres: p.database?.version ?? '',
  }));
}

function checkRef(ref: unknown): string {
  if (typeof ref !== 'string' || !REF_RE.test(ref)) throw new HttpError(400, 'SUPABASE_REF_INVALID');
  return ref;
}

// ---- jobs ----

type Step = { at: string; text: string; tone?: 'ok' | 'warn' | 'error' };
export type Job = {
  id: string;
  kind: 'import' | 'export';
  ref: string;
  project: string;
  // partial: it ran to the end, but with warnings (SQL errors in the load,
  // files or functions that did not copy): not a clean move.
  status: 'running' | 'done' | 'partial' | 'failed';
  startedAt: string;
  finishedAt?: string;
  steps: Step[];
  todo: string[];
  error?: string;
};

const jobs = new Map<string, Job>();

function loadJobs(): Job[] {
  return JSON.parse(kvGet('migrations') ?? '[]') as Job[];
}
function persist(job: Job) {
  const all = loadJobs().filter((j) => j.id !== job.id);
  all.unshift(job);
  kvSet('migrations', JSON.stringify(all.slice(0, 20)));
}

export function listJobs(): Job[] {
  const saved = loadJobs();
  return saved.map(
    (j) =>
      jobs.get(j.id) ??
      (j.status === 'running' ? { ...j, status: 'failed', error: 'Hangar restarted; the job was interrupted.' } : j),
  );
}

export function getJob(id: string): Job {
  const j = jobs.get(id) ?? listJobs().find((x) => x.id === id);
  if (!j) throw new HttpError(404, 'MIGRATION_JOB_NOT_FOUND');
  return j;
}

function assertIdle() {
  for (const j of jobs.values()) if (j.status === 'running') throw new HttpError(409, 'MIGRATION_RUNNING');
}

function startJob(
  kind: Job['kind'],
  ref: string,
  project: string,
  work: (log: (text: string, tone?: Step['tone']) => void, job: Job) => Promise<void>,
) {
  assertIdle();
  const id = `${kind === 'import' ? 'in' : 'out'}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const job: Job = {
    id,
    kind,
    ref,
    project,
    status: 'running',
    startedAt: new Date().toISOString(),
    steps: [],
    todo: [],
  };
  jobs.set(id, job);
  persist(job);
  let warned = false;
  const log = (text: string, tone?: Step['tone']) => {
    if (tone === 'warn') warned = true;
    job.steps.push({ at: new Date().toISOString(), text, tone });
    persist(job);
  };
  void (async () => {
    try {
      await work(log, job);
      if (warned) {
        job.status = 'partial';
        job.todo.unshift(
          'The move finished with warnings (see the steps). Check the data before you stop or delete the original project.',
        );
        log('Move finished with warnings.', 'warn');
      } else {
        job.status = 'done';
        log('Move finished.', 'ok');
      }
    } catch (e) {
      job.status = 'failed';
      job.error = (e as Error).message;
      log(`Stopped: ${job.error}`, 'error');
    } finally {
      job.finishedAt = new Date().toISOString();
      persist(job);
      jobs.delete(id);
      await cleanWork(id);
    }
  })();
  return job;
}

// A job's dumps (plain text) on every connected server. One that cannot be
// removed now is logged; its agent sweeps it within hours (agent migrate.ts).
async function cleanWork(id: string) {
  const nodes = await import('../servers/nodes.ts');
  const servers = [
    null,
    ...nodes
      .listServers()
      .filter((s) => s.online)
      .map((s) => s.id),
  ];
  await Promise.all(
    servers.map((s) =>
      nodes
        .agentOn(s, 'DELETE', `/migrations/${id}`)
        .catch((e) =>
          logger.warn(
            'migrate',
            `migration ${id}: its work files on ${nodes.serverName(s) ?? nodes.mainLabel()} were not removed (the agent sweeps them later): ${(e as Error).message}`,
          ),
        ),
    ),
  );
}

/**
 * At boot: jobs still marked running died with the previous core. They are
 * recorded as failed and their work files removed.
 */
export async function recoverMigrations() {
  const dead = loadJobs().filter((j) => j.status === 'running');
  for (const j of dead) {
    j.status = 'failed';
    j.error = 'Hangar restarted; the job was interrupted.';
    j.finishedAt = new Date().toISOString();
    persist(j);
  }
  for (const j of dead) await cleanWork(j.id);
  return dead.map((j) => j.id);
}

// ---- supabase.com project details ----

type Remote = { host: string; port: number; user: string; password: string; database: string };

async function cloudDb(ref: string, password: string): Promise<Remote> {
  if (!password) throw new HttpError(400, 'SUPABASE_DB_PASSWORD_REQUIRED');
  // Session-mode pooler: reachable over IPv4 (the direct host is IPv6 only).
  const pooler = await sb<any[]>('GET', `/projects/${ref}/config/database/pooler`).catch(() => []);
  const p = pooler.find((x) => x.database_type === 'PRIMARY') ?? pooler[0];
  if (p?.db_host)
    return {
      host: p.db_host,
      port: 5432,
      user: p.db_user ?? `postgres.${ref}`,
      password,
      database: p.db_name ?? 'postgres',
    };
  return { host: `db.${ref}.supabase.co`, port: 5432, user: 'postgres', password, database: 'postgres' };
}

async function cloudKeys(ref: string) {
  const keys = await sb<{ name: string; type?: string; api_key: string }[]>(
    'GET',
    `/projects/${ref}/api-keys?reveal=true`,
  );
  const service =
    keys.find((k) => k.type === 'secret')?.api_key ?? keys.find((k) => k.name === 'service_role')?.api_key;
  if (!service) throw new HttpError(502, 'SUPABASE_SERVICE_KEY_UNAVAILABLE');
  return { url: `https://${ref}.supabase.co`, service };
}

const authHeaders = (key: string): Record<string, string> =>
  key.startsWith('sb_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };

// ---- Auth settings, both directions ----

const PROVIDERS = ['GOOGLE', 'GITHUB', 'APPLE', 'AZURE', 'DISCORD', 'GITLAB'];
// Hangar .env key -> supabase.com auth config field, and the value's type.
const AUTH_MAP: [string, string, 'str' | 'bool' | 'num'][] = [
  ['SITE_URL', 'site_url', 'str'],
  ['ADDITIONAL_REDIRECT_URLS', 'uri_allow_list', 'str'],
  ['DISABLE_SIGNUP', 'disable_signup', 'bool'],
  ['JWT_EXPIRY', 'jwt_exp', 'num'],
  ['ENABLE_EMAIL_SIGNUP', 'external_email_enabled', 'bool'],
  ['ENABLE_EMAIL_AUTOCONFIRM', 'mailer_autoconfirm', 'bool'],
  ['ENABLE_ANONYMOUS_USERS', 'external_anonymous_users_enabled', 'bool'],
  ['ENABLE_MANUAL_LINKING', 'security_manual_linking_enabled', 'bool'],
  ['EXTERNAL_SKIP_NONCE_CHECK', 'external_google_skip_nonce_check', 'bool'],
  ['MAILER_OTP_EXP', 'mailer_otp_exp', 'num'],
  ['MAILER_OTP_LENGTH', 'mailer_otp_length', 'num'],
  ['RATE_LIMIT_OTP', 'rate_limit_otp', 'num'],
  ['RATE_LIMIT_VERIFY', 'rate_limit_verify', 'num'],
  ['RATE_LIMIT_TOKEN_REFRESH', 'rate_limit_token_refresh', 'num'],
  ['RATE_LIMIT_ANONYMOUS_USERS', 'rate_limit_anonymous_users', 'num'],
  ...PROVIDERS.flatMap((p): [string, string, 'str' | 'bool'][] => [
    [`${p}_CLIENT_ID`, `external_${p.toLowerCase()}_client_id`, 'str'],
    [`${p}_ENABLED`, `external_${p.toLowerCase()}_enabled`, 'bool'],
  ]),
];
// supabase.com keeps the first client ID and the others (iOS, Android) apart.
const MORE_CLIENT_IDS = ['GOOGLE', 'APPLE'];
const moreIds = (pr: string) => `external_${pr.toLowerCase()}_additional_client_ids`;

// An e-mail template's fields there: the security notices carry a suffix.
const mailFields = (t: Pick<MailTemplate, 'type' | 'security'>) => {
  const name = t.security ? `${t.type}_notification` : t.type;
  return {
    subject: `mailer_subjects_${name}`,
    body: `mailer_templates_${name}_content`,
    enabled: `mailer_notifications_${t.type}_enabled`,
  };
};

/** The project's e-mail templates from supabase.com; one Hangar refuses is left out and noted. */
async function importMailTemplates(user: User, p: Project, cfg: Record<string, unknown>, todo: string[]) {
  const input: Record<string, Record<string, unknown>> = {};
  for (const t of (await readMailTemplates(p)).templates) {
    const f = mailFields(t);
    const c: Record<string, unknown> = {};
    if (typeof cfg[f.subject] === 'string') c.subject = cfg[f.subject];
    if (typeof cfg[f.body] === 'string') c.body = cfg[f.body];
    if (t.security && typeof cfg[f.enabled] === 'boolean') c.enabled = cfg[f.enabled];
    if (Object.keys(c).length) input[t.type] = c;
  }
  while (Object.keys(input).length) {
    try {
      await writeMailTemplates(user, p, input);
      return Object.keys(input).length;
    } catch (e) {
      const bad = e instanceof HttpError && e.code.startsWith('MAIL_') ? String(e.params?.template ?? '') : '';
      if (!(bad in input)) throw e;
      delete input[bad];
      todo.push(`The e-mail template "${bad}" was not taken over: ${(e as Error).message} Enter it in the panel.`);
    }
  }
  return 0;
}

const SMTP_MAP: [string, string][] = [
  ['SMTP_ADMIN_EMAIL', 'smtp_admin_email'],
  ['SMTP_HOST', 'smtp_host'],
  ['SMTP_PORT', 'smtp_port'],
  ['SMTP_USER', 'smtp_user'],
  ['SMTP_PASS', 'smtp_pass'],
  ['SMTP_SENDER_NAME', 'smtp_sender_name'],
];
// Goes with SMTP: without your own, supabase.com holds it at a few e-mails an hour.
const EMAIL_LIMIT = ['RATE_LIMIT_EMAIL_SENT', 'rate_limit_email_sent'] as const;

// ---- copying Storage files (rows travel with the database) ----

async function objectList(slug: string): Promise<{ bucket_id: string; name: string; mime: string | null }[]> {
  const r = await agent<{ rows: { bucket_id: string; name: string; mime: string | null }[] }>(
    'POST',
    `/projects/${slug}/sql`,
    {
      query: `select bucket_id, name, metadata->>'mimetype' as mime from storage.objects where name is not null order by bucket_id, name`,
      readOnly: true,
    },
    180_000,
  );
  return r.rows;
}

const objPath = (bucket: string, name: string) => [bucket, ...name.split('/')].map(encodeURIComponent).join('/');

async function copyObjects(
  list: { bucket_id: string; name: string; mime: string | null }[],
  from: { url: string; key: string },
  to: { url: string; key: string },
  log: (t: string, tone?: Step['tone']) => void,
) {
  let done = 0;
  let bytes = 0;
  const failed: string[] = [];
  let next = 0;
  let lastLog = Date.now();
  const worker = async () => {
    while (next < list.length) {
      const o = list[next++];
      const p = objPath(o.bucket_id, o.name);
      try {
        const src = await fetch(`${from.url}/storage/v1/object/authenticated/${p}`, {
          headers: authHeaders(from.key),
          signal: AbortSignal.timeout(30 * 60_000),
        });
        if (!src.ok || !src.body) throw new Error(`download failed (${src.status})`);
        const len = src.headers.get('content-length');
        const put = await fetch(`${to.url}/storage/v1/object/${p}`, {
          method: 'PUT',
          headers: {
            ...authHeaders(to.key),
            'x-upsert': 'true',
            'content-type': o.mime ?? src.headers.get('content-type') ?? 'application/octet-stream',
            ...(len ? { 'content-length': len } : {}),
          },
          body: src.body,
          duplex: 'half',
          signal: AbortSignal.timeout(30 * 60_000),
        } as RequestInit);
        if (!put.ok) throw new Error(`upload failed (${put.status} ${(await put.text()).slice(0, 120)})`);
        done++;
        bytes += Number(len ?? 0);
      } catch (e) {
        failed.push(`${o.bucket_id}/${o.name}: ${(e as Error).message}`);
      }
      if (Date.now() - lastLog > 15_000) {
        lastLog = Date.now();
        log(`Files: ${done}/${list.length}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  log(`Files copied: ${done}/${list.length} (${(bytes / 1e6).toFixed(1)} MB)`, failed.length ? 'warn' : 'ok');
  for (const f of failed.slice(0, 10)) log(f, 'warn');
  if (failed.length > 10) log(`…and ${failed.length - 10} more files could not be copied.`, 'warn');
  return failed.length;
}

// What the agent found by comparing the target with the source (apps/agent/src/supabase/migrate.ts).
type Carried = 'policies' | 'triggers' | 'eventTriggers' | 'jobs' | 'secrets' | 'history';
type LoadResult = {
  errors: number;
  sample: string[];
  moved?: Record<Carried, number>;
  missing?: Record<Carried, string[]>;
  jobs?: string[];
  oldAddress?: string[];
  grants?: { extra: number; missing: number; sample: string[] };
};
const CARRIED: Record<Carried, string> = {
  policies: 'access rules on Storage, Realtime and Auth tables',
  triggers: 'triggers on Auth, Storage and Realtime tables',
  eventTriggers: 'event triggers',
  jobs: 'scheduled jobs',
  secrets: 'Vault secrets',
  history: 'applied migrations',
};
const some = (list: string[]) =>
  list.slice(0, 20).join(', ') + (list.length > 20 ? ` and ${list.length - 20} more` : '');

function loadReport(r: LoadResult, log: (t: string, tone?: Step['tone']) => void, todo: string[]) {
  if (!r.errors) log('Database loaded, no errors.', 'ok');
  else {
    log(
      `Database loaded with ${r.errors} SQL errors. Most are "already exists" errors and usually harmless. The first ones:`,
      'warn',
    );
    for (const s of r.sample.slice(0, 8)) log(s, 'warn');
  }
  if (!r.moved || !r.missing || !r.grants) {
    log('The server runs an older Hangar, so the copy was not compared with the source.', 'warn');
    todo.push(
      "Update Hangar on the project's server and move again: the older version leaves out access rules on Storage, triggers on auth.users, scheduled jobs and Vault, and can give more permissions than the source has.",
    );
    return;
  }
  const keys = Object.keys(CARRIED) as Carried[];
  const moved = keys.filter((k) => r.moved![k]).map((k) => `${r.moved![k]} ${CARRIED[k]}`);
  if (moved.length) log(`Also moved: ${moved.join(', ')}.`, 'ok');
  for (const k of keys)
    if (r.missing[k].length) {
      log(`Not moved, ${CARRIED[k]}: ${some(r.missing[k])}`, 'warn');
      todo.push(`Add these ${CARRIED[k]} by hand; they could not be moved: ${some(r.missing[k])}`);
    }
  const g = r.grants;
  if (g.extra || g.missing) {
    log(
      `Permissions differ from the source: ${g.extra} more and ${g.missing} fewer. Such as: ${g.sample.join('; ')}`,
      'warn',
    );
    todo.push(
      `Check who may read and change your tables and run your functions before you use the new project: it has ${g.extra} permissions more and ${g.missing} fewer than the source.`,
    );
  } else log('Permissions are the same as on the source.', 'ok');
  if (r.jobs?.length)
    todo.push(
      `Scheduled jobs were moved switched off, because the source still runs them: ${some(r.jobs)}. When your apps use the new project, turn each on in the SQL editor: select cron.alter_job(jobid, active := true) from cron.job where jobname = '…';`,
    );
  if (r.oldAddress?.length)
    todo.push(`These still contain the old project's address; change it: ${some(r.oldAddress)}`);
}

// ---- supabase.com -> Hangar ----

export async function startImport(
  user: User,
  input: { ref?: unknown; dbPassword?: unknown; name?: unknown; slug?: unknown; domain?: unknown; server?: unknown },
) {
  assertIdle();
  const ref = checkRef(input.ref);
  const password = typeof input.dbPassword === 'string' ? input.dbPassword : '';
  const cloud = (await cloudProjects()).find((p) => p.ref === ref);
  if (!cloud) throw new HttpError(404, 'SUPABASE_PROJECT_NOT_VISIBLE');
  if (cloud.status !== 'ACTIVE_HEALTHY') throw new HttpError(409, 'SUPABASE_PROJECT_PAUSED', { status: cloud.status });
  const remote = await cloudDb(ref, password);
  // The new project's server does the dump/load, so it is the one that has to reach supabase.com.
  const nodes = await import('../servers/nodes.ts');
  const server = nodes.resolveServer(input.server);
  await nodes.agentOn(server, 'POST', '/migrations/check', { endpoint: remote }, 180_000).catch((e) => {
    throw new HttpError(400, 'SUPABASE_DB_CONNECT_FAILED', { detail: (e as Error).message });
  });
  const name = typeof input.name === 'string' && input.name.trim() ? input.name : cloud.name;
  const slug =
    typeof input.slug === 'string' && input.slug
      ? input.slug
      : cloud.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^[^a-z]+|-+$/g, '')
          .slice(0, 32) || `project-${ref.slice(0, 6)}`;
  const target = await createProject(user, { name, slug, domain: input.domain, server: server ?? undefined });
  audit(user.id, 'migration.import', target.slug, ref);

  return startJob('import', ref, target.slug, async (log, job) => {
    log(`supabase.com project: ${cloud.name} (${ref}, ${cloud.region}, Postgres ${cloud.postgres})`);
    log(`Creating the project “${target.name}” on Hangar…`);
    await waitForJob(target.slug);
    const p = getProject(target.slug)!;
    if (p.status !== 'running') throw new Error(`The Hangar project could not be created: ${p.status_message}`);
    log('The Hangar project is ready.', 'ok');

    log('Taking the database from supabase.com (roles, schema, data)…');
    const dump = await (
      await import('../servers/nodes.ts')
    ).agentOn<{ sizes: Record<string, number> }>(
      p.server_id ?? null,
      'POST',
      `/migrations/${job.id}/dump`,
      { endpoint: remote, address: `${ref}.supabase.co` },
      6 * 3600_000,
    );
    log(
      `Dump taken: ${Object.entries(dump.sizes)
        .map(([f, n]) => `${f} ${(n / 1e6).toFixed(1)} MB`)
        .join(', ')}`,
      'ok',
    );
    log('Loading into the Hangar project…');
    loadReport(
      await (
        await import('../servers/nodes.ts')
      ).agentOn(
        p.server_id ?? null,
        'POST',
        `/migrations/${job.id}/load`,
        { endpoint: { project: p.slug } },
        6 * 3600_000,
      ),
      log,
      job.todo,
    );

    log('Copying Storage files…');
    const keys = await cloudKeys(ref);
    const mine = await projectKeys(p, true);
    const list = await objectList(p.slug);
    if (list.length)
      await copyObjects(
        list,
        { url: keys.url, key: keys.service },
        { url: gatewayUrl(p), key: mine.SERVICE_ROLE_KEY },
        log,
      );
    else log('No files in Storage.');

    const platform = createSupabaseApiPlatform({ accessToken: token(), apiUrl: API });
    const list2 = await platform.functions!.listEdgeFunctions(ref);
    if (list2.length) {
      log(`Taking ${list2.length} Edge Functions…`);
      const failed: string[] = [];
      for (const f of list2) {
        try {
          const full = await platform.functions!.getEdgeFunction(ref, f.slug);
          const r = await fns.deployFunction(user, p, f.slug, {
            ...functionFiles(full),
            verifyJwt: full.verify_jwt ?? true,
          });
          log(`Function ${f.slug}: v${r.version} is live`, 'ok');
        } catch (e) {
          log(`Function ${f.slug} could not be taken: ${(e as Error).message}`, 'warn');
          failed.push(f.slug);
        }
      }
      if (failed.length)
        job.todo.push(`Deploy these Edge Functions yourself; they could not be taken: ${some(failed)}`);
    }
    const secrets = (await sb<{ name: string }[]>('GET', `/projects/${ref}/secrets`))
      .map((s) => s.name)
      .filter((n) => !n.startsWith('SUPABASE_'));
    if (secrets.length)
      job.todo.push(
        `Enter the values of the Edge Function secrets; supabase.com does not export them: ${secrets.join(', ')}`,
      );

    log('Moving the Auth settings…');
    const cfg = await sb<Record<string, unknown>>('GET', `/projects/${ref}/config/auth`);
    const values: Record<string, string> = {};
    for (const [env, field, type] of AUTH_MAP) {
      const v = cfg[field];
      if (v === null || v === undefined) continue;
      values[env] = type === 'bool' ? String(!!v) : String(v);
    }
    if (cfg.smtp_host && typeof cfg[EMAIL_LIMIT[1]] === 'number') values[EMAIL_LIMIT[0]] = String(cfg[EMAIL_LIMIT[1]]);
    for (const pr of MORE_CLIENT_IDS) {
      const more = cfg[moreIds(pr)];
      if (typeof more === 'string' && more)
        values[`${pr}_CLIENT_ID`] = [values[`${pr}_CLIENT_ID`], more].filter(Boolean).join(',');
    }
    for (const pr of PROVIDERS) {
      // Without a secret there it is used with ID tokens only (native sign-in), which works as it is.
      const secret = cfg[`external_${pr.toLowerCase()}_secret`];
      if (values[`${pr}_ENABLED`] === 'true' && secret !== '' && secret !== null) {
        values[`${pr}_ENABLED`] = 'false';
        job.todo.push(
          `${pr[0] + pr.slice(1).toLowerCase()} sign-in: enter the client secret in the Auth settings and turn the provider on; supabase.com does not export the secret. Add ${publicUrl(p)}/auth/v1/callback as a callback URL at the provider.`,
        );
      }
    }
    if (cfg.smtp_host && !kvGet('smtp'))
      job.todo.push(
        `The supabase.com project had its own SMTP (${cfg.smtp_host}); set up the shared SMTP in Settings → Email or enter it in the project's Auth settings.`,
      );
    await writeSettings(user, p, values);
    log('Auth settings moved.', 'ok');
    try {
      const n = await importMailTemplates(user, p, cfg, job.todo);
      if (n) log(`Auth e-mail templates moved: ${n}`, 'ok');
    } catch (e) {
      log(`The Auth e-mail templates could not be moved: ${(e as Error).message}`, 'warn');
      job.todo.push("Enter the Auth e-mail templates in the project's E-mail templates page.");
    }

    job.todo.push(
      `Change the URL and keys in your apps: URL ${publicUrl(p)}, the anon/publishable key is on the project's Connect tab. Users' passwords still work; open sessions are signed out once because of the new JWT key.`,
    );
    job.todo.push('If everything works, you can pause the supabase.com project. Wait a few days before deleting it.');
  });
}

// ---- Hangar -> supabase.com ----

export async function startExport(
  user: User,
  input: { project?: unknown; ref?: unknown; dbPassword?: unknown; force?: unknown },
) {
  assertIdle();
  const ref = checkRef(input.ref);
  const p = typeof input.project === 'string' ? getProject(input.project) : undefined;
  if (!p) throw new HttpError(404, 'PROJECT_NOT_FOUND');
  if (p.status !== 'running') throw new HttpError(409, 'PROJECT_NOT_RUNNING');
  const cloud = (await cloudProjects()).find((x) => x.ref === ref);
  if (!cloud) throw new HttpError(404, 'SUPABASE_PROJECT_NOT_VISIBLE');
  if (cloud.status !== 'ACTIVE_HEALTHY')
    throw new HttpError(409, 'SUPABASE_PROJECT_NOT_ACTIVE', { status: cloud.status });
  const remote = await cloudDb(ref, typeof input.dbPassword === 'string' ? input.dbPassword : '');
  // Checked from the project's server: that one does the dump/load.
  await (
    await import('../servers/nodes.ts')
  )
    .agentOn(p.server_id ?? null, 'POST', '/migrations/check', { endpoint: remote }, 180_000)
    .catch((e) => {
      throw new HttpError(400, 'SUPABASE_DB_CONNECT_FAILED', { detail: (e as Error).message });
    });
  // The target must be empty: the load adds rows, it does not replace them.
  const [used] = await sb<{ users: number; tables: number; objects: number }[]>(
    'POST',
    `/projects/${ref}/database/query`,
    {
      query: `select (select count(*) from auth.users)::int as users, (select count(*) from pg_tables where schemaname = 'public')::int as tables, (select count(*) from storage.objects)::int as objects`,
      read_only: true,
    },
  );
  if ((used.users || used.tables || used.objects) && input.force !== true)
    throw new HttpError(409, 'SUPABASE_PROJECT_NOT_EMPTY', {
      users: used.users,
      tables: used.tables,
      objects: used.objects,
    });
  audit(user.id, 'migration.export', p.slug, ref);

  return startJob('export', ref, p.slug, async (log, job) => {
    log(`Hangar project “${p.name}” → supabase.com “${cloud.name}” (${ref}, Postgres ${cloud.postgres})`);
    log('Taking a database dump…');
    const dump = await (
      await import('../servers/nodes.ts')
    ).agentOn<{ sizes: Record<string, number> }>(
      p.server_id ?? null,
      'POST',
      `/migrations/${job.id}/dump`,
      { endpoint: { project: p.slug }, ...(p.domain ? { address: p.domain } : {}) },
      6 * 3600_000,
    );
    log(
      `Dump taken: ${Object.entries(dump.sizes)
        .map(([f, n]) => `${f} ${(n / 1e6).toFixed(1)} MB`)
        .join(', ')}`,
      'ok',
    );
    log('Loading into the supabase.com database…');
    loadReport(
      await (
        await import('../servers/nodes.ts')
      ).agentOn(p.server_id ?? null, 'POST', `/migrations/${job.id}/load`, { endpoint: remote }, 6 * 3600_000),
      log,
      job.todo,
    );

    log('Copying Storage files…');
    const keys = await cloudKeys(ref);
    const mine = await projectKeys(p, true);
    const list = await objectList(p.slug);
    if (list.length)
      await copyObjects(
        list,
        { url: gatewayUrl(p), key: mine.SERVICE_ROLE_KEY },
        { url: keys.url, key: keys.service },
        log,
      );
    else log('No files in Storage.');

    const st = await fns.functionsStatus(p);
    if (st.functions.length) {
      log(`Deploying ${st.functions.length} Edge Functions…`);
      const platform = createSupabaseApiPlatform({ accessToken: token(), apiUrl: API });
      for (const f of st.functions) {
        try {
          const full = await fns.getFunction(p, f.slug);
          await platform.functions!.deployEdgeFunction(ref, {
            name: f.slug,
            entrypoint_path: full.entrypoint,
            import_map_path: full.import_map_path,
            verify_jwt: full.verify_jwt ?? st.verifyJwt,
            files: full.files,
          });
          log(`Function ${f.slug} is live`, 'ok');
        } catch (e) {
          log(`Function ${f.slug} could not be deployed: ${(e as Error).message}`, 'warn');
        }
      }
    }
    const secrets = await agent<Record<string, string>>('GET', `/projects/${p.slug}/functions-secrets/values`);
    const names = Object.keys(secrets).filter((n) => !n.startsWith('SUPABASE_'));
    if (names.length) {
      await sb(
        'POST',
        `/projects/${ref}/secrets`,
        names.map((name) => ({ name, value: secrets[name] })),
      );
      log(`Function secrets moved: ${names.join(', ')}`, 'ok');
    }

    log('Moving the Auth settings…');
    const env = await settingValues(p.slug, [
      ...AUTH_MAP.map(([k]) => k),
      ...SMTP_MAP.map(([k]) => k),
      EMAIL_LIMIT[0],
      ...PROVIDERS.map((x) => `${x}_SECRET`),
    ]);
    // What an earlier use of the target left there is replaced too.
    const there = await sb<Record<string, unknown>>('GET', `/projects/${ref}/config/auth`);
    const patch: Record<string, unknown> = {};
    for (const [k, field, type] of AUTH_MAP) {
      const v = env[k];
      if (v === undefined || v === '') continue;
      if (type === 'num' && !Number.isFinite(Number(v))) continue;
      patch[field] = type === 'bool' ? v === 'true' : type === 'num' ? Number(v) : v;
    }
    for (const pr of MORE_CLIENT_IDS) {
      const [first, ...more] = splitList(env[`${pr}_CLIENT_ID`] ?? '');
      if (!more.length && !there[moreIds(pr)]) continue;
      if (first) patch[`external_${pr.toLowerCase()}_client_id`] = first;
      patch[moreIds(pr)] = more.join(',');
    }
    for (const pr of PROVIDERS)
      if (env[`${pr}_SECRET`] && !/^fake_/.test(env[`${pr}_SECRET`]))
        patch[`external_${pr.toLowerCase()}_secret`] = env[`${pr}_SECRET`];
    for (const pr of PROVIDERS)
      if (patch[`external_${pr.toLowerCase()}_enabled`] === false)
        delete patch[`external_${pr.toLowerCase()}_client_id`];
    const smtpOn = env.SMTP_HOST && env.SMTP_HOST !== 'supabase-mail' && !/^fake_/.test(env.SMTP_PASS ?? '');
    if (smtpOn) for (const [k, field] of SMTP_MAP) if (env[k]) patch[field] = env[k];
    if (smtpOn && /^\d+$/.test(env[EMAIL_LIMIT[0]] ?? '')) patch[EMAIL_LIMIT[1]] = Number(env[EMAIL_LIMIT[0]]);
    try {
      await sb('PATCH', `/projects/${ref}/config/auth`, patch);
      log('Auth settings moved.', 'ok');
    } catch (e) {
      log(`Some Auth settings could not be moved: ${(e as Error).message}`, 'warn');
      job.todo.push('Check the settings in supabase.com → Authentication.');
    }
    // On their own: supabase.com may refuse them without your own SMTP there.
    const mails: Record<string, unknown> = {};
    try {
      for (const t of (await readMailTemplates(p)).templates) {
        const f = mailFields(t);
        if (t.subject !== t.default_subject) mails[f.subject] = t.subject;
        if (t.body !== t.default_body) mails[f.body] = t.body;
        if (t.security && !!t.enabled !== !!there[f.enabled]) mails[f.enabled] = !!t.enabled;
      }
      if (Object.keys(mails).length) {
        await sb('PATCH', `/projects/${ref}/config/auth`, mails);
        log('Auth e-mail templates moved.', 'ok');
      }
    } catch (e) {
      log(`The Auth e-mail templates could not be moved: ${(e as Error).message}`, 'warn');
      job.todo.push('Enter the e-mail templates in supabase.com → Authentication → Emails.');
    }
    for (const pr of PROVIDERS)
      if (patch[`external_${pr.toLowerCase()}_enabled`] === true)
        job.todo.push(
          `${pr[0] + pr.slice(1).toLowerCase()} sign-in: add https://${ref}.supabase.co/auth/v1/callback as a callback URL at the provider.`,
        );
    job.todo.push(
      `Change the URL and keys in your apps: URL https://${ref}.supabase.co, the keys are in supabase.com → Project Settings → API Keys.`,
    );
    job.todo.push("Users' passwords still work; open sessions are signed out once because of the new JWT key.");
  });
}
