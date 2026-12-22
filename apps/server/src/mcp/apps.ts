// app_* tools: websites and servers (Next.js, Node, static sites, Dockerfile),
// their deployments, env, jobs and workers.

import { agent } from '../agent.ts';
import { serverName } from '../nodes.ts';
import { audit, type User } from '../db.ts';
import * as A from '../apps.ts';
import * as J from '../jobs.ts';
import { appStats } from '../stats.ts';
import { outdatedFor } from '../appupdates.ts';
import { HttpError } from '../errors.ts';
import { serviceEnvNames } from '../services.ts';
import type { Protectable } from '../failover.ts';
import { type Tool, appArg, confirmArg, need, str } from './tool.ts';
import { effectiveWatchPaths } from '../app-watch.ts';
import { checksOf, requiredChecksOf } from '../app-checks.ts';
import { listSecretFiles } from '../secret-files.ts';
import { foldersOf } from '../app-folders.ts';
import { routesView } from '../app-routes.ts';
import { groupRef } from '../groups.ts';

const settingsProps = {
  name: { type: 'string', description: 'Display name.' },
  domain: {
    type: 'string',
    description:
      'Address, e.g. app.example.com or a short name ("shop" -> shop.<default domain>). Check DNS with hangar_check_domain. app_create only: an address with a path (example.com/api) makes the app without a main domain, serving that path (a path route: on the host of another app on the same server, or a new path-only host whose root answers 404; see hangar_domains).',
  },
  supabase_project: {
    type: 'string',
    description:
      'Supabase project slug to link. Its URL and keys are passed as env at build and run time: NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, VITE_SUPABASE_*, SUPABASE_URL… Empty string unlinks.',
  },
  supabase_secret: {
    type: 'boolean',
    description:
      'Also pass the secret / service_role key (SUPABASE_SECRET_KEY, SUPABASE_SERVICE_ROLE_KEY); server-side apps only.',
  },
  services: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Slugs of services to link (databases: DATABASE_URL, REDIS_URL, MONGODB_URI…). Replaces the list; redeploy to apply.',
  },
  build_type: {
    type: 'string',
    enum: ['auto', 'dockerfile', 'node', 'php', 'static'],
    description:
      'auto: a Dockerfile wins, then Laravel, a Node server (Next.js, Express…), other PHP (composer.json or index.php), then a static site.',
  },
  root_dir: { type: 'string', description: 'Folder of the app inside the source (monorepos). Default: root.' },
  output_dir: {
    type: 'string',
    description:
      'Static sites: build output folder (dist, build, out). PHP apps: the web root, the folder with index.php (public, web). Detected when empty.',
  },
  container_port: {
    type: ['integer', 'null'],
    description:
      'Port the app listens on. Hangar sets PORT to it. Default: EXPOSE of the Dockerfile, 8080 for PHP, else 3000.',
  },
  memory: { type: 'string', description: 'Memory limit: "512m", "1g" (64m-8g).' },
  cpus: {
    type: ['number', 'null'],
    description:
      'CPU limit in cores for the app, its workers and cron jobs (e.g. 0.5, 1, 2); null = none. Applied on the next deploy. Users with a quota get their per-resource maximum by default and cannot go above it (hangar_status quota).',
  },
  health_path: {
    type: 'string',
    description: 'Path that must answer 2xx/3xx before a new version goes live. Default /.',
  },
  branch: { type: 'string', description: 'Git apps: branch to build (default main).' },
  auto_deploy: { type: 'boolean', description: 'Git apps on GitHub with the Hangar GitHub App: deploy on every push.' },
  redirect_domains: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Extra domains that redirect (301, same path and query) to the main domain, e.g. ["www.example.com"]. Replaces the list; each gets a certificate and DNS like the main domain. [] removes them.',
  },
  watch_paths: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Git apps with auto_deploy: a push deploys only if a changed file is under one of these repo paths (folders or files, e.g. ["backend", "packages/shared"]). [] = the default: root_dir, or the whole repo when root_dir is empty. Manual deploys always build.',
  },
  deploy_after_checks: {
    type: 'boolean',
    description:
      "Git apps with auto_deploy: a push deploys only after the commit's GitHub checks pass (GitHub Actions jobs and other check runs, commit statuses). Waiting deployments show as 'waiting'; a failed, cancelled or timed-out check marks it 'skipped' and nothing changes. No checks on the commit after 2 minutes: deploys anyway. Waits at most 60 minutes. A newer push supersedes a waiting one. Manual deploys ignore it. Needs the GitHub App's Checks and Commit statuses read permissions.",
  },
  required_checks: {
    type: 'array',
    items: { type: 'string' },
    description:
      'With deploy_after_checks: names of the check runs (job names) or commit status contexts that must pass, e.g. ["test", "lint"]; "test" also matches matrix jobs like "test (20)". [] = every check on the commit (except Hangar\'s own).',
  },
  deploy_strategy: {
    type: 'string',
    enum: ['overlap', 'single'],
    description:
      'overlap (default): zero downtime, the new version starts next to the old one and takes over when healthy. single: the old version stops first (a few seconds of downtime); use it for apps with in-process schedulers or cron jobs that must never run twice.',
  },
  release_command: {
    type: 'string',
    description:
      'Runs once from the new image, with the app\'s variables, before the new version starts; if it fails the deploy fails and the old version keeps running. For database migrations, e.g. "npx prisma migrate deploy". Empty = automatic: Laravel apps with a database run "php artisan migrate --force", others nothing. "true" = run nothing.',
  },
  folders: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Persistent folders: full paths in the container whose content every deploy, restart and rollback keeps (uploads, a SQLite file), e.g. ["/app/storage/app"]. Everything else in the container is replaced by a deploy. At most 10; not /app itself. Applies with the next deploy. Taking a path off the list keeps its data (delete it in the panel). Backed up with the nightly backups; an app with folders cannot be moved to another server.',
  },
  proxy_timeout: {
    type: ['integer', 'null'],
    description:
      "Seconds the proxy waits for data on a connection to the app's own domain before closing it (WebSockets, long polling, slow responses), 10-86400. null = default (1 hour in nginx, none in Caddy).",
  },
  catch_all: {
    type: 'boolean',
    description:
      "Host names no other site serves on the app's server go to this app (SaaS apps behind Cloudflare for SaaS, wildcard DNS). At most one app per server; the app needs a domain, whose certificate is used (works behind a TLS-terminating proxy such as Cloudflare in SSL mode Full).",
  },
  clean_urls: {
    type: 'boolean',
    description: 'Static sites: /about serves about.html and /about.html redirects to /about (default true).',
  },
  spa: {
    type: 'string',
    enum: ['auto', 'on', 'off'],
    description:
      'Static sites: unknown paths serve /index.html (client-side routing). auto: on for Vite/React builds without a 404.html, or with "/* /index.html 200" in _redirects.',
  },
};

function input(args: Record<string, any>) {
  const map: Record<string, string> = {
    name: 'name',
    branch: 'branch',
    root_dir: 'rootDir',
    output_dir: 'outputDir',
    build_type: 'buildType',
    container_port: 'containerPort',
    memory: 'memory',
    cpus: 'cpus',
    health_path: 'healthPath',
    domain: 'domain',
    supabase_project: 'supabaseProject',
    supabase_secret: 'supabaseSecret',
    auto_deploy: 'autoDeploy',
    services: 'services',
    redirect_domains: 'redirectDomains',
    clean_urls: 'cleanUrls',
    spa: 'spa',
    watch_paths: 'watchPaths',
    proxy_timeout: 'proxyTimeout',
    deploy_strategy: 'deployStrategy',
    release_command: 'releaseCommand',
    folders: 'folders',
    deploy_after_checks: 'deployAfterChecks',
    required_checks: 'requiredChecks',
    catch_all: 'catchAll',
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(map)) if (args[k] !== undefined) out[v] = args[k];
  return out;
}

export function appInfo(a: A.App) {
  const q = A.queueState();
  const site = A.liveSite(a);
  const local = A.appLocalAddresses(a);
  return {
    slug: a.slug,
    name: a.name,
    group: groupRef(a),
    url: A.appUrl(a),
    // Where it listens on its server; with proxy mode none, the user's proxy forwards here.
    // Deploys alternate between the two local_addresses (such a proxy lists both).
    local_address: local.live,
    local_addresses: local.both,
    status: a.status,
    building: q.current?.appId === a.id,
    source: a.repo_url ? { type: 'git', repo: a.repo_url, branch: a.branch } : { type: 'upload' },
    framework: A.liveFramework(a),
    root_dir: a.root_dir || undefined,
    build_type: a.build_type,
    container_port: a.container_port,
    memory: a.memory,
    health_path: a.health_path,
    domain: a.domain,
    redirect_domains: A.redirectDomains(a),
    catch_all: a.catch_all === 1,
    // Static sites are served from files by the proxy: no container, no memory.
    served_as: a.live_deployment_id ? (site.static ? 'static files (no container)' : 'container') : null,
    ...(site.static
      ? {
          static_site: {
            clean_urls: a.clean_urls === 1,
            spa: a.spa,
            spa_detected: site.site?.spa ?? null,
            has_404_page: site.site?.has404 ?? null,
            redirect_rules: site.site?.redirects ?? 0,
            header_rules: site.site?.headers ?? 0,
          },
        }
      : {}),
    supabase_project: a.supabase_project,
    supabase_secret: a.supabase_secret === 1,
    services: A.linkedServices(a),
    auto_deploy: a.auto_deploy === 1,
    ...(a.repo_url ? { watch_paths: effectiveWatchPaths(a) } : {}),
    proxy_timeout: a.proxy_timeout_s ?? null,
    deploy_strategy: a.deploy_strategy,
    release_command: a.release_command || undefined,
    folders: foldersOf(a),
    ...(a.github_repo
      ? { deploy_after_checks: a.deploy_after_checks === 1, required_checks: requiredChecksOf(a) }
      : {}),
    secret_files: listSecretFiles(a).map((f) => f.path),
    path_routes: routesView(a).map((r) => ({
      url: `${r.domain}${r.pathPrefix}`,
      strip_prefix: r.stripPrefix,
      timeout_s: r.timeoutS,
      state: r.state,
      ...(r.message ? { note: r.message } : {}),
    })),
    live_deployment_id: a.live_deployment_id,
    // Base images with a newer version since the last build (weekly check): redeploy.
    base_image_updates: outdatedFor(a.slug).map((o) => o.image),
    server: serverName(a.server_id) ?? 'main',
  };
}

function deploymentInfo(d: A.Deployment) {
  const ck = checksOf(d);
  return {
    id: d.id,
    status: d.status,
    trigger: d.trigger,
    commit: d.commit_sha ? d.commit_sha.slice(0, 12) : null,
    commit_message: d.commit_message || null,
    kind: d.kind || null,
    can_roll_back_to: !!d.image && ['live', 'superseded'].includes(d.status),
    error: d.error || null,
    // A push that waited for its commit's GitHub checks (deploy_after_checks).
    ...(ck
      ? {
          github_checks: {
            required: ck.required.length ? ck.required : 'all',
            checks: ck.items.map((x) => ({
              name: x.name,
              type: x.kind === 'check' ? 'check_run' : 'commit_status',
              state: x.state,
              detail: x.detail,
            })),
            ...(ck.busySuites.length ? { suites_running: ck.busySuites } : {}),
            ...(ck.note ? { result: ck.note } : {}),
            ...(ck.error ? { last_error: ck.error } : {}),
            last_checked_at: ck.checkedAt ? new Date(ck.checkedAt).toISOString() : null,
          },
        }
      : {}),
    created_at: d.created_at,
    finished_at: d.finished_at,
  };
}

async function buildLogTail(slug: string, id: number, maxBytes: number) {
  const head = await agent<{ size: number }>('GET', `/apps/${slug}/builds/${id}/log?offset=${Number.MAX_SAFE_INTEGER}`);
  const start = Math.max(0, head.size - maxBytes);
  const r = await agent<{ text: string; size: number }>('GET', `/apps/${slug}/builds/${id}/log?offset=${start}`);
  return (start > 0 ? '…(earlier lines cut)\n' : '') + r.text;
}

const app = (user: User, a: Record<string, any>) => A.appForUser(user, need(a, 'app'));

export function appTools(): Tool[] {
  return [
    {
      name: 'app_list',
      title: 'List apps',
      description:
        'The apps on the Hangar servers (websites and servers built from uploaded source or a Git repo) with address, state and linked Supabase project.',
      input: { type: 'object', properties: {} },
      read: true,
      limited: 'app',
      run: async (_a, ctx) => A.listApps(ctx.user).map(appInfo),
    },
    {
      name: 'app_get',
      title: 'Get app',
      description: "An app's settings, address and latest deployments.",
      input: { type: 'object', properties: { app: appArg }, required: ['app'] },
      read: true,
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        return { ...appInfo(x), deployments: A.deployments(x, 10).map(deploymentInfo) };
      },
    },
    {
      name: 'app_create',
      title: 'Create app',
      description:
        'Creates an app. With repo_url it is built from that Git repo (public, or private GitHub repos with the Hangar GitHub App) and deployed at once. Without repo_url it is an upload app: send its files with app_write_files (deploy: true). Next.js, Node servers (Express…), static sites (Vite, plain HTML…) and Dockerfiles are detected. Static sites with a domain run no container: the proxy serves their files, with _redirects ("from to [status]") and _headers (path line, then indented "Name: value") from the build output. Link a Supabase project with supabase_project so its URL and keys are in the env at build and run time.',
      input: {
        type: 'object',
        properties: {
          slug: {
            type: 'string',
            description: 'Short unique name: 3-32 lowercase letters, digits and dashes, starting with a letter.',
          },
          repo_url: { type: 'string', description: 'Git apps only: https URL or "owner/repo" for GitHub.' },
          server: {
            type: 'string',
            description:
              'Optional: which server it runs on (see hangar_status servers). Default: the main server. An app must be on the same server as the services it links; a Supabase project it links needs a domain unless both are on the main server.',
          },
          ...settingsProps,
        },
        required: ['slug'],
      },
      run: async (a, ctx) => {
        const created = await A.createApp(ctx.user, {
          slug: a.slug,
          repoUrl: a.repo_url ?? '',
          server: a.server,
          ...input(a),
        });
        audit(ctx.user.id, 'mcp.app.create', created.slug);
        const d = A.deployments(created, 1)[0];
        return {
          app: appInfo(created),
          deployment_id: d?.id ?? null,
          next: d
            ? 'Call app_get_deployment until the status is live or failed.'
            : 'Send the source with app_write_files (deploy: true).',
        };
      },
    },
    {
      name: 'app_move',
      title: 'Move app to another server',
      description:
        'Moves an app to another server (see hangar_status servers): its env and source are copied, it is built and started there, then its address follows and the original stops; it is kept on the old server until an admin removes it (hangar_moved_originals). If the build fails it stays where it was. Apps with data in persistent folders move only in the panel (app → Manage → Move to another server): the data travels through an encrypted backup, which needs the backup key. Apps that use a service move together with that service (panel: service → Move to another server; services and Supabase projects move from their encrypted backups, which needs the backup key, so only in the panel). Admin only.',
      input: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          server: { type: 'string', description: 'Target server name ("main" for the main server).' },
        },
        required: ['slug', 'server'],
      },
      admin: true,
      destructive: true,
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        const r = await (await import('../move.ts')).moveApp(ctx.user, x, { server: a.server });
        return {
          ...r,
          next: 'Follow the build with app_get_deployment. Once the new one is live, the original stops and is kept on the old server: remove it with hangar_moved_original_manage when the move is confirmed.',
        };
      },
    },
    {
      name: 'app_failover',
      title: 'Failover of an app',
      description:
        'Failover (optional): the app has a ready copy on a second server, which starts it by itself within about two and a half minutes when the first one is lost; never on both at once. PostgreSQL services it uses are copied live and move along, with every other app that uses them (turning it on or off restarts the database once). The two servers are paired in the panel (Settings → Servers). Actions: status (where it runs, whether the copy is ready, what would move along, what is in the way), protect {way_back?} (also changes way_back), unprotect, switch (moves it to the other server now, also the way back; visitors wait a few seconds, nothing is lost). Admin only.',
      input: {
        type: 'object',
        properties: {
          slug: appArg,
          action: { type: 'string', enum: ['status', 'protect', 'unprotect', 'switch'] },
          way_back: {
            type: 'string',
            enum: ['button', 'night'],
            description:
              'After a failure: "button" (default) stays on the standby server until someone switches back, "night" returns by itself between 3 and 5 at night once the first server has been well for an hour.',
          },
        },
        required: ['slug', 'action'],
      },
      admin: true,
      readOnlyOk: true,
      run: async (a, ctx) => {
        const f = await import('../failover.ts');
        const x: Protectable = { kind: 'app', x: app(ctx.user, a) };
        const act = need(a, 'action');
        if (act === 'status') return f.failoverView(x);
        if (ctx.readOnly) throw new HttpError(403, 'MCP_FAILOVER_READ_ONLY');
        if (act === 'protect') return f.protect(ctx.user, x, { wayBack: a.way_back });
        if (act === 'switch') return f.switchOver(ctx.user, x);
        if (act !== 'unprotect') throw new HttpError(400, 'MCP_ACTION_FAILOVER');
        await f.unprotect(ctx.user, x);
        return f.failoverView(x);
      },
    },
    {
      name: 'app_update',
      title: 'Update app settings',
      description:
        "Changes an app's settings (address, Supabase link, services, build settings, memory…). Build settings apply on the next deployment (app_deploy).",
      input: {
        type: 'object',
        properties: {
          app: appArg,
          repo_url: { type: 'string', description: 'Switch the source: a Git repo URL, or "" for an upload app.' },
          ...settingsProps,
        },
        required: ['app'],
      },
      limited: 'app',
      run: async (a, ctx) => {
        const x = await A.updateApp(ctx.user, app(ctx.user, a), {
          ...input(a),
          ...(a.repo_url !== undefined ? { repoUrl: a.repo_url } : {}),
        });
        audit(ctx.user.id, 'mcp.app.update', x.slug);
        return appInfo(x);
      },
    },
    {
      name: 'app_deploy',
      title: 'Deploy app',
      description:
        "Builds the app's current source (upload apps: the files on Hangar; Git apps: the latest commit of the branch) and switches to it with zero downtime once the health check passes. Returns a deployment id; follow it with app_get_deployment.",
      input: { type: 'object', properties: { app: appArg }, required: ['app'] },
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        const d = A.enqueueDeploy(x, 'manual', ctx.user.id);
        audit(ctx.user.id, 'mcp.app.deploy', x.slug, String(d.id));
        return {
          deployment_id: d.id,
          status: d.status,
          next: 'Call app_get_deployment until the status is live or failed.',
        };
      },
    },
    {
      name: 'app_get_deployment',
      title: 'Deployment and build log',
      description:
        "A deployment's status (waiting = for the commit's GitHub checks, queued, building, live, failed, skipped = checks failed, cancelled…), its error, the GitHub checks it waits for and the end of the build log. Use it to follow a deploy and to see why a build failed.",
      input: {
        type: 'object',
        properties: {
          app: appArg,
          deployment_id: { type: 'integer', description: 'Default: the latest.' },
          log_bytes: {
            type: 'integer',
            description: 'End of the build log to return (default 12000, max 200000, 0 = none).',
          },
        },
        required: ['app'],
      },
      read: true,
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        const list = A.deployments(x, 500);
        const d = a.deployment_id === undefined ? list[0] : list.find((y) => y.id === Number(a.deployment_id));
        if (!d) throw new HttpError(404, 'DEPLOYMENT_NOT_FOUND');
        const max = Math.min(Math.max(Number(a.log_bytes ?? 12_000) || 0, 0), 200_000);
        const pending = d.status === 'queued' || d.status === 'building';
        // Waiting / skipped deployments never started a build: no log.
        const built = d.status !== 'waiting' && d.status !== 'skipped';
        return {
          ...deploymentInfo(d),
          app_url: A.appUrl(x),
          build_log: max > 0 && built ? await buildLogTail(x.slug, d.id, max) : null,
          ...(d.status === 'waiting'
            ? {
                next: "Waiting for the commit's GitHub checks; it deploys when they pass. Call again in a minute (app_deploy deploys now and cancels the wait).",
              }
            : pending
              ? { next: 'Still running; call again in a little while.' }
              : d.status === 'live'
                ? { next: 'Check the address with hangar_check_url.' }
                : {}),
        };
      },
    },
    {
      name: 'app_logs',
      title: 'App logs',
      description: 'Latest output (stdout/stderr) of the running version, or of a worker.',
      input: {
        type: 'object',
        properties: {
          app: appArg,
          worker: { type: 'string', description: 'Worker name (app_list_jobs) instead of the app.' },
          lines: { type: 'integer', description: 'Default 200, max 2000.' },
        },
        required: ['app'],
      },
      read: true,
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        const lines = Math.min(Math.max(Number(a.lines ?? 200) || 200, 1), 2000);
        if (str(a.worker)) return J.workerLogs(x, str(a.worker), lines);
        const container = await A.liveContainer(x);
        if (!container && A.liveSite(x).static)
          return {
            text: '',
            note: 'A static site is served from files by the proxy: no process, no output. Requests are in app_get_stats.',
          };
        if (!container) return { text: '', note: 'The app has no running version yet.' };
        return agent('GET', `/apps/${x.slug}/containers/${container}/logs?lines=${lines}`);
      },
    },
    {
      name: 'app_list_env',
      title: 'List app env names',
      description:
        "Names of an app's environment variables (values are not returned), and the names generated from the linked Supabase project and services.",
      input: { type: 'object', properties: { app: appArg }, required: ['app'] },
      read: true,
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        const values = await A.readEnv(x);
        const generated = x.supabase_project ? A.supabaseEnvNames(x.supabase_secret === 1) : [];
        return {
          names: Object.keys(values).sort(),
          from_supabase: generated,
          from_services: await serviceEnvNames(A.linkedServices(x)),
        };
      },
    },
    {
      name: 'app_set_env',
      title: 'Set app env',
      description:
        "Sets and/or removes an app's environment variables (available at build and run time). redeploy: true applies them now.",
      input: {
        type: 'object',
        properties: {
          app: appArg,
          set: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: '{"NAME": "value"}; single-line values.',
          },
          unset: { type: 'array', items: { type: 'string' } },
          redeploy: { type: 'boolean' },
        },
        required: ['app'],
      },
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        const set = a.set ?? {};
        if (typeof set !== 'object' || Array.isArray(set)) throw new HttpError(400, 'MCP_ENV_SET_NOT_OBJECT');
        const values = await A.readEnv(x);
        for (const k of Array.isArray(a.unset) ? a.unset : []) if (typeof k === 'string') delete values[k];
        Object.assign(values, set);
        await A.writeEnv(ctx.user, x, values);
        const d = a.redeploy === true ? A.enqueueDeploy(x, 'env', ctx.user.id) : null;
        return { names: Object.keys(values).sort(), deployment_id: d?.id ?? null };
      },
    },
    {
      name: 'app_rollback',
      title: 'Roll back app',
      description:
        'Switches back to an earlier successful deployment using its kept image (no rebuild). app_get lists deployments with can_roll_back_to.',
      input: {
        type: 'object',
        properties: { app: appArg, deployment_id: { type: 'integer' } },
        required: ['app', 'deployment_id'],
      },
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        const id = Number(a.deployment_id);
        const d = A.deployments(x, 200).find((y) => y.id === id);
        if (!d?.image || !['live', 'superseded'].includes(d.status))
          throw new HttpError(400, 'APP_ROLLBACK_UNAVAILABLE');
        const r = A.enqueueDeploy(x, 'rollback', ctx.user.id, id);
        return { deployment_id: r.id, next: 'Call app_get_deployment.' };
      },
    },
    {
      name: 'app_manage',
      title: 'Start, stop or restart app',
      description:
        'Stops, starts or restarts the running version (and its workers). A static site: stop makes it answer 503, start serves it again.',
      input: {
        type: 'object',
        properties: { app: appArg, action: { type: 'string', enum: ['stop', 'start', 'restart'] } },
        required: ['app', 'action'],
      },
      limited: 'app',
      run: async (a, ctx) => {
        const act = need(a, 'action');
        if (!['stop', 'start', 'restart'].includes(act)) throw new HttpError(400, 'MCP_APP_ACTION_INVALID');
        await A.appAction(ctx.user, app(ctx.user, a), act as 'stop' | 'start' | 'restart');
        return { ok: true };
      },
    },
    {
      name: 'app_delete',
      title: 'Delete app',
      description:
        'Deletes an app: its containers, images, env, source on Hangar, jobs, workers and the data of its persistent folders (after a last backup, if backups are set up). Ask the user first.',
      input: { type: 'object', properties: { app: appArg, confirm: confirmArg('app') }, required: ['app', 'confirm'] },
      destructive: true,
      run: async (a, ctx) => {
        await A.deleteApp(ctx.user, app(ctx.user, a), a.confirm);
        return { deleted: true };
      },
    },
    {
      name: 'app_get_stats',
      title: 'App statistics',
      description: 'Requests and 4xx/5xx errors of an app over 24h, 7d or 30d.',
      input: {
        type: 'object',
        properties: { app: appArg, range: { type: 'string', enum: ['24h', '7d', '30d'] } },
        required: ['app'],
      },
      read: true,
      limited: 'app',
      run: async (a, ctx) => {
        const s = appStats(app(ctx.user, a).slug, str(a.range) || '24h');
        return { range: s.range, total: s.total, series_step_seconds: s.step, series: s.series.filter((x) => x.n) };
      },
    },

    // ---- source of upload apps ----
    {
      name: 'app_list_files',
      title: 'List app files',
      description:
        "The files of an upload app's source as it is on Hangar (path and size). Dependency and build folders, .git and .env files are never kept. Use it to pick up work on an app in a new session.",
      input: {
        type: 'object',
        properties: {
          app: appArg,
          prefix: { type: 'string', description: 'Only paths starting with this, e.g. "src/".' },
        },
        required: ['app'],
      },
      read: true,
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        if (x.repo_url) return { note: `This app is built from Git (${x.repo_url}); its files are in the repository.` };
        return agent('GET', `/apps/${x.slug}/source?prefix=${encodeURIComponent(str(a.prefix))}`);
      },
    },
    {
      name: 'app_read_files',
      title: 'Read app files',
      description: 'Contents of files of an upload app (text as utf8, binary as base64). Up to 2 MB per call.',
      input: {
        type: 'object',
        properties: { app: appArg, paths: { type: 'array', items: { type: 'string' } } },
        required: ['app', 'paths'],
      },
      read: true,
      limited: 'app',
      run: async (a, ctx) => agent('POST', `/apps/${app(ctx.user, a).slug}/source/read`, { paths: a.paths }),
    },
    {
      name: 'app_write_files',
      title: 'Write app files (and deploy)',
      description:
        'Sends source files to an upload app: adds or replaces the given files, deletes the given paths, keeps the rest (replace_all: true starts from empty). Send only source: never node_modules, .next, build output or lock-file-less vendored code; .env files are dropped (set env with app_set_env). Text as utf8, binary (images, fonts) as base64. deploy: true builds and ships right after. A Next.js app needs package.json (with "build" and "start" scripts), next.config, and its app/ or pages/ folder; include the package-lock.json if there is one.',
      input: {
        type: 'object',
        properties: {
          app: appArg,
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                content: { type: 'string' },
                encoding: { type: 'string', enum: ['utf8', 'base64'] },
              },
              required: ['path', 'content'],
            },
          },
          delete: { type: 'array', items: { type: 'string' }, description: 'Paths (files or folders) to remove.' },
          replace_all: { type: 'boolean', description: 'Replace the whole source with exactly these files.' },
          deploy: { type: 'boolean', description: 'Build and deploy after writing.' },
        },
        required: ['app'],
      },
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        if (x.repo_url) throw new HttpError(409, 'MCP_APP_BUILT_FROM_GIT', { repoUrl: x.repo_url });
        const r = await agent<Record<string, unknown>>(
          'PUT',
          `/apps/${x.slug}/source`,
          { files: a.files ?? [], delete: a.delete ?? [], replaceAll: a.replace_all === true },
          10 * 60_000,
        );
        audit(ctx.user.id, 'mcp.app.source', x.slug, `${Array.isArray(a.files) ? a.files.length : 0} files`);
        const d = a.deploy === true ? A.enqueueDeploy(x, 'manual', ctx.user.id) : null;
        return {
          ...r,
          deployment_id: d?.id ?? null,
          ...(d ? { next: 'Call app_get_deployment until the status is live or failed.' } : {}),
        };
      },
    },

    // ---- jobs ----
    {
      name: 'app_list_jobs',
      title: 'List cron jobs and workers',
      description: "An app's cron jobs (with next runs and last result) and background workers (with state).",
      input: { type: 'object', properties: { app: appArg }, required: ['app'] },
      read: true,
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        const jobs = J.listJobs(x).map((j) => ({
          ...j,
          next_runs: j.kind === 'cron' && j.enabled ? J.nextRuns(j.schedule, j.tz, 3) : [],
        }));
        const workers = jobs.some((j) => j.kind === 'worker')
          ? (await J.workerStatus(x).catch(() => ({ workers: [] }))).workers
          : [];
        return { jobs, workers };
      },
    },
    {
      name: 'app_save_job',
      title: 'Create or change a cron job or worker',
      description:
        'A cron job runs a command on a schedule in a one-off container from the app\'s live image with its env (e.g. "npm run cleanup" every night). A worker is a long-running extra process from the same image (e.g. "node worker.js"); it follows every deploy. Give id to change an existing one.',
      input: {
        type: 'object',
        properties: {
          app: appArg,
          id: { type: 'integer', description: 'Existing job id (app_list_jobs) to change.' },
          kind: { type: 'string', enum: ['cron', 'worker'] },
          name: { type: 'string', description: 'lowercase letters, digits, dashes.' },
          command: { type: 'string', description: 'Shell command, run with sh -c in the app folder.' },
          schedule: { type: 'string', description: 'cron: "0 3 * * *" (03:00 daily), "*/15 * * * *", "@hourly"…' },
          tz: { type: 'string', description: 'cron: IANA time zone, e.g. Europe/Berlin (default UTC).' },
          memory: { type: 'string', description: 'Default 256m.' },
          enabled: { type: 'boolean' },
        },
        required: ['app'],
      },
      limited: 'app',
      run: async (a, ctx) => {
        const x = app(ctx.user, a);
        const body = {
          kind: a.kind,
          name: a.name,
          command: a.command,
          schedule: a.schedule,
          tz: a.tz,
          memory: a.memory,
          enabled: a.enabled,
        };
        return a.id ? J.updateJob(ctx.user, x, Number(a.id), body) : J.createJob(ctx.user, x, body);
      },
    },
    {
      name: 'app_delete_job',
      title: 'Delete cron job or worker',
      description: 'Deletes a cron job or stops and deletes a worker.',
      input: { type: 'object', properties: { app: appArg, id: { type: 'integer' } }, required: ['app', 'id'] },
      destructive: true,
      limited: 'app',
      run: async (a, ctx) => {
        await J.deleteJob(ctx.user, app(ctx.user, a), Number(a.id));
        return { deleted: true };
      },
    },
    {
      name: 'app_run_job',
      title: 'Run cron job now',
      description: 'Runs a cron job now and returns its exit status and output.',
      input: { type: 'object', properties: { app: appArg, id: { type: 'integer' } }, required: ['app', 'id'] },
      limited: 'app',
      run: async (a, ctx) => J.runJobNow(ctx.user, app(ctx.user, a), Number(a.id)),
    },
  ];
}
