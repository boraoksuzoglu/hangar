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

import { agent } from './agent.ts';
import { config } from './config.ts';
import { audit, db, type User } from './db.ts';
import { esc, notify } from './notify.ts';
import { notifyT } from './locale.ts';
import { getService, notInFailover, serviceEnvFor, validateLinks } from './services.ts';
import { HttpError } from './errors.ts';
import { mayAccess } from './scope.ts';
import { inRehearsal, noAppsInRehearsal } from './rehearsal.ts';
import { appInRunningMove, runningMove } from './move-journal.ts';
import {
  allocatePort,
  canAccess,
  checkDomain,
  getProject,
  projectKeys,
  proxyStatus,
  publicUrl,
  slugTaken,
  syncProxy,
  type ProxyState,
  type ProxySync,
  SLUG_RE,
} from './projects.ts';
import * as quota from './quotas.ts';
import { log } from '../../agent/src/log.ts';
import { isPort } from '../../agent/src/patterns.ts';

export type App = {
  id: number;
  slug: string;
  name: string;
  owner_id: number | null;
  repo_url: string;
  branch: string;
  root_dir: string;
  output_dir: string;
  build_type: 'auto' | 'dockerfile' | 'node' | 'php' | 'static';
  container_port: number | null;
  memory: string;
  health_path: string;
  domain: string | null;
  port_a: number;
  port_b: number;
  active_port: number | null;
  live_deployment_id: number | null;
  status: string;
  supabase_project: string | null;
  supabase_secret: number;
  auto_deploy: number;
  github_installation_id: number | null;
  github_repo: string | null;
  services: string; // JSON array of linked service slugs
  created_at: string;
  server_id: number | null;
  clean_urls: number;
  spa: 'auto' | 'on' | 'off';
  watch_paths: string; // JSON array of path prefixes (app-watch.ts)
  proxy_timeout_s: number | null; // own domain; null = the proxy's default
  deploy_strategy: 'overlap' | 'single'; // single: the old version stops before the new one starts
  files_live_hash: string | null; // secret files the live version was started with (secret-files.ts)
  // 1: host names no other site serves on its server go to this app (at most one per server).
  catch_all: number;
  // Push deploys wait for the commit's GitHub checks (app-checks.ts).
  deploy_after_checks: number;
  required_checks: string; // JSON array of check names; [] = all
  cpus: number | null; // CPU limit (cores) of its containers, workers and cron jobs; null = none
  folders: string; // JSON array of persistent paths (app-folders.ts)
  folders_hold: number; // 1: their data did not come back from a disaster yet
  release_command: string; // before a new version starts; '' = the framework's own
};

export const linkedServices = (a: Pick<App, 'services'>): string[] => {
  try {
    const v = JSON.parse(a.services ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

export type Deployment = {
  id: number;
  app_id: number;
  // waiting: a push waits for its commit's GitHub checks; skipped: they failed.
  status: 'waiting' | 'queued' | 'building' | 'live' | 'failed' | 'superseded' | 'cancelled' | 'skipped';
  trigger: 'manual' | 'push' | 'rollback' | 'create' | 'env';
  rollback_of: number | null;
  commit_sha: string;
  commit_message: string;
  image: string | null;
  container: string | null;
  container_port: number | null;
  host_port: number | null;
  kind: string;
  base_images: string;
  static: number; // 1: files served by the proxy, no container
  site: string; // JSON facts of a static build (spa detected, 404 page, rule counts)
  error: string;
  checks: string; // JSON state of the GitHub checks waited for ('' = none; app-checks.ts)
  created_by: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

const BUILD_TYPES = ['auto', 'dockerfile', 'node', 'php', 'static'];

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

export const appUrl = (a: Pick<App, 'domain' | 'active_port'>) =>
  a.domain ? `https://${a.domain}` : a.active_port ? `http://127.0.0.1:${a.active_port}` : null;

// ---------------- validation ----------------

type AppInput = {
  server?: unknown;
  name?: unknown;
  slug?: unknown;
  repoUrl?: unknown;
  branch?: unknown;
  rootDir?: unknown;
  outputDir?: unknown;
  buildType?: unknown;
  containerPort?: unknown;
  memory?: unknown;
  healthPath?: unknown;
  domain?: unknown;
  supabaseProject?: unknown;
  supabaseSecret?: unknown;
  autoDeploy?: unknown;
  services?: unknown;
  cleanUrls?: unknown;
  spa?: unknown;
  redirectDomains?: unknown;
  watchPaths?: unknown;
  proxyTimeout?: unknown;
  deployStrategy?: unknown;
  deployAfterChecks?: unknown;
  requiredChecks?: unknown;
  catchAll?: unknown;
  cpus?: unknown;
  releaseCommand?: unknown;
  folders?: unknown;
  address?: unknown;
};

function str(v: unknown) {
  return typeof v === 'string' ? v.trim() : '';
}

// `server`: where a new app goes (an existing one: its own server). `adopt`
// is set when the new main domain is a path-only host the app takes over.
async function validateSettings(
  user: User,
  input: AppInput,
  current?: App,
  server: number | null = current?.server_id ?? null,
  adopt?: { host: string | null },
) {
  const out: Partial<App> = {};
  if (input.services !== undefined) out.services = JSON.stringify(await validateLinks(user, input.services));
  if (input.name !== undefined) {
    const name = str(input.name);
    if (!name || name.length > 60) throw new HttpError(400, 'NAME_LENGTH');
    out.name = name;
  }
  if (input.repoUrl !== undefined && !str(input.repoUrl)) {
    // No repo: an upload app (its files are sent to Hangar).
    out.repo_url = '';
    out.github_repo = null;
  } else if (input.repoUrl !== undefined) {
    let url = str(input.repoUrl).replace(/\/+$/, '');
    if (/^[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`;
    if (!/^https:\/\/[^\s'"@]+$/.test(url)) throw new HttpError(400, 'APP_REPO_URL_INVALID');
    url = url.replace(/\.git$/, '');
    out.repo_url = url;
    // GitHub repos: push webhooks and (for private repos) installation tokens.
    const gm = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/i.exec(url);
    out.github_repo = gm ? gm[1] : null;
  }
  if (input.branch !== undefined) {
    const b = str(input.branch) || 'main';
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(b) || b.startsWith('-')) throw new HttpError(400, 'APP_BRANCH_INVALID');
    out.branch = b;
  }
  for (const [k, col] of [
    ['rootDir', 'root_dir'],
    ['outputDir', 'output_dir'],
  ] as const) {
    if (input[k] === undefined) continue;
    const d = str(input[k]).replace(/^\/+|\/+$/g, '');
    if (d && (!/^[A-Za-z0-9._/-]+$/.test(d) || d.split('/').includes('..')))
      throw new HttpError(400, 'APP_DIRECTORY_INVALID');
    out[col] = d;
  }
  if (input.buildType !== undefined) {
    const t = str(input.buildType) || 'auto';
    if (!BUILD_TYPES.includes(t)) throw new HttpError(400, 'APP_BUILD_TYPE_INVALID');
    out.build_type = t as App['build_type'];
  }
  if (input.containerPort !== undefined) {
    const v = input.containerPort === null || input.containerPort === '' ? null : Number(input.containerPort);
    if (v !== null && !isPort(v)) throw new HttpError(400, 'PORT_INVALID');
    out.container_port = v;
  }
  if (input.memory !== undefined) {
    const m = str(input.memory) || '512m';
    if (!/^\d+[mg]$/.test(m)) throw new HttpError(400, 'MEMORY_FORMAT_INVALID');
    const mb = m.endsWith('g') ? Number(m.slice(0, -1)) * 1024 : Number(m.slice(0, -1));
    if (mb < 64 || mb > 8192) throw new HttpError(400, 'APP_MEMORY_RANGE');
    out.memory = m;
  }
  if (input.cpus !== undefined) out.cpus = quota.parseCpus(input.cpus);
  if (input.healthPath !== undefined) {
    const h = str(input.healthPath) || '/';
    if (!/^\/[^\s]*$/.test(h)) throw new HttpError(400, 'APP_HEALTH_PATH_INVALID');
    out.health_path = h;
  }
  if (input.supabaseProject !== undefined) {
    const s = str(input.supabaseProject);
    if (s) {
      const p = getProject(s);
      if (!p || !canAccess(user, p)) throw new HttpError(400, 'APP_SUPABASE_PROJECT_NOT_FOUND');
    }
    out.supabase_project = s || null;
  }
  if (input.supabaseSecret !== undefined) out.supabase_secret = input.supabaseSecret === true ? 1 : 0;
  if (input.cleanUrls !== undefined) out.clean_urls = input.cleanUrls === false ? 0 : 1;
  if (input.spa !== undefined) {
    const v = input.spa === true ? 'on' : input.spa === false ? 'off' : str(input.spa) || 'auto';
    if (!['auto', 'on', 'off'].includes(v)) throw new HttpError(400, 'APP_SPA_MODE_INVALID');
    out.spa = v as App['spa'];
  }
  if (input.autoDeploy !== undefined) out.auto_deploy = input.autoDeploy === false ? 0 : 1;
  if (input.watchPaths !== undefined)
    out.watch_paths = JSON.stringify((await import('./app-watch.ts')).parseWatchPaths(input.watchPaths));
  if (input.proxyTimeout !== undefined)
    out.proxy_timeout_s = (await import('./app-routes.ts')).parseTimeout(input.proxyTimeout, null);
  if (input.deployStrategy !== undefined) {
    if (input.deployStrategy !== 'overlap' && input.deployStrategy !== 'single')
      throw new HttpError(400, 'APP_DEPLOY_STRATEGY_INVALID');
    out.deploy_strategy = input.deployStrategy;
  }
  if (input.folders !== undefined)
    out.folders = JSON.stringify((await import('./app-folders.ts')).parseFolders(input.folders));
  if (input.releaseCommand !== undefined) {
    const c = str(input.releaseCommand);
    if (c.length > 4000 || /[\r\n\0]/.test(c)) throw new HttpError(400, 'APP_RELEASE_COMMAND_INVALID');
    out.release_command = c;
  }
  if (input.deployAfterChecks !== undefined) out.deploy_after_checks = input.deployAfterChecks === true ? 1 : 0;
  if (input.requiredChecks !== undefined)
    out.required_checks = JSON.stringify((await import('./app-checks.ts')).parseRequiredChecks(input.requiredChecks));
  if (input.catchAll !== undefined) {
    if (typeof input.catchAll !== 'boolean') throw new HttpError(400, 'APP_CATCH_ALL_INVALID');
    out.catch_all = input.catchAll ? 1 : 0;
  }
  if (input.domain !== undefined) {
    let d = str(input.domain).toLowerCase().replace(/\.$/, '');
    if (d && !d.includes('.') && config.domainSuffix) d = `${d}.${config.domainSuffix}`;
    if (!d) out.domain = null;
    // One of the app's own redirect domains may become the main one, and so
    // may a path-only host on the app's server (its routes join the app's site).
    else if (d !== current?.domain) {
      if (current && redirectDomains(current).includes(d)) out.domain = checkDomainFormat(d);
      else if ((await import('./app-routes.ts')).adoptable(user, d, { id: current?.id ?? 0, server_id: server })) {
        out.domain = checkDomainFormat(d);
        if (adopt) adopt.host = d;
      } else out.domain = checkDomain(d);
    }
  }
  // The catch-all answers with the main domain's certificate: it needs one.
  const catchAll = out.catch_all ?? current?.catch_all ?? 0;
  if (catchAll === 1 && !('domain' in out ? out.domain : current?.domain))
    throw new HttpError(400, current?.catch_all === 1 ? 'APP_CATCH_ALL_DOMAIN_LOCKED' : 'APP_CATCH_ALL_NEEDS_DOMAIN');
  return out;
}

// ---------------- catch-all ----------------

/** The app of this server (null = main) that gets host names no other site serves. */
export function catchAllHolder(
  server: number | null,
  exceptAppId?: number,
): Pick<App, 'id' | 'slug' | 'name'> | undefined {
  return db
    .prepare('SELECT id, slug, name FROM apps WHERE catch_all = 1 AND IFNULL(server_id, 0) = ? AND id != ?')
    .get(server ?? 0, exceptAppId ?? 0) as Pick<App, 'id' | 'slug' | 'name'> | undefined;
}

/** The 409 for a server whose catch-all another app already holds. */
export function catchAllTakenError(h: Pick<App, 'slug' | 'name'>) {
  return new HttpError(409, 'APP_CATCH_ALL_TAKEN', { holderName: h.name, holderSlug: h.slug });
}

function checkCatchAllFree(server: number | null, exceptAppId?: number) {
  const h = catchAllHolder(server, exceptAppId);
  if (h) throw catchAllTakenError(h);
}

// ---------------- redirect domains ----------------

// Extra names that answer with a 301 to the app's main domain (same path and
// query), e.g. www.example.com -> example.com. Each gets its own certificate
// and DNS record like any other domain.
const MAX_REDIRECT_DOMAINS = 10;

export function redirectDomains(a: Pick<App, 'id'>): string[] {
  return (
    db.prepare('SELECT domain FROM app_domains WHERE app_id = ? ORDER BY domain').all(a.id) as { domain: string }[]
  ).map((r) => r.domain);
}

function checkDomainFormat(d: string) {
  if (!/^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d))
    throw new HttpError(400, 'DOMAIN_INVALID');
  return d;
}

function parseRedirectDomains(raw: unknown, main: string | null, current?: App): string[] | undefined {
  if (raw === undefined) return undefined;
  // A list, or text: comma/space separated, or a JSON array (some MCP clients send arrays as JSON text).
  let list: unknown = raw;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('[')) {
      try {
        list = JSON.parse(t);
      } catch {
        throw new HttpError(400, 'APP_REDIRECT_DOMAINS_NOT_LIST');
      }
    } else list = t ? t.split(/[\s,]+/) : [];
  }
  if (!Array.isArray(list)) throw new HttpError(400, 'APP_REDIRECT_DOMAINS_NOT_LIST');
  const own = current ? redirectDomains(current) : [];
  const out: string[] = [];
  for (const x of list) {
    let d = str(x).toLowerCase().replace(/\.$/, '');
    if (!d) continue;
    if (!d.includes('.') && config.domainSuffix) d = `${d}.${config.domainSuffix}`;
    if (d === main) throw new HttpError(400, 'APP_REDIRECT_DOMAIN_IS_MAIN');
    if (out.includes(d)) continue;
    // Its own names (the current main one too, when they are swapped) are free.
    if (own.includes(d) || d === current?.domain) checkDomainFormat(d);
    else checkDomain(d);
    out.push(d);
  }
  if (out.length > MAX_REDIRECT_DOMAINS)
    throw new HttpError(400, 'APP_REDIRECT_DOMAINS_TOO_MANY', { max: MAX_REDIRECT_DOMAINS });
  if (out.length && !main) throw new HttpError(400, 'APP_REDIRECT_NEEDS_DOMAIN');
  return out;
}

function setRedirectDomains(appId: number, list: string[]) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM app_domains WHERE app_id = ?').run(appId);
    for (const d of list) db.prepare('INSERT INTO app_domains (domain, app_id) VALUES (?, ?)').run(d, appId);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ---------------- static sites ----------------

export type SiteInfo = { spa: boolean; has404: boolean; redirects: number; headers: number; warnings: number };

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
    const { parseAddress, hostServer } = await import('./domains.ts');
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
  const routes = await import('./app-routes.ts');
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
  if (
    v.catch_all === 1 ||
    (v.services && v.services !== a.services) ||
    (v.folders && v.folders !== a.folders && v.folders !== '[]')
  )
    (await import('./failover.ts')).notProtected(a.slug);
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
  if (adopt.host && v.domain === adopt.host) (await import('./app-routes.ts')).adoptHost(adopt.host, a.id);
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
  (await import('./failover.ts')).notProtected(a.slug);
  const { backupFolders, foldersFree, foldersWithData } = await import('./app-folders.ts');
  foldersFree(a);
  // Its persistent folders go with it: a last backup first (if backups are
  // set up). No backup, no delete; skipping it is an explicit choice.
  if (!options.skipBackup) {
    const { backupsConfigured } = await import('./backups.ts');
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
  await import('./move.ts')
    .then((m) => m.settleMoves())
    .catch((e) => log.error('apps', `settle moves: ${(e as Error).message}`));
}

// ---------------- env ----------------

export async function readEnv(a: App): Promise<Record<string, string>> {
  return (await agent<{ values: Record<string, string> }>('GET', `/apps/${a.slug}/env`)).values;
}

export async function writeEnv(user: User, a: App, values: unknown) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new HttpError(400, 'APP_ENV_INVALID');
  for (const [k, v] of Object.entries(values)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new HttpError(400, 'APP_ENV_NAME_INVALID', { name: k });
    if (typeof v !== 'string' || /[\r\n]/.test(v)) throw new HttpError(400, 'APP_ENV_VALUE_MULTILINE', { name: k });
  }
  await agent('PUT', `/apps/${a.slug}/env`, { values });
  audit(user.id, 'app.env', a.slug, Object.keys(values).join(','));
}

// Variables generated from the linked Supabase project.
export async function supabaseEnv(a: App): Promise<Record<string, string>> {
  if (!a.supabase_project) return {};
  const p = getProject(a.supabase_project);
  if (!p) return {};
  const k = await projectKeys(p, a.supabase_secret === 1);
  const url = publicUrl(p);
  const env: Record<string, string> = {
    SUPABASE_URL: url,
    SUPABASE_ANON_KEY: k.ANON_KEY,
    SUPABASE_PUBLISHABLE_KEY: k.SUPABASE_PUBLISHABLE_KEY,
    NEXT_PUBLIC_SUPABASE_URL: url,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: k.ANON_KEY,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: k.SUPABASE_PUBLISHABLE_KEY,
    VITE_SUPABASE_URL: url,
    VITE_SUPABASE_ANON_KEY: k.ANON_KEY,
    VITE_SUPABASE_PUBLISHABLE_KEY: k.SUPABASE_PUBLISHABLE_KEY,
  };
  if (a.supabase_secret === 1) {
    env.SUPABASE_SECRET_KEY = k.SUPABASE_SECRET_KEY;
    env.SUPABASE_SERVICE_ROLE_KEY = k.SERVICE_ROLE_KEY;
  }
  return env;
}

/** Names the linked Supabase project adds (no values). */
export const supabaseEnvNames = (secret: boolean) =>
  secret ? SUPABASE_ENV_NAMES.concat(['SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) : SUPABASE_ENV_NAMES;

export const SUPABASE_ENV_NAMES = [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'VITE_SUPABASE_URL',
  'VITE_SUPABASE_ANON_KEY',
  'VITE_SUPABASE_PUBLISHABLE_KEY',
];

// ---------------- deploy queue ----------------

const queue: number[] = [];
let current: { appId: number; deploymentId: number } | null = null;

// Deployments that build one given commit instead of the branch's latest
// (disaster recovery: the commit that was live). In memory: the deploy runs
// in the process that queued it.
const pins = new Map<number, { commit: string; notes: string[] }>();

// Apps in a move between servers (move.ts): while held, only the move's
// own deployment runs. Any other deploy is refused (or, if it was already
// waiting for its checks, cancelled when its turn comes): it would build on
// the server the app is leaving, or start an app whose service is frozen.
const moveHolds = new Map<number, { count: number; deployment: number | null }>();

/** Holds the app's deploys for a move; returns the release. */
export function holdForMove(appId: number): () => void {
  const h = moveHolds.get(appId) ?? { count: 0, deployment: null };
  h.count++;
  moveHolds.set(appId, h);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--h.count <= 0) moveHolds.delete(appId);
  };
}

/**
 * A move holds the app: one of this process (holdForMove), or a move of it
 * or of a service it uses that the journal records as running (a `./hangar`
 * CLI process sees that one too).
 */
export const heldForMove = (a: Pick<App, 'id' | 'slug' | 'services'>) =>
  moveHolds.has(a.id) || appInRunningMove(db, a.slug, linkedServices(a));

export function enqueueDeploy(
  a: App,
  trigger: Deployment['trigger'],
  userId: number | null,
  rollbackOf?: number,
  opts: { skipQuota?: boolean; pin?: { commit: string; note: string }; move?: boolean } = {},
): Deployment {
  if (!opts.move && heldForMove(a)) throw new HttpError(409, 'APP_MOVING');
  // New builds need disk: the owner's soft disk limit (rollbacks reuse an image).
  if (!opts.skipQuota && trigger !== 'rollback') quota.checkDisk(userId ? ({ id: userId } as User) : null, a.owner_id);
  // A newer queued deploy of the same app replaces older queued ones.
  db.prepare(
    `UPDATE deployments SET status = 'cancelled', finished_at = datetime('now') WHERE app_id = ? AND status = 'queued'`,
  ).run(a.id);
  // A manual deploy (or a newer push once the wait is turned off) builds the
  // branch's latest commit: pushes waiting for their checks are not needed.
  if (trigger === 'manual' || trigger === 'push')
    db.prepare(
      `UPDATE deployments SET status = 'cancelled', error = ?, finished_at = datetime('now') WHERE app_id = ? AND status = 'waiting'`,
    ).run(
      trigger === 'manual'
        ? "A manual deploy was started; it ships the branch's latest commit."
        : 'Replaced by a newer push; only the latest commit is deployed.',
      a.id,
    );
  const id = Number(
    db
      .prepare('INSERT INTO deployments (app_id, status, trigger, rollback_of, created_by) VALUES (?, ?, ?, ?, ?)')
      .run(a.id, 'queued', trigger, rollbackOf ?? null, userId).lastInsertRowid,
  );
  if (opts.pin && /^[0-9a-f]{40}$/.test(opts.pin.commit))
    pins.set(id, { commit: opts.pin.commit, notes: [opts.pin.note] });
  const hold = moveHolds.get(a.id);
  if (hold && opts.move) hold.deployment = id;
  queue.push(id);
  void pump();
  return db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as Deployment;
}

/**
 * A push deployment that waited for its GitHub checks goes into the queue
 * (app-checks.ts). False if it is not waiting any more (superseded, cancelled).
 */
export function releaseWaiting(id: number, checks: string): boolean {
  const d = db.prepare(`SELECT app_id FROM deployments WHERE id = ? AND status = 'waiting'`).get(id) as
    { app_id: number } | undefined;
  if (!d) return false;
  // Older queued deploys of the app are replaced (a newer one, e.g. a push after the wait was turned off, stays).
  db.prepare(
    `UPDATE deployments SET status = 'cancelled', finished_at = datetime('now') WHERE app_id = ? AND status = 'queued' AND id < ?`,
  ).run(d.app_id, id);
  if (
    Number(
      db
        .prepare(`UPDATE deployments SET status = 'queued', checks = ? WHERE id = ? AND status = 'waiting'`)
        .run(checks, id).changes,
    ) !== 1
  )
    return false;
  queue.push(id);
  void pump();
  return true;
}

async function pump() {
  if (current) return;
  while (queue.length) {
    const id = queue.shift()!;
    const d = db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as Deployment | undefined;
    if (!d || d.status !== 'queued') continue;
    current = { appId: d.app_id, deploymentId: id };
    try {
      await runDeployment(d);
    } catch (e) {
      log.error('apps', `deploy ${id}: ${(e as Error).message}`);
    } finally {
      current = null;
    }
  }
  // Queue empty: let the build environment go idle.
  import('./nodes.ts').then((n) => n.onEveryServer('POST', '/builder/stop')).catch(() => {});
}

function finish(id: number, status: Deployment['status'], fields: Partial<Deployment> = {}) {
  const cols = Object.keys(fields);
  db.prepare(
    `UPDATE deployments SET status = ?, finished_at = datetime('now')${cols.map((c) => `, ${c} = ?`).join('')} WHERE id = ?`,
  ).run(status, ...cols.map((c) => (fields as any)[c]), id);
}

// Wait until the proxy reports that it applied this change for the domain:
// a result newer than `since` that carries the revision the sync sent
// (`rev`, from agents and nginx helpers that report one; otherwise the time
// alone counts). A report of another revision is someone else's change and
// is waited past. An error (nginx -t refused the new vhost and the helper
// put the old one back; Caddy refused the config), a failed sync of the
// server that serves it, no report at all or no fresh one in time all mean
// the traffic may still go to the old version: the cutover is not
// confirmed and the caller keeps it.
const PROXY_CONFIRM_MS = { tries: 120, every: 1500 };
export async function confirmProxy(
  domain: string | null,
  since: number,
  sync?: ProxySync,
  server?: number | null,
): Promise<void> {
  if (!domain || config.proxyMode === 'none') return;
  const down = sync?.failed.find((f) => f.server === (server ?? null));
  if (down) throw new Error(`The proxy on ${down.name} did not take the change: ${down.message}`);
  const rev = sync?.revisions[domain];
  let last = 'no report from the proxy';
  for (let i = 0; i < PROXY_CONFIRM_MS.tries; i++) {
    const st = (await proxyStatus().catch(() => ({}) as Record<string, ProxyState>))[domain];
    if (st && Date.parse(st.at) >= since - 1000 && !(rev && st.rev && st.rev !== rev)) {
      if (st.state === 'ok') return;
      if (st.state === 'error') throw new Error(`The proxy did not take the new version: ${st.message ?? 'error'}`);
      last = `${st.state}: ${st.message ?? ''}`;
    }
    await new Promise((r) => setTimeout(r, PROXY_CONFIRM_MS.every));
  }
  throw new Error(`The proxy did not confirm the new version in time (${last}).`);
}

/**
 * The app's Supabase project and linked services: their status, recovery
 * hold, and whether a move of that project or service is running (it is
 * "restoring" then because of the move, not because of a recovery).
 */
export function recoveryDeps(a: App) {
  const deps: { what: string; status: string | undefined; held: boolean; moving: boolean }[] = [];
  const add = (kind: 'project' | 'service', slug: string) => {
    const r = db.prepare(`SELECT status, recovery_hold FROM ${kind}s WHERE slug = ?`).get(slug) as
      { status: string; recovery_hold: number } | undefined;
    deps.push({
      what: `${kind} ${slug}`,
      status: r?.status,
      held: !!r?.recovery_hold,
      moving: !!runningMove(db, kind, slug),
    });
  };
  if (a.supabase_project) add('project', a.supabase_project);
  for (const slug of linkedServices(a)) add('service', slug);
  return deps;
}

/**
 * What keeps the app from starting (a deploy, a start, its workers): its
 * project or a linked service that disaster recovery did not bring back and
 * nobody accepted yet (recovery_hold), or one being restored. `move`: the
 * app's own move starts it, and a project or service in a running move is
 * "restoring" because of that move: only that one passes.
 */
export function recoveryBlockers(a: App, opts: { move?: boolean } = {}): string[] {
  return recoveryDeps(a)
    .filter((x) => x.held || (x.status === 'restoring' && !(opts.move && x.moving)))
    .map((x) => x.what);
}

/**
 * Why a deploy must not start now because of a recovery, or null. Every
 * deploy passes here (manual, push, a push released after its GitHub
 * checks, rollback, env change, a move's own deploy), so no path starts an
 * app against a database that is not back:
 *  - its Supabase project or a linked service is being restored (or
 *    created), or disaster recovery did not bring it back and nobody
 *    accepted it yet (recovery_hold: restored or started by hand): never;
 *    a move's own deploy (`move`) passes only the project or service that
 *    move is moving ("restoring" because of it), never a held one;
 *  - an automatic deploy (a push) of an app disaster recovery has not
 *    brought back yet ("restoring"), or whose project or service is in
 *    error (a failed or empty restore): not; a person deploys it once they
 *    are fixed;
 *  - its persistent folders are not back (folders_hold): never while the
 *    recovery is at it, and afterwards only by a person, who accepts that
 *    they start empty.
 * The states are the registry's, so the hold outlasts a restart of the core.
 */
export function recoveryHold(a: App, trigger: Deployment['trigger'], opts: { move?: boolean } = {}): string | null {
  const deps = recoveryDeps(a);
  const busy = deps.filter((x) => (x.status === 'restoring' || x.status === 'creating') && !(opts.move && x.moving));
  if (busy.length)
    return `Not deployed: ${busy.map((x) => `${x.what} (${x.status})`).join(', ')} is not back yet. Deploy it once it is.`;
  const held = deps.filter((x) => x.held);
  if (held.length)
    return `Not deployed: disaster recovery did not bring back ${held.map((x) => x.what).join(', ')} (it may be empty). Restore its data, or start it to accept it as it is, then deploy.`;
  if (a.folders_hold && a.folders !== '[]') {
    if (a.status === 'restoring')
      return 'Not deployed: disaster recovery has not brought back its persistent folders yet. If it was interrupted, restore them on the Folders page or take them off the list, then deploy.';
    if (trigger !== 'manual')
      return 'Not deployed automatically: disaster recovery did not bring back its persistent folders. Restore them on the Folders page, or deploy by hand to start with empty ones.';
  }
  if (trigger !== 'push') return null;
  if (a.status === 'restoring')
    return 'Not deployed: disaster recovery has not brought this app back yet; it is built once its project and services are restored.';
  const failed = deps.filter((x) => x.status === 'error');
  if (failed.length)
    return `Not deployed automatically: ${failed.map((x) => x.what).join(', ')} is in error (after a failed restore it may be empty). Deploy it by hand once it is fixed.`;
  return null;
}

/** What the agent needs to build and start a version of the app from its source. */
export async function buildRequest(
  a: App,
  id: number,
  hostPort: number,
  extraEnv: Record<string, string>,
  networks: string[],
) {
  const gitToken = await githubTokenFor(a);
  return {
    deployId: id,
    source: a.repo_url ? 'git' : 'upload',
    repoUrl: a.repo_url,
    branch: a.branch,
    rootDir: a.root_dir,
    outputDir: a.output_dir,
    buildType: a.build_type,
    containerPort: a.container_port,
    hostPort,
    memory: a.memory,
    // Only sent when set (older agents do not know it).
    ...(a.cpus ? { cpus: a.cpus } : {}),
    healthPath: a.health_path,
    extraEnv,
    networks,
    // Static sites need an address the proxy answers on.
    staticFiles: !!a.domain && config.proxyMode !== 'none',
    // Only sent when set, so an older agent keeps working for overlap apps.
    ...(a.deploy_strategy === 'single' ? { single: true } : {}),
    ...(a.folders !== '[]' ? { folders: JSON.parse(a.folders) } : {}),
    ...(a.release_command ? { releaseCommand: a.release_command } : {}),
    ...(a.domain ? { url: `https://${a.domain}` } : {}),
    ...(gitToken ? { gitToken } : {}),
  };
}

async function runDeployment(d: Deployment) {
  const a = db.prepare('SELECT * FROM apps WHERE id = ?').get(d.app_id) as App | undefined;
  if (!a) return finish(d.id, 'cancelled');
  const hold = moveHolds.get(a.id);
  if (hold && hold.deployment !== d.id)
    return finish(d.id, 'cancelled', {
      error: 'The app is moving to another server; deploy it again once the move is over.',
    });
  // A rehearsal copy builds and starts no app (production credentials): the
  // deploy is cancelled and says why; ending rehearsal mode deploys them.
  if (inRehearsal())
    return finish(d.id, 'cancelled', { error: 'Rehearsal mode: apps are built once rehearsal mode is ended.' });
  // A move's own deploy is sequenced by the move (move.ts); the recovery
  // checks hold for it too, except for what that move itself is moving.
  const recovering = recoveryHold(a, d.trigger, { move: !!hold });
  if (recovering) return finish(d.id, 'cancelled', { error: recovering });
  // Protected by failover and running on the other server (or nobody can say): the registry follows first.
  if (!(await (await import('./failover.ts')).mayDeploy(a)))
    return finish(d.id, 'cancelled', {
      error:
        'Failover: this server may not run the app right now (it moved, or its guard does not answer). Deploy again in a minute.',
    });
  // Deployed by hand without its data: accepted as it is.
  if (a.folders_hold) db.prepare('UPDATE apps SET folders_hold = 0 WHERE id = ?').run(a.id);
  db.prepare(`UPDATE deployments SET status = 'building', started_at = datetime('now') WHERE id = ?`).run(d.id);
  db.prepare(`UPDATE apps SET status = 'building' WHERE id = ?`).run(a.id);
  const hostPort = a.active_port === a.port_a ? a.port_b : a.port_a;
  // Set once the new version is live: later errors (clean-up) do not undo it.
  let committed = false;
  try {
    const linked = await serviceEnvFor(linkedServices(a));
    const extraEnv = { ...(await supabaseEnv(a)), ...linked.env };
    const networks = linked.networks;
    let r: {
      image: string;
      container: string | null;
      static?: boolean;
      site?: SiteInfo;
      commit?: string;
      commitMessage?: string;
      kind?: string;
      containerPort: number | null;
      baseImages?: Record<string, string>;
    };
    // Secret files on the app's server before anything starts.
    const filesHash = await (await import('./secret-files.ts')).pushSecretFiles(a);
    const old =
      d.trigger === 'rollback' && d.rollback_of
        ? (db.prepare('SELECT * FROM deployments WHERE id = ? AND app_id = ?').get(d.rollback_of, a.id) as
            Deployment | undefined)
        : undefined;
    if (d.trigger === 'rollback' && (!old?.image || (!old.container_port && old.static !== 1)))
      throw new Error('This version has no image.');
    if (old?.image && old.static === 1) {
      // A static version: its files (extracted again from the kept image if pruned).
      await agent('POST', `/apps/${a.slug}/static/prepare`, { image: old.image }, 10 * 60_000);
      r = {
        image: old.image,
        container: null,
        static: true,
        site: JSON.parse(old.site || 'null') ?? undefined,
        commit: old.commit_sha,
        commitMessage: `rollback: ${old.commit_message}`,
        kind: old.kind,
        containerPort: null,
        baseImages: JSON.parse(old.base_images || '{}'),
      };
    } else if (old?.image) {
      const rr = await agent<{ container: string }>(
        'POST',
        `/apps/${a.slug}/run-image`,
        {
          deployId: d.id,
          image: old.image,
          hostPort,
          containerPort: old.container_port,
          memory: a.memory,
          healthPath: a.health_path,
          extraEnv,
          networks,
          ...(a.deploy_strategy === 'single' ? { single: true } : {}),
          ...(a.cpus ? { cpus: a.cpus } : {}),
        },
        10 * 60_000,
      );
      r = {
        image: old.image,
        container: rr.container,
        commit: old.commit_sha,
        commitMessage: `rollback: ${old.commit_message}`,
        kind: old.kind,
        containerPort: old.container_port,
        baseImages: JSON.parse(old.base_images || '{}'),
      };
    } else {
      // A push that waited for its checks builds exactly that commit, not a newer one on the branch.
      const gated = pins.get(d.id) ?? (d.checks ? (await import('./app-checks.ts')).buildPin(d) : null);
      pins.delete(d.id);
      r = await agent(
        'POST',
        `/apps/${a.slug}/deploy`,
        {
          ...(await buildRequest(a, d.id, hostPort, extraEnv, networks)),
          ...(gated ? { commit: gated.commit, notes: gated.notes } : {}),
        },
        45 * 60_000,
      );
    }
    // Switch traffic: the proxy is pointed at the new version first (its
    // site comes from the app row and the deployment's fields). Only once the
    // proxy confirms it is the new version committed (live, the old one
    // superseded) and the old one retired; otherwise everything goes back to
    // the old version, which never stopped serving.
    const previous = a.live_deployment_id;
    const fields: Partial<Deployment> = {
      image: r.image,
      container: r.container,
      container_port: r.containerPort,
      host_port: r.static ? null : hostPort,
      static: r.static ? 1 : 0,
      site: r.static ? JSON.stringify(r.site ?? null) : '',
      commit_sha: r.commit ?? '',
      commit_message: (r.commitMessage ?? '').slice(0, 300),
      kind: r.kind ?? '',
      base_images: JSON.stringify(r.baseImages ?? {}),
    };
    const cols = Object.keys(fields);
    db.prepare(`UPDATE deployments SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(
      ...cols.map((c) => (fields as any)[c]),
      d.id,
    );
    // Only where it was built: an app that changed servers meanwhile keeps
    // its registry as it is, and this version's container goes.
    const placed =
      Number(
        db
          .prepare(
            `UPDATE apps SET active_port = ?, live_deployment_id = ?, status = 'live' WHERE id = ? AND server_id IS ?`,
          )
          .run(r.static ? null : hostPort, d.id, a.id, a.server_id ?? null).changes,
      ) === 1;
    if (!placed) {
      if (r.container)
        await (
          await import('./nodes.ts')
        )
          .agentOn(a.server_id ?? null, 'POST', `/apps/${a.slug}/containers/${r.container}/stop`)
          .catch((e) => log.error('apps', `stop ${r.container}: ${(e as Error).message}`));
      throw new Error('The app moved to another server while this deploy ran; it was not switched to it.');
    }
    try {
      const since = Date.now();
      const sync = await syncProxy();
      if (previous) await confirmProxy(a.domain, since, sync, a.server_id);
    } catch (e) {
      await cutoverBack(a, previous, r.container);
      throw e;
    }
    db.prepare(`UPDATE apps SET files_live_hash = ? WHERE id = ?`).run(filesHash, a.id);
    finish(d.id, 'live');
    if (previous)
      db.prepare(`UPDATE deployments SET status = 'superseded' WHERE id = ? AND status = 'live'`).run(previous);
    committed = true;
    import('./uptime.ts').then((u) => u.autoWatch(`app:${a.slug}`)).catch(() => {});
    // Background workers move to the new image too.
    import('./jobs.ts')
      .then((j) => j.syncWorkers(a, { move: !!hold }))
      .catch((e) => log.error('apps', `workers ${a.slug}: ${(e as Error).message}`));
    const keepImages = (
      db
        .prepare(
          `SELECT image FROM deployments WHERE app_id = ? AND image IS NOT NULL AND status IN ('live', 'superseded') ORDER BY id DESC LIMIT 5`,
        )
        .all(a.id) as {
        image: string;
      }[]
    ).map((x) => x.image);
    // Static: no container to keep ('' removes an older container version);
    // the files of the kept images stay for rollbacks.
    const keepSites = keepImages.map((x) => Number(/:(\d+)$/.exec(x)?.[1])).filter((x) => x > 0);
    await agent('POST', `/apps/${a.slug}/activate`, {
      container: r.container ?? '',
      keepImages,
      keepSites,
      deploy: d.id,
    });
    const commit = `${r.commit ? ` · ${esc(r.commit.slice(0, 7))}` : ''}${r.commitMessage ? ` ${esc(r.commitMessage.slice(0, 80))}` : ''}`;
    notify(
      'deploy_ok',
      `🚀 ${notifyT('apps:deploy.live', { app: esc(a.name), id: d.id, commit })}${appUrl(a) ? `\n${esc(appUrl(a)!)}` : ''}`,
      { key: String(d.id), everyMs: 0 },
    );
  } catch (e) {
    if (committed) {
      // The new version serves; only retiring the old one failed.
      log.error('apps', `deploy ${d.id} of ${a.slug} is live; clean-up failed: ${(e as Error).message}`);
      return;
    }
    notify(
      'deploy_failed',
      {
        title: notifyT('apps:deploy.failed.title', { app: a.name, id: d.id }),
        text: `${a.live_deployment_id ? `${notifyT('apps:deploy.failed.liveKeepsRunning')}\n` : ''}${(e as Error).message.slice(0, 300)}`,
        severity: 'critical',
        icon: '❌',
        link: `${config.panelUrl}/apps/${a.slug}`,
        fields: [
          { name: notifyT('apps:fields.app'), value: a.name },
          { name: notifyT('apps:fields.deploy'), value: `#${d.id}` },
          ...(d.commit_sha ? [{ name: notifyT('apps:fields.commit'), value: d.commit_sha.slice(0, 7) }] : []),
        ],
      },
      { key: String(d.id), everyMs: 0 },
    );
    db.prepare(`UPDATE apps SET status = ? WHERE id = ?`).run(a.live_deployment_id ? 'live' : 'failed', a.id);
    finish(d.id, 'failed', { error: (e as Error).message.slice(0, 2000) });
  }
}

// A cutover the proxy did not confirm: the app points at its previous
// version again (the proxy too), whose container is started in case a
// single-instance deploy stopped it; the new container is stopped so it
// holds no port the next deploy needs.
async function cutoverBack(a: App, previous: number | null, container: string | null) {
  db.prepare(`UPDATE apps SET active_port = ?, live_deployment_id = ? WHERE id = ?`).run(a.active_port, previous, a.id);
  await syncProxy().catch((e) => log.error('apps', `proxy sync back to the old version: ${e.message}`));
  const old = previous
    ? (db.prepare('SELECT container FROM deployments WHERE id = ?').get(previous) as { container: string | null })
    : undefined;
  if (old?.container)
    await agent('POST', `/apps/${a.slug}/containers/${old.container}/start`).catch((e) =>
      log.error('apps', `start ${old.container} again: ${e.message}`),
    );
  if (container && container !== old?.container)
    await agent('POST', `/apps/${a.slug}/containers/${container}/stop`).catch((e) =>
      log.error('apps', `stop ${container}: ${e.message}`),
    );
}

export function deployments(a: App, limit = 30): Deployment[] {
  return db
    .prepare('SELECT * FROM deployments WHERE app_id = ? ORDER BY id DESC LIMIT ?')
    .all(a.id, limit) as Deployment[];
}

export function queueState() {
  return { current, queued: queue.length };
}

// Deployments interrupted by a restart of the core.
export function recoverDeployments() {
  // A cutover cut off by the restart: the app already pointed at the new
  // version, which the proxy never confirmed. It goes back to the version
  // that was live (whose row still says so); the new container is stopped.
  const cut = db
    .prepare(
      `SELECT a.id, a.slug, a.server_id, d.id AS deployment, d.container FROM apps a JOIN deployments d ON d.id = a.live_deployment_id WHERE d.status = 'building'`,
    )
    .all() as { id: number; slug: string; server_id: number | null; deployment: number; container: string | null }[];
  for (const c of cut) {
    const prev = db
      .prepare(
        `SELECT id, host_port, static FROM deployments WHERE app_id = ? AND status = 'live' AND id != ? ORDER BY id DESC LIMIT 1`,
      )
      .get(c.id, c.deployment) as { id: number; host_port: number | null; static: number } | undefined;
    db.prepare('UPDATE apps SET live_deployment_id = ?, active_port = ? WHERE id = ?').run(
      prev?.id ?? null,
      prev && prev.static !== 1 ? prev.host_port : null,
      c.id,
    );
    log.warn(
      'apps',
      `deploy ${c.deployment} of ${c.slug} was cut off during its switch: back to ${prev ? `deploy ${prev.id}` : 'no version'}`,
    );
    if (c.container && !c.server_id)
      void agent('POST', `/apps/${c.slug}/containers/${c.container}/stop`).catch((e) =>
        log.error('apps', `stop ${c.container}: ${(e as Error).message}`),
      );
  }
  db.prepare(
    `UPDATE deployments SET status = 'failed', error = 'Hangar restarted; the deploy was interrupted.', finished_at = datetime('now')
              WHERE status IN ('building')`,
  ).run();
  for (const d of db.prepare(`SELECT id FROM deployments WHERE status = 'queued' ORDER BY id`).all() as {
    id: number;
  }[])
    queue.push(d.id);
  db.prepare(
    `UPDATE apps SET status = CASE WHEN live_deployment_id IS NULL THEN 'failed' ELSE 'live' END WHERE status = 'building'`,
  ).run();
  void pump();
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
  if (act !== 'restart' && (await import('./app-routes.ts')).hasRoutes(a))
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

/**
 * GitHub repos a member may use through the GitHub App (its installation
 * token): only those their own apps already use with it. The App can read
 * every repo of its installations, so anything else would let a member
 * build (and read) a private repo they have no access to on GitHub. Public
 * repos need no App: they are cloned without a token. Admins: every repo.
 * Lower-case names.
 */
export function memberRepos(user: Pick<User, 'id'>): Set<string> {
  const rows = db
    .prepare(
      `SELECT DISTINCT lower(github_repo) AS r FROM apps WHERE owner_id = ? AND github_repo IS NOT NULL AND github_repo != '' AND github_installation_id IS NOT NULL`,
    )
    .all(user.id) as { r: string }[];
  return new Set(rows.map((x) => x.r));
}
/** Whether an app of this owner may get the GitHub App's token for this repo. */
export function mayUseInstallation(ownerId: number | null, fullName: string) {
  if (ownerId === null) return false;
  const role = (db.prepare('SELECT role FROM users WHERE id = ?').get(ownerId) as { role: string } | undefined)?.role;
  return role === 'admin' || memberRepos({ id: ownerId }).has(fullName.toLowerCase());
}
const installationForUser = (user: User, fullName: string) =>
  user.role === 'admin' || memberRepos(user).has(fullName.toLowerCase())
    ? githubInstallationFor(fullName)
    : Promise.resolve(null);

// Filled in by the GitHub integration (7.2).
let githubInstallationFor: (fullName: string) => Promise<number | null> = async () => null;
export function setGithubInstallationResolver(fn: (fullName: string) => Promise<number | null>) {
  githubInstallationFor = fn;
}
export let githubTokenFor: (a: App) => Promise<string | null> = async () => null;
export function setGithubTokenProvider(fn: (a: App) => Promise<string | null>) {
  githubTokenFor = fn;
}
