// Project registry operations on top of the agent.

import { agent } from './agent.ts';
import { config } from './config.ts';
import { portsInRows, pruneReservations, releasePort, reservePort } from './port-reservations.ts';
import { HttpError } from './errors.ts';
import { audit, db, type Project, type User } from './db.ts';
import { runningMove } from './move-journal.ts';
import * as quota from './quotas.ts';
import { mayAccess } from './scope.ts';
import { log, publicDetail } from '../../agent/src/log.ts';
import { DOMAIN_RE, SLUG_RE } from '../../agent/src/patterns.ts';

export { SLUG_RE };
const RESERVED_SLUGS = new Set(['new', 'api', 'admin', 'settings', 'users', 'setup', 'login']);

// HttpError lives in errors.ts; re-exported here for the modules that import it from this one.
export { HttpError } from './errors.ts';

export function canAccess(user: User, p: Project) {
  return mayAccess(user, 'project', p);
}

export function getProject(slug: string): Project | undefined {
  return db.prepare('SELECT * FROM projects WHERE slug = ?').get(slug) as Project | undefined;
}

export function projectForUser(user: User, slug: string): Project {
  const p = getProject(slug);
  if (!p || !canAccess(user, p)) throw new HttpError(404, 'PROJECT_NOT_FOUND');
  return p;
}

export function projectByDomain(host: string): Project | undefined {
  const domain = host.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  return db
    .prepare(
      `SELECT * FROM projects WHERE domain = ?1
       OR id = (SELECT project_id FROM project_domains WHERE domain = ?1)`,
    )
    .get(domain) as Project | undefined;
}

export function listProjects(user: User): (Project & { owner_email: string | null })[] {
  const sql = `SELECT p.*, u.email AS owner_email FROM projects p LEFT JOIN users u ON u.id = p.owner_id`;
  const all = db.prepare(`${sql} ORDER BY p.created_at`).all() as (Project & { owner_email: string | null })[];
  return all.filter((p) => canAccess(user, p));
}

export function publicUrl(p: Pick<Project, 'domain' | 'gw_port'>) {
  return p.domain ? `https://${p.domain}` : `http://127.0.0.1:${p.gw_port}`;
}

/** Where the project's API gateway listens on its server: what a proxy of your own forwards to. */
export const localAddress = (p: Pick<Project, 'gw_port'>) => `127.0.0.1:${p.gw_port}`;

// The status text after a primary-domain change starts with this; the panel
// shows its own (translated) notice for it.
export const PRIMARY_DOMAIN_TEXT = 'The main domain is now ';

/**
 * How the panel shows a status text. The texts are English sentences, stored
 * once (i18n.ts); the panel gets this tone instead of matching their words:
 * 'warn' when a running resource reports a warning or a failed job (a move
 * or an upgrade that failed and left it as it was, a move that finished
 * with something left to sort out, a service started with warnings), else
 * 'info'.
 */
export const statusTone = (message: string | null | undefined): 'warn' | 'info' =>
  message && /^Warning: |^Moved .*, but |\bfailed\b|\bincomplete\b/i.test(message) ? 'warn' : 'info';

// Status messages are shown to everyone with access to the resource and
// often quote an agent's report: cleaned like an error text (log.ts).
export function setStatus(id: number, status: string, message = '') {
  db.prepare('UPDATE projects SET status = ?, status_message = ? WHERE id = ?').run(
    status,
    publicDetail(message, 2000),
    id,
  );
}

// A port is reserved in the registry before the agent is asked whether it
// is free (port-reservations.ts): concurrent creations, also from a CLI
// process, never get the same one.
export async function allocatePort(alsoTaken: number[] = [], server: number | null = null): Promise<number> {
  pruneReservations(db);
  const used = new Set([...portsInRows(db), ...alsoTaken]);
  for (let port = config.portMin; port <= config.portMax; port++) {
    if (used.has(port) || !reservePort(db, port)) continue;
    let free = false;
    try {
      ({ free } = await (await import('./nodes.ts')).agentOn<{ free: boolean }>(server, 'GET', `/ports/${port}`));
    } finally {
      if (!free) releasePort(db, port);
    }
    if (free) return port;
  }
  throw new HttpError(409, 'PORTS_EXHAUSTED');
}

// Tell the proxy which domains exist (BYO nginx mode).
export type ProxySite = {
  domain: string;
  // routes: a path-only host (domains.ts): no site at its root (404), only
  // the path routes of other apps.
  kind: 'panel' | 'project' | 'app' | 'static' | 'redirect' | 'routes';
  gwPort?: number;
  slug?: string;
  port?: number;
  deploy?: number;
  cleanUrls?: boolean;
  spa?: string;
  stopped?: boolean;
  target?: string;
  to?: { url: string; status: 301 | 302; keepPath: boolean }; // redirect to any URL (redirects.ts)
  timeout?: number; // app: proxy timeout of its own domain (app-routes.ts)
  routes?: { prefix: string; strip: boolean; port: number | null; timeout: number; slug: string }[]; // path routes of other apps
  redirects?: { prefix: string; url: string; status: 301 | 302; keepPath: boolean }[]; // path redirects to any URL (redirects.ts)
  catchAll?: boolean; // app / static: host names no other site serves on its server go to it
};

// Statuses whose project or service the proxy leaves out (syncProxy), and
// a recovery not accepted yet (recovery_hold: disaster recovery did not
// bring it back; it may be empty or half restored, whatever its status).
const UNSERVED = "('deleting', 'restoring')";

/**
 * What a proxy sync did: the revision of every site sent (from the agents
 * that report one), and the joined servers whose proxy did not take its
 * list (the main server's failure throws).
 */
export type ProxySync = {
  revisions: Record<string, string>;
  failed: { server: number | null; name: string; message: string }[];
};

// One sync at a time: each reads the registry and sends what it read, so a
// sync that read older rows can never land after a newer one.
let syncing: Promise<unknown> = Promise.resolve();

export function syncProxy(): Promise<ProxySync> {
  const run = syncing.then(syncProxyNow, syncProxyNow);
  syncing = run.catch(() => {});
  return run;
}

async function syncProxyNow(): Promise<ProxySync> {
  const out: ProxySync = { revisions: {}, failed: [] };
  // Called after every address change: monitors tied to a resource follow it.
  await import('./uptime.ts')
    .then((u) => u.followAddresses())
    .catch((e) => log.error('projects', `uptime follow: ${(e as Error).message}`));
  // A host with path redirects stays served; a path-only host goes away with its last path.
  const urlRedirects = await import('./redirects.ts');
  urlRedirects.healHosts();
  db.prepare(
    'DELETE FROM route_hosts WHERE domain NOT IN (SELECT domain FROM app_routes) AND domain NOT IN (SELECT host FROM redirects)',
  ).run();
  if (config.proxyMode === 'none') return out;
  const sites: ProxySite[] = [];
  // A project or service being restored (a restore from a backup, disaster
  // recovery, a move) is not served: until its data is back it would answer
  // with its old keys and passwords over an empty or half-restored database.
  // The restore syncs the proxy when it ends, whatever the outcome.
  const rows = db
    .prepare(
      `SELECT slug, domain, gw_port, server_id FROM projects WHERE domain IS NOT NULL AND status NOT IN ${UNSERVED} AND recovery_hold = 0`,
    )
    .all() as {
    slug: string;
    domain: string;
    gw_port: number;
    server_id: number | null;
  }[];
  // Projects, apps and services on joined servers are served by those servers.
  const remote = new Map<number, typeof sites>();
  const put = (server: number | null, site: (typeof sites)[number]) => {
    if (!server) return sites.push(site);
    if (!remote.has(server)) remote.set(server, []);
    remote.get(server)!.push(site);
  };
  if (config.managePanelSite && config.panelUrl.startsWith('https://'))
    put(config.coreOn || null, { domain: config.panelHost, kind: 'panel', port: config.listenPort });
  for (const r of rows) put(r.server_id, { domain: r.domain, kind: 'project', gwPort: r.gw_port, slug: r.slug });
  const extra = db
    .prepare(
      `SELECT d.domain, p.slug, p.gw_port, p.server_id FROM project_domains d JOIN projects p ON p.id = d.project_id WHERE p.status NOT IN ${UNSERVED} AND p.recovery_hold = 0`,
    )
    .all() as {
    domain: string;
    slug: string;
    gw_port: number;
    server_id: number | null;
  }[];
  for (const r of extra) put(r.server_id, { domain: r.domain, kind: 'project', gwPort: r.gw_port, slug: r.slug });
  // Apps: a container behind its port, or a static site served from its
  // files (deploy = the image tag the files came from).
  const apps = db
    .prepare(
      `SELECT a.slug, a.domain, a.active_port, a.server_id, a.status, a.clean_urls, a.spa, a.catch_all, d.static, d.image
       FROM apps a LEFT JOIN deployments d ON d.id = a.live_deployment_id WHERE a.domain IS NOT NULL`,
    )
    .all() as {
    slug: string;
    domain: string;
    active_port: number | null;
    server_id: number | null;
    status: string;
    clean_urls: number;
    spa: string;
    catch_all: number;
    static: number | null;
    image: string | null;
  }[];
  for (const a of apps) {
    const tag = /:(\d+)$/.exec(a.image ?? '');
    let site: ProxySite | null = null;
    if (a.static === 1 && tag)
      site = {
        domain: a.domain,
        kind: 'static',
        slug: a.slug,
        deploy: Number(tag[1]),
        cleanUrls: a.clean_urls === 1,
        spa: a.spa,
        stopped: a.status === 'stopped',
      };
    else if (a.active_port) site = { domain: a.domain, kind: 'app', port: a.active_port, slug: a.slug };
    if (site && a.catch_all === 1) site.catchAll = true;
    if (site) put(a.server_id, site);
  }
  // Redirect domains (www.example.com -> example.com), on the app's server.
  const redirects = db
    .prepare(
      `SELECT d.domain, a.domain AS target, a.server_id FROM app_domains d JOIN apps a ON a.id = d.app_id WHERE a.domain IS NOT NULL ORDER BY d.domain`,
    )
    .all() as {
    domain: string;
    target: string;
    server_id: number | null;
  }[];
  for (const r of redirects) put(r.server_id, { domain: r.domain, kind: 'redirect', target: r.target });
  // Web services (Umami, Uptime Kuma, Plausible) are proxied like apps.
  const svcs = db
    .prepare(
      `SELECT slug, domain, port, server_id FROM services WHERE domain IS NOT NULL AND status NOT IN ${UNSERVED} AND recovery_hold = 0`,
    )
    .all() as {
    slug: string;
    domain: string;
    port: number;
    server_id: number | null;
  }[];
  for (const s of svcs) put(s.server_id, { domain: s.domain, kind: 'app', port: s.port, slug: s.slug });
  // Redirect domains of projects and services: 301 to their main domain.
  const rr = db
    .prepare(
      `SELECT r.domain, COALESCE(p.domain, s.domain) AS target, COALESCE(p.server_id, s.server_id) AS server_id
       FROM resource_redirects r LEFT JOIN projects p ON p.id = r.project_id LEFT JOIN services s ON s.id = r.service_id
       WHERE COALESCE(p.domain, s.domain) IS NOT NULL AND COALESCE(p.status, s.status) NOT IN ${UNSERVED}
         AND COALESCE(p.recovery_hold, s.recovery_hold) = 0 ORDER BY r.domain`,
    )
    .all() as { domain: string; target: string; server_id: number | null }[];
  for (const r of rr) put(r.server_id, { domain: r.domain, kind: 'redirect', target: r.target });
  // Redirects of whole hosts to any URL.
  for (const r of urlRedirects.hostSites()) put(r.server, r.site);
  // Path-only hosts (their routes are added below).
  for (const h of db.prepare('SELECT domain, server_id FROM route_hosts ORDER BY domain').all() as {
    domain: string;
    server_id: number | null;
  }[])
    put(h.server_id, { domain: h.domain, kind: 'routes', routes: [] });
  // Apps' proxy timeouts and path routes (an app serving a prefix of another app's domain).
  const lists = new Map<number | null, ProxySite[]>([[null, sites], ...remote]);
  (await import('./app-routes.ts')).decorateSites(lists);
  // Path redirects to any URL, on their host's site.
  urlRedirects.decorateSites(lists);
  const nodes = await import('./nodes.ts');
  const elsewhere = new Map<string, { v4: string | null; v6: string | null }>();
  for (const [server, list] of remote) {
    const ips = nodes.serverIps(server);
    for (const x of list) elsewhere.set(x.domain, ips);
  }
  // Cloudflare records first (when a token is saved), so the certificate
  // request that follows can succeed.
  const { syncDns } = await import('./dns.ts');
  const failover = await import('./failover.ts');
  await syncDns(
    [...sites, ...[...remote.values()].flat()].map((x) => x.domain),
    elsewhere,
    // Only the guard of the server that runs them moves these.
    new Set(failover.protectedDomains().keys()),
  ).catch((e) => log.error('projects', `dns sync failed: ${(e as Error).message}`));
  // The server that stands by serves the same addresses, ready for the switch.
  failover.addStandbySites(sites, remote);
  // Of an address that two servers serve, only the one it points at reports.
  const at = failover.protectedDomains();
  const report = (server: number | null, r?: { revisions?: Record<string, string> }) => {
    for (const [domain, rev] of Object.entries(r?.revisions ?? {}))
      if (!at.has(domain) || (at.get(domain) ?? null) === server) out.revisions[domain] = rev;
  };
  await nodes
    .agentOn<{ revisions?: Record<string, string> }>(null, 'PUT', '/proxy/sites', { sites })
    .then((r) => report(null, r))
    .catch((e) => {
      // Lost, with the panel on the other server: the others still get theirs.
      if (!config.coreOn) throw e;
      out.failed.push({ server: null, name: nodes.mainLabel(), message: (e as Error).message });
    });
  // Every joined server gets its list (an empty one too: removed sites go away).
  for (const s of nodes.listServers()) {
    if (!s.online) continue;
    await nodes
      .agentOn<{ revisions?: Record<string, string> }>(
        s.id,
        'PUT',
        '/proxy/sites',
        { sites: remote.get(s.id) ?? [] },
        10 * 60_000,
      )
      .then((r) => report(s.id, r))
      .catch((e) => {
        log.error('projects', `proxy sync on ${s.name}: ${(e as Error).message}`);
        out.failed.push({ server: s.id, name: s.name, message: (e as Error).message });
      });
  }
  return out;
}

/**
 * The addresses of a server's held projects and services (recovery_hold),
 * their extra and redirect domains included: syncProxy leaves them all out.
 */
export function heldDomains(server: number): string[] {
  const rows = db
    .prepare(
      `SELECT domain FROM projects WHERE server_id = ?1 AND recovery_hold = 1 AND domain IS NOT NULL
       UNION SELECT d.domain FROM project_domains d JOIN projects p ON p.id = d.project_id
         WHERE p.server_id = ?1 AND p.recovery_hold = 1
       UNION SELECT domain FROM services WHERE server_id = ?1 AND recovery_hold = 1 AND domain IS NOT NULL
       UNION SELECT r.domain FROM resource_redirects r LEFT JOIN projects p ON p.id = r.project_id
         LEFT JOIN services s ON s.id = r.service_id
         WHERE COALESCE(p.server_id, s.server_id) = ?1 AND COALESCE(p.recovery_hold, s.recovery_hold) = 1
       ORDER BY 1`,
    )
    .all(server) as { domain: string }[];
  return rows.map((r) => r.domain);
}

/**
 * After a sync without them: returns once the proxy of `server` no longer
 * serves `domains`, else throws. Caddy loads a list before the sync returns;
 * nginx applies it later, through its host helper (a reload that may be
 * delayed or fail), so a sync that returned is not a withdrawal. The agent
 * waits up to 5 minutes for the helper.
 */
export async function confirmWithdrawn(server: number, domains: string[]) {
  if (!domains.length) return;
  const nodes = await import('./nodes.ts');
  const r = await nodes.agentOn<{ confirmed?: unknown }>(server, 'POST', '/proxy/withdrawn', { domains }, 6 * 60_000);
  if (r?.confirmed !== true) throw new Error('the proxy did not confirm it');
}

/** Proxy state of every server's sites, merged. */
export type ProxyState = { state: string; message: string; at: string; rev?: string };

export async function proxyStatus(): Promise<Record<string, ProxyState>> {
  if (config.proxyMode === 'none') return {};
  const nodes = await import('./nodes.ts');
  const main = await nodes.agentOn<Record<string, ProxyState>>(null, 'GET', '/proxy/status').catch((e) => {
    if (!config.coreOn) throw e;
    return {} as Record<string, ProxyState>;
  });
  // An address that failover protects is served by two servers: the one it points at counts.
  const { protectedDomains } = await import('./failover.ts');
  const at = protectedDomains();
  for (const k of Object.keys(main)) if (at.get(k)) delete main[k];
  for (const s of nodes.listServers()) {
    if (!s.online) continue;
    const theirs = (await nodes.agentOn(s.id, 'GET', '/proxy/status', undefined, 30_000).catch(() => ({}))) as Record<
      string,
      ProxyState
    >;
    // A domain that just moved between servers: the newest result counts
    // (the old server's entry goes once its proxy dropped the site).
    for (const [k, v] of Object.entries(theirs))
      if (at.has(k) ? at.get(k) === s.id : !(main[k] && Date.parse(main[k].at) > Date.parse(v.at))) main[k] = v;
  }
  return main;
}

export function validateNew(input: { name?: unknown; slug?: unknown; domain?: unknown }) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const slug = typeof input.slug === 'string' ? input.slug.trim().toLowerCase() : '';
  let domain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase().replace(/\.$/, '') : '';
  if (!name || name.length > 60) throw new HttpError(400, 'PROJECT_NAME_LENGTH');
  if (!SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) throw new HttpError(400, 'SLUG_INVALID');
  if (!domain && config.domainSuffix) domain = `${slug}.${config.domainSuffix}`;
  if (domain && !domain.includes('.') && config.domainSuffix) domain = `${domain}.${config.domainSuffix}`;
  if (config.proxyMode !== 'none' && !domain) throw new HttpError(400, 'DOMAIN_REQUIRED');
  if (domain && !DOMAIN_RE.test(domain)) throw new HttpError(400, 'DOMAIN_INVALID');
  if (domain === config.panelHost) throw new HttpError(400, 'DOMAIN_USED_BY_PANEL');
  if (domain && config.domainBlocklist.has(domain)) throw new HttpError(400, 'DOMAIN_HAS_OTHER_DNS_RECORD');
  if (slugTaken(slug)) throw new HttpError(409, 'SLUG_TAKEN');
  if (domain && domainTaken(domain)) throw new HttpError(409, 'PROJECT_DOMAIN_TAKEN');
  return { name, slug, domain: domain || null };
}

const jobs = new Map<string, Promise<void>>();

/**
 * A job of the project runs in this process, or a move of it runs (in any
 * process: the move journal is the fence). Nothing else may start, stop,
 * change or delete it meanwhile.
 */
function busy(slug: string) {
  return jobs.has(slug) || !!runningMove(db, 'project', slug);
}

export function trackJob(slug: string, job: Promise<void>) {
  const safe = job.catch((e) => log.error('projects', `job ${slug}: ${(e as Error).message}`));
  jobs.set(slug, safe);
  safe.finally(() => {
    if (jobs.get(slug) === safe) jobs.delete(slug);
  });
}

// ---- components ----
export const COMPONENTS = ['auth', 'rest', 'storage', 'imgproxy', 'realtime'] as const;
export type Components = Record<(typeof COMPONENTS)[number], boolean>;
export const DEFAULT_COMPONENTS: Components = {
  auth: true,
  rest: true,
  storage: true,
  imgproxy: false,
  realtime: false,
};
const LEGACY_COMPONENTS: Components = { auth: true, rest: true, storage: true, imgproxy: false, realtime: true };

/** What a project runs (as last set through Hangar). */
export function componentsOf(p: Pick<Project, 'components'>): Components {
  if (!p.components) return { ...LEGACY_COMPONENTS };
  try {
    return { ...DEFAULT_COMPONENTS, ...(JSON.parse(p.components) as Partial<Components>) };
  } catch {
    return { ...LEGACY_COMPONENTS };
  }
}

/** A choice from input: known names, booleans only; imgproxy needs storage. */
export function parseComponents(input: unknown, base: Components = DEFAULT_COMPONENTS): Components {
  const out = { ...base };
  // Some AI clients send an object argument as JSON text.
  if (typeof input === 'string' && input.trim().startsWith('{')) {
    try {
      input = JSON.parse(input);
    } catch {
      throw new HttpError(400, 'PROJECT_COMPONENTS_INVALID');
    }
  }
  if (input && typeof input === 'object')
    for (const k of COMPONENTS) {
      const v = (input as Record<string, unknown>)[k];
      if (v !== undefined && typeof v !== 'boolean')
        throw new HttpError(400, 'PROJECT_COMPONENT_NOT_BOOLEAN', { component: k });
      if (typeof v === 'boolean') out[k] = v;
    }
  if (!out.storage) out.imgproxy = false;
  return out;
}

export async function setComponents(user: User, p: Project, input: unknown) {
  // Recreating its containers starts them: not while it moves.
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  const want = parseComponents(input, componentsOf(p));
  // More components, more memory (the owner's quota).
  if (p.status !== 'stopped')
    await quota.enforce(user, p.owner_id, {
      kind: 'project',
      slug: p.slug,
      memMb: await quota.projectEstimateMb(JSON.stringify(want)),
    });
  const r = await agent<Components & { functions: boolean }>('PUT', `/projects/${p.slug}/features`, want, 10 * 60_000);
  const now: Components = Object.fromEntries(COMPONENTS.map((k) => [k, !!r[k]])) as Components;
  db.prepare('UPDATE projects SET components = ? WHERE id = ?').run(JSON.stringify(now), p.id);
  audit(user.id, 'project.components', p.slug, COMPONENTS.filter((k) => now[k]).join(',') || 'database only');
  return { ...r, ...now };
}

export async function createProject(
  user: User,
  input: {
    name?: unknown;
    slug?: unknown;
    domain?: unknown;
    server?: unknown;
    realtime?: unknown;
    components?: unknown;
    cpus?: unknown;
  },
) {
  const v = validateNew(input);
  const server = quota.serverFor(user.id, input.server);
  const components = parseComponents(input.components, { ...DEFAULT_COMPONENTS, realtime: input.realtime === true });
  const { cpus } = await quota.enforce(user, user.id, {
    kind: 'project',
    slug: v.slug,
    isNew: true,
    server,
    memMb: await quota.projectEstimateMb(JSON.stringify(components)),
    cpus: input.cpus === undefined ? undefined : quota.parseCpus(input.cpus),
    domains: [v.domain],
    disk: true,
  });
  const port = await allocatePort([], server);
  const res = db
    .prepare(
      `INSERT INTO projects (slug, name, domain, gw_port, owner_id, status, server_id, components, cpus) VALUES (?, ?, ?, ?, ?, 'creating', ?, ?, ?)`,
    )
    .run(v.slug, v.name, v.domain, port, user.id, server, JSON.stringify(components), cpus ?? null);
  const id = Number(res.lastInsertRowid);
  audit(user.id, 'project.create', v.slug, v.domain ?? '');
  const job = (async () => {
    try {
      // The CPU cap only when set (older agents do not know it).
      await agent('POST', `/projects/${v.slug}`, {
        gwPort: port,
        publicUrl: publicUrl({ domain: v.domain, gw_port: port }),
        components,
        ...(cpus ? { cpus: String(cpus) } : {}),
      });
      setStatus(id, 'running');
      import('./uptime.ts').then((u) => u.autoWatch(`project:${v.slug}`)).catch(() => {});
      // Shared SMTP (Ayarlar → E-posta), when it is set to apply to new projects.
      const { applyToNewProject } = await import('./smtp.ts');
      await applyToNewProject(user, getProject(v.slug)!);
      await syncProxy().catch((e) => log.error('projects', `proxy sync failed: ${e.message}`));
    } catch (e) {
      setStatus(id, 'error', (e as Error).message);
    }
  })();
  jobs.set(v.slug, job);
  job.finally(() => jobs.delete(v.slug));
  return getProject(v.slug)!;
}

// A copy of a project on this server (data, files, functions, settings;
// new keys).
export async function cloneProject(
  user: User,
  src: Project,
  input: { name?: unknown; slug?: unknown; domain?: unknown },
) {
  if (busy(src.slug)) throw new HttpError(409, 'PROJECT_CLONE_SOURCE_BUSY');
  if (!['running', 'stopped'].includes(src.status)) throw new HttpError(409, 'PROJECT_CLONE_SOURCE_STATE');
  const v = validateNew(input);
  // The copy is made next to the original, on the same server.
  const { cpus } = await quota.enforce(user, user.id, {
    kind: 'project',
    slug: v.slug,
    isNew: true,
    server: src.server_id ?? null,
    memMb: await quota.projectEstimateMb(src.components),
    domains: [v.domain],
    disk: true,
  });
  const port = await allocatePort([], src.server_id ?? null);
  const id = Number(
    db
      .prepare(
        `INSERT INTO projects (slug, name, domain, gw_port, owner_id, status, status_message, server_id, components, cpus) VALUES (?, ?, ?, ?, ?, 'creating', ?, ?, ?, ?)`,
      )
      .run(
        v.slug,
        v.name,
        v.domain,
        port,
        user.id,
        `Copying ${src.name}…`,
        src.server_id ?? null,
        src.components,
        cpus ?? null,
      ).lastInsertRowid,
  );
  audit(user.id, 'project.clone', v.slug, src.slug);
  trackJob(
    v.slug,
    (async () => {
      try {
        const r = await agent<{ report: string[] }>(
          'POST',
          `/projects/${src.slug}/clone`,
          {
            target: v.slug,
            gwPort: port,
            publicUrl: publicUrl({ domain: v.domain, gw_port: port }),
            ...(cpus ? { cpus: String(cpus) } : {}),
          },
          6 * 3600_000,
        );
        setStatus(id, 'running', `Copied from ${src.name}: ${r.report.join('; ')}`);
        import('./uptime.ts').then((u) => u.autoWatch(`project:${v.slug}`)).catch(() => {});
        await syncProxy().catch((e) => log.error('projects', `proxy sync failed: ${e.message}`));
      } catch (e) {
        setStatus(id, 'error', `Copy failed: ${(e as Error).message}`);
      }
    })(),
  );
  return getProject(v.slug)!;
}

// Memory per service and a CPU cap (admins). A member's project keeps its
// CPU cap within the owner's quota.
export async function setLimits(user: User, p: Project, input: { memory?: unknown; cpus?: unknown }) {
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  const cpus = input.cpus === undefined ? undefined : quota.parseCpus(input.cpus);
  if (cpus !== undefined) await quota.enforce(user, p.owner_id, { kind: 'project', slug: p.slug, cpus });
  const r = await agent(
    'PUT',
    `/projects/${p.slug}/limits`,
    { memory: input.memory, ...(cpus !== undefined ? { cpus: cpus === null ? '' : String(cpus) } : {}) },
    15 * 60_000,
  );
  if (cpus !== undefined) db.prepare('UPDATE projects SET cpus = ? WHERE id = ?').run(cpus, p.id);
  audit(user.id, 'project.limits', p.slug, JSON.stringify({ memory: input.memory, cpus: input.cpus }).slice(0, 300));
  return r;
}

export async function projectAction(user: User, p: Project, act: string) {
  if (!['start', 'stop', 'restart'].includes(act)) throw new HttpError(400, 'UNKNOWN_ACTION');
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  // Only the guards stop its database and start it again.
  (await import('./failover.ts')).projectNotProtected(p);
  // Starting a stopped project takes memory again (the owner's quota).
  if (act === 'start' && p.status === 'stopped')
    await quota.enforce(user, p.owner_id, {
      kind: 'project',
      slug: p.slug,
      memMb: await quota.projectEstimateMb(p.components),
      cpus: p.cpus ?? undefined,
    });
  audit(user.id, `project.${act}`, p.slug);
  setStatus(p.id, act === 'stop' ? 'stopping' : 'starting');
  const job = (async () => {
    try {
      await agent('POST', `/projects/${p.slug}/actions/${act}`);
      setStatus(p.id, act === 'stop' ? 'stopped' : 'running');
      // Started by hand: a recovery that was held is accepted as it is.
      if (act !== 'stop' && p.recovery_hold) {
        db.prepare('UPDATE projects SET recovery_hold = 0 WHERE id = ?').run(p.id);
        await syncProxy().catch((e) => log.error('projects', `proxy sync failed: ${e.message}`));
      }
    } catch (e) {
      setStatus(p.id, 'error', (e as Error).message);
    }
  })();
  jobs.set(p.slug, job);
  job.finally(() => jobs.delete(p.slug));
}

export async function deleteProject(user: User, p: Project, confirm: unknown, options: { skipBackup?: boolean } = {}) {
  if (confirm !== p.slug) throw new HttpError(400, 'CONFIRM_SLUG_MISMATCH');
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  (await import('./failover.ts')).projectNotProtected(p);
  audit(user.id, 'project.delete', p.slug, options.skipBackup ? 'without a last backup' : '');
  setStatus(p.id, 'deleting');
  const job = (async () => {
    try {
      const { projects } = await (
        await import('./nodes.ts')
      ).agentOn<{ projects: string[] }>(p.server_id ?? null, 'GET', '/projects');
      // Last backup first (if backups are set up); no backup, no delete.
      if (projects.includes(p.slug) && !options.skipBackup) {
        const { backupProject, backupsConfigured } = await import('./backups.ts');
        if (await backupsConfigured()) {
          const b = await backupProject(p.slug, 'before-delete', user.id);
          if (b.status !== 'ok')
            throw new Error(`The last backup failed, so the project was not deleted: ${b.message}`);
        }
      }
      // Without a last backup (asked for), WAL still waiting for
      // point-in-time recovery is not waited for either.
      if (projects.includes(p.slug))
        await agent('DELETE', `/projects/${p.slug}`, { confirm: p.slug, discardWal: !!options.skipBackup });
      db.prepare('DELETE FROM projects WHERE id = ?').run(p.id);
      // Its uptime monitors go with it (they would only report it down).
      db.prepare('DELETE FROM monitors WHERE target = ?').run(`project:${p.slug}`);
      await syncProxy().catch((e) => log.error('projects', `proxy sync failed: ${e.message}`));
    } catch (e) {
      setStatus(p.id, 'error', (e as Error).message);
    }
  })();
  jobs.set(p.slug, job);
  job.finally(() => jobs.delete(p.slug));
}

export function jobRunning(slug: string) {
  return busy(slug);
}

export async function waitForJob(slug: string) {
  await jobs.get(slug);
}

export function isBusy(slug: string) {
  return busy(slug);
}

const PUBLIC_KEYS = ['SUPABASE_PUBLISHABLE_KEY', 'ANON_KEY'];
const SECRET_KEYS = ['SUPABASE_SECRET_KEY', 'SERVICE_ROLE_KEY'];

export async function projectKeys(p: Project, includeSecret: boolean) {
  const keys = includeSecret ? [...PUBLIC_KEYS, ...SECRET_KEYS] : PUBLIC_KEYS;
  return agent<Record<string, string>>('POST', `/projects/${p.slug}/values`, { keys });
}

export const SETTINGS_KEYS = [
  'SITE_URL',
  'ADDITIONAL_REDIRECT_URLS',
  'DISABLE_SIGNUP',
  'JWT_EXPIRY',
  'ENABLE_EMAIL_SIGNUP',
  'ENABLE_EMAIL_AUTOCONFIRM',
  'ENABLE_ANONYMOUS_USERS',
  'ENABLE_MANUAL_LINKING',
  'MAILER_OTP_EXP',
  'MAILER_OTP_LENGTH',
  'AUDIT_LOG_DISABLE_POSTGRES',
  'HANGAR_AUTH_LOG_DAYS',
  'RATE_LIMIT_EMAIL_SENT',
  'RATE_LIMIT_OTP',
  'RATE_LIMIT_VERIFY',
  'RATE_LIMIT_TOKEN_REFRESH',
  'RATE_LIMIT_ANONYMOUS_USERS',
  'SMTP_ADMIN_EMAIL',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_SENDER_NAME',
  'EXTERNAL_SKIP_NONCE_CHECK',
  ...['GOOGLE', 'GITHUB', 'APPLE', 'AZURE', 'DISCORD', 'GITLAB'].flatMap((p) => [
    `${p}_ENABLED`,
    `${p}_CLIENT_ID`,
    `${p}_SECRET`,
  ]),
];
// Never sent back to the browser; the form shows "set / not set".
export const WRITE_ONLY = new Set([
  'SMTP_PASS',
  ...['GOOGLE', 'GITHUB', 'APPLE', 'AZURE', 'DISCORD', 'GITLAB'].map((p) => `${p}_SECRET`),
]);

const SMTP_ACCOUNT = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER'];
/** Whether `next` moves the SMTP host, port or user away from `cur` (host case-insensitive). */
export function smtpAccountChanged(cur: Record<string, string>, next: Record<string, string>) {
  return SMTP_ACCOUNT.some(
    (k) =>
      k in next &&
      (k === 'SMTP_HOST' ? next[k].toLowerCase() !== (cur[k] ?? '').toLowerCase() : next[k] !== (cur[k] ?? '')),
  );
}

// A joined server that still runs Hangar 0.1 refuses to read keys it does not
// know, and with them all the others.
const SINCE_0_2 = [
  'ENABLE_MANUAL_LINKING',
  'MAILER_OTP_EXP',
  'MAILER_OTP_LENGTH',
  'AUDIT_LOG_DISABLE_POSTGRES',
  'HANGAR_AUTH_LOG_DAYS',
  'RATE_LIMIT_EMAIL_SENT',
  'RATE_LIMIT_OTP',
  'RATE_LIMIT_VERIFY',
  'RATE_LIMIT_TOKEN_REFRESH',
  'RATE_LIMIT_ANONYMOUS_USERS',
];
export async function settingValues(slug: string, keys: string[]): Promise<Record<string, string>> {
  const read = (k: string[]) => agent<Record<string, string>>('POST', `/projects/${slug}/values`, { keys: k });
  try {
    return await read(keys);
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 403)) throw e;
    return read(keys.filter((k) => !SINCE_0_2.includes(k)));
  }
}

export async function readSettings(p: Project) {
  const values = await settingValues(p.slug, SETTINGS_KEYS);
  const out: Record<string, string | boolean> = {};
  for (const k of SETTINGS_KEYS) {
    const v = values[k] ?? '';
    out[k] = WRITE_ONLY.has(k) ? v !== '' && !/^fake_|^$/.test(v) : v;
  }
  return out;
}

export const splitList = (v: string) =>
  v
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

export async function writeSettings(user: User, p: Project, input: Record<string, unknown>) {
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!SETTINGS_KEYS.includes(k)) throw new HttpError(400, 'PROJECT_SETTING_NOT_EDITABLE', { key: k });
    if (typeof v === 'boolean') values[k] = String(v);
    else if (typeof v === 'string') values[k] = v.trim();
    else if (typeof v === 'number') values[k] = String(v);
    else throw new HttpError(400, 'PROJECT_SETTING_VALUE_INVALID', { key: k });
  }
  // Several client IDs (web, iOS, Android) are separated by commas; Auth takes
  // a space after one as part of the next.
  for (const k of Object.keys(values)) if (k.endsWith('_CLIENT_ID')) values[k] = splitList(values[k]).join(',');
  // Empty write-only fields mean "keep the current value".
  for (const k of WRITE_ONLY) if (k in values && values[k] === '') delete values[k];
  // …except the SMTP password when the server or account it was given for
  // changes: it goes only to that server (the shared SMTP password must not
  // follow a host the project's owner points elsewhere).
  if (SMTP_ACCOUNT.some((k) => k in values) && !('SMTP_PASS' in values)) {
    const cur = await agent<Record<string, string>>('POST', `/projects/${p.slug}/values`, { keys: SMTP_ACCOUNT });
    if (smtpAccountChanged(cur, values)) values.SMTP_PASS = '';
  }
  if (!Object.keys(values).length) return readSettings(p);
  audit(user.id, 'project.settings', p.slug, Object.keys(values).join(','));
  await asJob(p, () => agent('PATCH', `/projects/${p.slug}/settings`, { values }));
  return readSettings(p);
}

/** Runs a change of the project's containers as its job, so nothing else starts meanwhile. */
async function asJob<T>(p: Project, run: () => Promise<T>): Promise<T> {
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  const work = run();
  const job = work.then(
    () => {},
    () => {},
  );
  jobs.set(p.slug, job);
  try {
    return await work;
  } finally {
    jobs.delete(p.slug);
  }
}

// ---------------- Auth e-mail templates ----------------
// The agent holds the texts, the defaults and the checks (mail-templates.ts there).

export type MailTemplate = {
  type: string;
  /** A notice about a change to the account; only sent while `enabled`. */
  security: boolean;
  enabled?: boolean;
  customized: boolean;
  subject: string;
  body: string;
  default_subject: string;
  default_body: string;
  variables: string[];
};

export const readMailTemplates = (p: Project) =>
  agent<{ templates: MailTemplate[] }>('GET', `/projects/${p.slug}/mail-templates`);

/** Changes the given templates; an empty or null subject or body is the default again. */
export async function writeMailTemplates(user: User, p: Project, templates: unknown) {
  if (!templates || typeof templates !== 'object' || Array.isArray(templates) || !Object.keys(templates).length)
    throw new HttpError(400, 'MAIL_TEMPLATES_REQUIRED');
  // Saving starts the containers it changes: not for a stopped project.
  if (p.status !== 'running') throw new HttpError(409, 'PROJECT_NOT_RUNNING');
  audit(user.id, 'project.mail_templates', p.slug, Object.keys(templates).join(',').slice(0, 300));
  return asJob(p, () =>
    agent<{ templates: MailTemplate[] }>('PUT', `/projects/${p.slug}/mail-templates`, { templates }, 600_000),
  );
}

// Running state of every project, for the list page.
export async function liveStatus(): Promise<
  Record<string, { memBytes: number; cpu: number; services: Record<string, { memBytes: number }> }>
> {
  // Apps and services on joined servers report from there (keys are unique).
  const all = await (
    await import('./nodes.ts')
  ).onEveryServer<Record<string, { memBytes: number; cpu: number; services: Record<string, { memBytes: number }> }>>(
    'GET',
    '/stats',
  );
  return Object.assign({}, ...all.map((x) => x.r));
}

// ---------------- domains ----------------

// Projects, apps and services share one namespace of short names. "ready" is
// kept free: the panel opens ready-made apps under /apps/ready/<slug>.
export function slugTaken(slug: string) {
  return (
    slug === 'ready' ||
    !!(
      db.prepare('SELECT 1 FROM projects WHERE slug = ?').get(slug) ??
      db.prepare('SELECT 1 FROM apps WHERE slug = ?').get(slug) ??
      db.prepare('SELECT 1 FROM services WHERE slug = ?').get(slug)
    )
  );
}

export function domainTaken(domain: string) {
  return !!(
    db.prepare('SELECT 1 FROM projects WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM project_domains WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM apps WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM app_domains WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM services WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM route_hosts WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM resource_redirects WHERE domain = ?').get(domain) ??
    db.prepare(`SELECT 1 FROM redirects WHERE host = ? AND path_prefix = ''`).get(domain)
  );
}

export function checkDomain(raw: unknown): string {
  const domain = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\.$/, '') : '';
  if (!DOMAIN_RE.test(domain)) throw new HttpError(400, 'DOMAIN_INVALID');
  if (domain === config.panelHost) throw new HttpError(400, 'DOMAIN_USED_BY_PANEL');
  if (config.domainBlocklist.has(domain)) throw new HttpError(400, 'DOMAIN_HAS_OTHER_DNS_RECORD');
  if (domainTaken(domain)) throw new HttpError(409, 'DOMAIN_TAKEN');
  return domain;
}

export function extraDomains(p: Project): string[] {
  return (
    db.prepare('SELECT domain FROM project_domains WHERE project_id = ? ORDER BY domain').all(p.id) as {
      domain: string;
    }[]
  ).map((r) => r.domain);
}

async function applyDomains(p: Project) {
  const fresh = getProject(p.slug)!;
  await agent('PUT', `/projects/${p.slug}/domains`, { publicUrl: publicUrl(fresh), extraHosts: extraDomains(fresh) });
  await syncProxy();
}

function guard(p: Project) {
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  if (p.status !== 'running' && p.status !== 'stopped') throw new HttpError(409, 'PROJECT_NOT_READY');
}

export async function addDomain(user: User, p: Project, raw: unknown) {
  guard(p);
  const domain = checkDomain(raw);
  await quota.enforce(user, p.owner_id, { kind: 'project', slug: p.slug, domains: [domain] });
  db.prepare('INSERT INTO project_domains (domain, project_id) VALUES (?, ?)').run(domain, p.id);
  audit(user.id, 'domain.add', p.slug, domain);
  try {
    await applyDomains(p);
  } catch (e) {
    db.prepare('DELETE FROM project_domains WHERE domain = ?').run(domain);
    throw e;
  }
}

export async function removeDomain(user: User, p: Project, domain: string) {
  guard(p);
  const r = db.prepare('DELETE FROM project_domains WHERE domain = ? AND project_id = ?').run(domain, p.id);
  if (!r.changes) throw new HttpError(404, 'PROJECT_DOMAIN_NOT_FOUND');
  audit(user.id, 'domain.remove', p.slug, domain);
  await applyDomains(p);
}

// New main address. The old one stays as an additional address unless
// keepOld is false, so apps using it keep working.
export async function setPrimaryDomain(user: User, p: Project, raw: unknown, keepOld: boolean) {
  guard(p);
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\.$/, '') : '';
  const fromExtra = db
    .prepare('SELECT 1 FROM project_domains WHERE domain = ? AND project_id = ?')
    .get(normalized, p.id);
  const domain = fromExtra ? normalized : checkDomain(raw);
  if (!fromExtra) await quota.enforce(user, p.owner_id, { kind: 'project', slug: p.slug, domains: [domain] });
  const old = p.domain;
  db.exec('BEGIN');
  try {
    if (fromExtra) db.prepare('DELETE FROM project_domains WHERE domain = ?').run(domain);
    db.prepare('UPDATE projects SET domain = ? WHERE id = ?').run(domain, p.id);
    if (old && keepOld) db.prepare('INSERT INTO project_domains (domain, project_id) VALUES (?, ?)').run(old, p.id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  audit(user.id, 'domain.primary', p.slug, `${old ?? ''} -> ${domain}`);
  setStatus(
    p.id,
    p.status,
    `${PRIMARY_DOMAIN_TEXT}${domain}. Update the callback URL at your OAuth providers: https://${domain}/auth/v1/callback`,
  );
  await applyDomains(p);
}
