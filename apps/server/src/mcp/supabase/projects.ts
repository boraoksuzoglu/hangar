// supabase_* tools for the projects themselves: list, create, clone, delete, components, keys.

import { savingsFor } from '../../supabase/savings.ts';
import { groupRef } from '../../groups/groups.ts';
import { serverName as serverNameOf } from '../../servers/nodes.ts';
import { audit, db, type Project } from '../../lib/db.ts';
import * as P from '../../supabase/projects.ts';
import { HttpError } from '../../lib/errors.ts';
import { type Tool, confirmArg, need, projectArg, waitFor } from '../tool.ts';
import { projectOf, running } from './common.ts';

export function projectInfo(p: Project) {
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

export const projectTools = (): Tool[] => [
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
];
