// Apps (Stage 7): records, deploy queue, zero-downtime switch, rollback,
// env variables and the link to a Supabase project.
//
// Each app has two localhost ports (A/B). A deploy starts the new version on
// the port that is not live, the agent health-checks it, then the proxy is
// pointed at it and only after the proxy reports the change is the old
// container removed. Builds run one at a time for the whole server.
//
// Static sites behind Hangar's proxy run no container: the agent copies the
// built files to disk and the proxy serves them (deployments.static = 1; the
// image tag names the files). Switching versions is a proxy change.

import { agent } from '../lib/agent.ts';
import { config } from '../lib/config.ts';
import { audit, db, type User } from '../lib/db.ts';
import { getService, notInFailover } from '../services/services.ts';
import { HttpError } from '../lib/errors.ts';
import { mayAccess } from '../users/scope.ts';
import { noAppsInRehearsal } from '../backups/rehearsal.ts';
import { appInRunningMove } from '../servers/move-journal.ts';
import { allocatePort, canAccess, getProject, slugTaken, syncProxy, SLUG_RE } from '../supabase/projects.ts';
import * as quota from '../users/quotas.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { type App, type SiteInfo, linkedServices } from './app.ts';
import {
  type AppInput,
  str,
  validateSettings,
  parseRedirectDomains,
  checkCatchAllFree,
  setRedirectDomains,
  redirectDomains,
  catchAllHolder,
  catchAllTakenError,
} from './settings.ts';
import { installationForUser } from './repos.ts';
import { enqueueDeploy, heldForMove, current, recoveryBlockers } from './deploys.ts';
export { type App, linkedServices, type Deployment, appUrl, type SiteInfo } from './app.ts';
export { catchAllHolder, catchAllTakenError, redirectDomains } from './settings.ts';
export { readEnv, writeEnv, supabaseEnv, supabaseEnvNames, SUPABASE_ENV_NAMES } from './env.ts';
export {
  holdForMove,
  heldForMove,
  enqueueDeploy,
  releaseWaiting,
  confirmProxy,
  recoveryDeps,
  recoveryBlockers,
  recoveryHold,
  buildRequest,
  deployments,
  queueState,
  recoverDeployments,
} from './deploys.ts';
export {
  memberRepos,
  mayUseInstallation,
  setGithubInstallationResolver,
  githubTokenFor,
  setGithubTokenProvider,
} from './repos.ts';

export function canAccessApp(user: User, a: App) {
  return mayAccess(user, 'app', a);
}

export function getApp(slug: string): App | undefined {
  return db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug) as App | undefined;
}

export function appForUser(user: User, slug: string): App {
  const a = getApp(slug);
  if (!a || !canAccessApp(user, a)) throw new HttpError(404, 'APP_NOT_FOUND');
  return a;
}

export function listApps(user: User): (App & { owner_email: string | null })[] {
  const sql = `SELECT a.*, u.email AS owner_email FROM apps a LEFT JOIN users u ON u.id = a.owner_id`;
  const all = db.prepare(`${sql} ORDER BY a.created_at`).all() as (App & { owner_email: string | null })[];
  return all.filter((a) => canAccessApp(user, a));
}

/** How the live version is served: files from the proxy (static) or a container. */
/**
 * Where the app listens on its server, for a proxy of your own (proxy mode
 * none): `live` is the live version's address (null before the first deploy
 * and for a static site the proxy serves from files); deploys alternate
 * between the two addresses of `both` (the new version starts on the other
 * one), so such a proxy lists both.
 */
export function appLocalAddresses(a: Pick<App, 'active_port' | 'port_a' | 'port_b' | 'live_deployment_id'>): {
  live: string | null;
  both: [string, string] | null;
} {
  if (liveSite(a).static) return { live: null, both: null };
  const at = (port: number) => `127.0.0.1:${port}`;
  return { live: a.active_port ? at(a.active_port) : null, both: [at(a.port_a), at(a.port_b)] };
}

export function liveSite(a: Pick<App, 'live_deployment_id'>): { static: boolean; site: SiteInfo | null } {
  if (!a.live_deployment_id) return { static: false, site: null };
  const d = db.prepare('SELECT static, site FROM deployments WHERE id = ?').get(a.live_deployment_id) as
    { static: number; site: string } | undefined;
  if (!d || d.static !== 1) return { static: false, site: null };
  try {
    return { static: true, site: JSON.parse(d.site || 'null') as SiteInfo | null };
  } catch {
    return { static: true, site: null };
  }
}

// ---------------- create / update / delete ----------------

export async function createApp(user: User, input: AppInput) {
  const slug = str(input.slug).toLowerCase();
  if (!SLUG_RE.test(slug)) throw new HttpError(400, 'SLUG_INVALID');
  if (slugTaken(slug)) throw new HttpError(409, 'SLUG_TAKEN');
  const upload = !str(input.repoUrl);
  // An address with a path (example.com/api): no main domain, a path route
  // on that host instead (domains.ts). `address` is an alias of `domain`.
  if (input.address !== undefined && input.domain === undefined) input.domain = input.address;
  let route: { host: string; path: string } | null = null;
  if (typeof input.domain === 'string' && input.domain.includes('/')) {
    const { parseAddress, hostServer } = await import('../domains/domains.ts');
    const a = parseAddress(input.domain);
    if (a.path) {
      route = { host: a.host, path: a.path };
      input.domain = '';
      const rdRaw = input.redirectDomains;
      if (Array.isArray(rdRaw) ? rdRaw.length : !['', '[]'].includes(str(rdRaw)))
        throw new HttpError(400, 'APP_PATH_ADDRESS_NO_REDIRECTS');
      // No server chosen: the host's.
      if (input.server === undefined || input.server === null || input.server === '')
        input.server = hostServer(a.host) ?? undefined;
    } else input.domain = a.host;
  }
  if (!route && (input.domain === undefined || !str(input.domain)))
    input.domain = config.domainSuffix ? `${slug}.${config.domainSuffix}` : '';
  if (config.proxyMode !== 'none' && !str(input.domain) && !route) throw new HttpError(400, 'DOMAIN_REQUIRED');
  const server = quota.serverFor(user.id, input.server);
  const adopt = { host: null as string | null };
  const v = await validateSettings(
    user,
    { name: input.name ?? slug, branch: input.branch ?? 'main', ...input, repoUrl: upload ? '' : input.repoUrl },
    undefined,
    server,
    adopt,
  );
  const rd = parseRedirectDomains(input.redirectDomains, v.domain ?? null);
  if (v.github_repo) v.github_installation_id = await installationForUser(user, v.github_repo);
  const routes = await import('./path-routes.ts');
  // The route is checked before anything is made.
  const plan = route
    ? routes.checkRoute(
        user,
        { id: 0, slug, domain: null, server_id: server, owner_id: user.id },
        { domain: route.host, pathPrefix: route.path },
        { allowNewHost: true },
      )
    : null;
  checkPlacement(server, v.supabase_project ?? null, v.services ?? '[]');
  linksFenced({ id: 0, slug, services: '[]' }, v.services);
  if (v.catch_all === 1) checkCatchAllFree(server);
  // The member's quota; their CPU ceiling is the default limit.
  const { cpus } = await quota.enforce(user, user.id, {
    kind: 'app',
    slug,
    isNew: true,
    server,
    memMb: quota.memMb(v.memory ?? '512m'),
    cpus: 'cpus' in v ? v.cpus : undefined,
    domains: [v.domain, ...(rd ?? []), ...(plan?.newHost ? [plan.domain] : [])],
    disk: true,
  });
  const portA = await allocatePort([], server);
  const portB = await allocatePort([portA], server);
  db.prepare(
    `INSERT INTO apps (slug, name, owner_id, repo_url, branch, root_dir, output_dir, build_type, container_port, memory, health_path,
       domain, port_a, port_b, supabase_project, supabase_secret, auto_deploy, github_repo, github_installation_id, services, clean_urls, spa)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    slug,
    v.name!,
    user.id,
    v.repo_url!,
    v.branch ?? 'main',
    v.root_dir ?? '',
    v.output_dir ?? '',
    v.build_type ?? 'auto',
    v.container_port ?? null,
    v.memory ?? '512m',
    v.health_path ?? '/',
    v.domain ?? null,
    portA,
    portB,
    v.supabase_project ?? null,
    v.supabase_secret ?? 0,
    v.auto_deploy ?? 1,
    v.github_repo ?? null,
    v.github_installation_id ?? null,
    v.services ?? '[]',
    v.clean_urls ?? 1,
    v.spa ?? 'auto',
  );
  if (server) db.prepare('UPDATE apps SET server_id = ? WHERE slug = ?').run(server, slug);
  if (cpus) db.prepare('UPDATE apps SET cpus = ? WHERE slug = ?').run(cpus, slug);
  if (v.watch_paths !== undefined || v.proxy_timeout_s !== undefined)
    db.prepare('UPDATE apps SET watch_paths = ?, proxy_timeout_s = ? WHERE slug = ?').run(
      v.watch_paths ?? '[]',
      v.proxy_timeout_s ?? null,
      slug,
    );
  if (v.deploy_strategy) db.prepare('UPDATE apps SET deploy_strategy = ? WHERE slug = ?').run(v.deploy_strategy, slug);
  if (v.folders) db.prepare('UPDATE apps SET folders = ? WHERE slug = ?').run(v.folders, slug);
  if (v.release_command) db.prepare('UPDATE apps SET release_command = ? WHERE slug = ?').run(v.release_command, slug);
  if (v.deploy_after_checks !== undefined || v.required_checks !== undefined)
    db.prepare('UPDATE apps SET deploy_after_checks = ?, required_checks = ? WHERE slug = ?').run(
      v.deploy_after_checks ?? 0,
      v.required_checks ?? '[]',
      slug,
    );
  if (rd?.length) setRedirectDomains(getApp(slug)!.id, rd);
  if (adopt.host) routes.adoptHost(adopt.host, getApp(slug)!.id);
  if (plan) routes.insertRoutes(getApp(slug)!, [plan]);
  if (v.catch_all === 1) {
    try {
      db.prepare('UPDATE apps SET catch_all = 1 WHERE slug = ?').run(slug);
    } catch {
      // Taken in the meantime (unique index): the app is made without it.
    }
  }
  audit(user.id, 'app.create', slug, `${v.repo_url || 'upload'}${route ? ` ${route.host}${route.path}` : ''}`);
  const a = getApp(slug)!;
  // The path-only host (or the adopted one) gets its certificate now; the route answers 503 until the first deploy.
  if (plan || adopt.host) await syncProxy().catch((e) => log.error('apps', `proxy sync failed: ${e.message}`));
  // Upload apps are deployed once their files are there.
  if (!upload) enqueueDeploy(a, 'create', user.id, undefined, { skipQuota: true });
  return getApp(slug)!;
}

/**
 * The services an app uses do not change while a move runs on the app or on
 * any service it uses or would use: the move decided at its start which apps
 * freeze and follow it (an app linked meanwhile would write to the frozen
 * original, or stay behind without it).
 */
function linksFenced(a: Pick<App, 'id' | 'slug' | 'services'>, next: string | undefined) {
  if (next === undefined) return;
  const before = linkedServices(a);
  const after = linkedServices({ services: next });
  if (before.length === after.length && after.every((x) => before.includes(x))) return;
  if (heldForMove(a) || appInRunningMove(db, a.slug, after)) throw new HttpError(409, 'APP_MOVING');
  // Everything that uses a protected database moves with it.
  for (const slug of after) if (!before.includes(slug)) notInFailover(getService(slug)!);
}

// Links that need the same server: a service (Docker network) and a
// Supabase project without a domain (reached on 127.0.0.1).
function checkPlacement(server: number | null, project: string | null, servicesJson: string) {
  if (project) {
    // Without a domain the project is only reachable on its own server (127.0.0.1).
    const p = db.prepare('SELECT domain, server_id FROM projects WHERE slug = ?').get(project) as
      { domain: string | null; server_id: number | null } | undefined;
    if (p && !p.domain && (p.server_id ?? null) !== server) throw new HttpError(400, 'APP_PROJECT_OTHER_SERVER');
  }
  for (const slug of JSON.parse(servicesJson || '[]') as string[]) {
    const s = db.prepare('SELECT server_id FROM services WHERE slug = ?').get(slug) as
      { server_id: number | null } | undefined;
    if (s && (s.server_id ?? null) !== server) throw new HttpError(400, 'APP_SERVICE_OTHER_SERVER', { service: slug });
  }
}

export async function updateApp(user: User, a: App, input: AppInput) {
  const adopt = { host: null as string | null };
  const v = await validateSettings(user, input, a, a.server_id ?? null, adopt);
  if ('supabase_project' in v || 'services' in v)
    checkPlacement(a.server_id ?? null, v.supabase_project ?? a.supabase_project, v.services ?? a.services);
  linksFenced(a, v.services);
  if (v.catch_all === 1 || (v.services && v.services !== a.services))
    (await import('../servers/failover.ts')).notProtected(a.slug);
  // The secret key opens the whole project: turning it on needs access to the
  // project, also when someone else had linked it.
  const linked = 'supabase_project' in v ? v.supabase_project : a.supabase_project;
  if (v.supabase_secret === 1 && a.supabase_secret !== 1 && linked) {
    const p = getProject(linked);
    if (!p || !canAccess(user, p)) throw new HttpError(400, 'APP_SUPABASE_PROJECT_NOT_FOUND');
  }
  // A limited token builds only from repos its own apps use: the app's owner
  // may reach more of them, and later pushes deploy with the owner's access.
  if (
    user.scope &&
    v.github_repo &&
    v.github_repo.toLowerCase() !== a.github_repo?.toLowerCase() &&
    !listApps(user).some((x) => x.github_repo?.toLowerCase() === v.github_repo!.toLowerCase())
  )
    throw new HttpError(403, 'APP_REPO_OUTSIDE_TOKEN', { repo: v.github_repo });
  // The owner's repos count (an admin may change a member's app; a member keeps their app's repo).
  if ('github_repo' in v)
    v.github_installation_id = v.github_repo
      ? await installationForUser(user.role === 'admin' ? user : { ...user, id: a.owner_id ?? user.id }, v.github_repo)
      : null;
  const main = 'domain' in v ? (v.domain ?? null) : a.domain;
  let rd = parseRedirectDomains(input.redirectDomains, main, a);
  // The owner's quota: memory, CPU, new domain names.
  const own = new Set([a.domain, ...redirectDomains(a)]);
  const newDomains = [...('domain' in v ? [v.domain] : []), ...(rd ?? [])].filter((d) => d && !own.has(d));
  // (The panel sends every field: only real changes count.)
  const memChanged = 'memory' in v && v.memory !== a.memory;
  const cpuChanged = 'cpus' in v && v.cpus !== a.cpus;
  if (memChanged || cpuChanged || newDomains.length)
    await quota.enforce(user, a.owner_id, {
      kind: 'app',
      slug: a.slug,
      ...(memChanged ? { memMb: quota.appMemAfter(a, { memory: v.memory }) } : {}),
      ...(cpuChanged ? { cpus: v.cpus } : {}),
      domains: newDomains,
    });
  // A redirect domain that became the main domain leaves the list.
  if (rd === undefined && main && redirectDomains(a).includes(main)) rd = redirectDomains(a).filter((d) => d !== main);
  const cols = Object.keys(v);
  if (!cols.length && rd === undefined) return a;
  // Becoming a Git app: the uploaded files are not used any more.
  if (v.repo_url && !a.repo_url) await agent('DELETE', `/apps/${a.slug}/source`).catch(() => {});
  if (v.catch_all === 1 && a.catch_all !== 1) checkCatchAllFree(a.server_id ?? null, a.id);
  if (cols.length) {
    try {
      db.prepare(`UPDATE apps SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(
        ...cols.map((c) => (v as any)[c]),
        a.id,
      );
    } catch (e) {
      // Another app of this server took the catch-all in the meantime (unique index).
      const h = v.catch_all === 1 ? catchAllHolder(a.server_id ?? null, a.id) : undefined;
      if (h) throw catchAllTakenError(h);
      throw e;
    }
  }
  if (rd !== undefined) setRedirectDomains(a.id, rd);
  if (adopt.host && v.domain === adopt.host) (await import('./path-routes.ts')).adoptHost(adopt.host, a.id);
  audit(user.id, 'app.update', a.slug, [...cols, ...(rd !== undefined ? ['redirect_domains'] : [])].join(','));
  // The proxy config carries the domain names, the catch-all and a static site's settings.
  const proxyChange =
    'domain' in v ||
    'proxy_timeout_s' in v ||
    ('catch_all' in v && v.catch_all !== a.catch_all) ||
    rd !== undefined ||
    (('clean_urls' in v || 'spa' in v) && liveSite(a).static);
  if (proxyChange) await syncProxy().catch((e) => log.error('apps', `proxy sync failed: ${e.message}`));
  return getApp(a.slug)!;
}

export async function deleteApp(user: User, a: App, confirm: unknown, options: { skipBackup?: boolean } = {}) {
  if (confirm !== a.slug) throw new HttpError(400, 'APP_CONFIRM_SLUG_MISMATCH');
  if (current?.appId === a.id) throw new HttpError(409, 'APP_DEPLOY_RUNNING');
  if (heldForMove(a)) throw new HttpError(409, 'APP_MOVING');
  (await import('../servers/failover.ts')).notProtected(a.slug);
  const { backupFolders, foldersFree, foldersWithData } = await import('./folders.ts');
  foldersFree(a);
  // Its persistent folders go with it: a last backup first (if backups are
  // set up). No backup, no delete; skipping it is an explicit choice.
  if (!options.skipBackup) {
    const { backupsConfigured } = await import('../backups/backups.ts');
    if ((await foldersWithData(a)).length && (await backupsConfigured())) {
      const b = await backupFolders(a, 'before-delete', user.id);
      if (b && b.status !== 'ok')
        throw new HttpError(502, 'APP_LAST_BACKUP_FAILED', { reason: b.message.slice(0, 300) });
    }
    // The backup can take long: what started meanwhile goes first.
    if (current?.appId === a.id) throw new HttpError(409, 'APP_DEPLOY_RUNNING');
    if (heldForMove(a)) throw new HttpError(409, 'APP_MOVING');
  }
  audit(user.id, 'app.delete', a.slug, options.skipBackup ? 'without a last backup' : '');
  await agent('DELETE', `/apps/${a.slug}`, undefined, 15 * 60_000);
  db.prepare('DELETE FROM apps WHERE id = ?').run(a.id);
  db.prepare('DELETE FROM monitors WHERE target = ?').run(`app:${a.slug}`); // its uptime monitors go with it
  await syncProxy().catch((e) => log.error('apps', `proxy sync failed: ${e.message}`));
  // A service's old copy that waited for this app (move.ts).
  await import('../servers/move.ts')
    .then((m) => m.settleMoves())
    .catch((e) => log.error('apps', `settle moves: ${(e as Error).message}`));
}

export async function appAction(user: User, a: App, act: 'stop' | 'start' | 'restart', opts: { move?: boolean } = {}) {
  // During a move only the move starts and stops it.
  if (!opts.move && heldForMove(a)) throw new HttpError(409, 'APP_MOVING');
  if (act !== 'stop') noAppsInRehearsal();
  // A static site has nothing running: stopping it makes the proxy answer 503.
  if (liveSite(a).static) {
    if (act !== 'restart') {
      db.prepare('UPDATE apps SET status = ? WHERE id = ?').run(act === 'stop' ? 'stopped' : 'live', a.id);
      await syncProxy();
    }
    audit(user.id, `app.${act}`, a.slug);
    return;
  }
  const live = a.live_deployment_id
    ? (db.prepare('SELECT container FROM deployments WHERE id = ?').get(a.live_deployment_id) as
        { container: string } | undefined)
    : undefined;
  if (!live?.container) throw new HttpError(409, 'APP_NO_RUNNING_VERSION');
  // Not (re)started against a database being restored, or one disaster
  // recovery did not bring back that nobody accepted yet (recoveryHold); a
  // move's own start passes only what that move is moving.
  if (act !== 'stop') {
    const held = recoveryBlockers(a, { move: opts.move });
    if (held.length) throw new HttpError(409, 'APP_RECOVERY_INCOMPLETE', { what: held.join(', ') });
  }
  // Starting a stopped app takes memory again (the owner's quota).
  if (act === 'start' && a.status === 'stopped')
    await quota.enforce(user, a.owner_id, {
      kind: 'app',
      slug: a.slug,
      memMb: quota.appMemAfter(a, { start: true }),
      cpus: a.cpus ?? undefined,
    });
  // A (re)start reads the secret files again (new content of an existing path).
  if (act !== 'stop') await (await import('./secret-files.ts')).pushSecretFiles(a);
  await agent('POST', `/apps/${a.slug}/containers/${live.container}/${act}`);
  db.prepare('UPDATE apps SET status = ? WHERE id = ?').run(act === 'stop' ? 'stopped' : 'live', a.id);
  // Path routes of a stopped app answer 503.
  if (act !== 'restart' && (await import('./path-routes.ts')).hasRoutes(a))
    await syncProxy().catch((e) => log.error('apps', `proxy sync failed: ${e.message}`));
  audit(user.id, `app.${act}`, a.slug);
  const { syncWorkers } = await import('./jobs.ts');
  await syncWorkers(a, { move: opts.move }).catch((e) =>
    log.error('apps', `workers ${a.slug}: ${(e as Error).message}`),
  );
}

// For the panel's logo: nextjs, node, laravel, php, vite, react, html, docker (older
// deployments only know node / static / dockerfile).
export function liveFramework(a: App): string | null {
  if (!a.live_deployment_id) return null;
  const k =
    (db.prepare('SELECT kind FROM deployments WHERE id = ?').get(a.live_deployment_id) as { kind: string } | undefined)
      ?.kind ?? '';
  const [kind, fw] = k.split(':');
  return fw || ({ node: 'node', static: 'html', dockerfile: 'docker' } as Record<string, string>)[kind] || null;
}

export async function liveContainer(a: App) {
  if (!a.live_deployment_id) return null;
  return (
    (
      db.prepare('SELECT container FROM deployments WHERE id = ?').get(a.live_deployment_id) as
        { container: string } | undefined
    )?.container ?? null
  );
}
