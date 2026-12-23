// Which address goes where: the list every server's proxy gets.

import { config } from '../lib/config.ts';
import { db } from '../lib/db.ts';
import { log } from '../../../agent/src/lib/log.ts';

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
  timeout?: number; // app: proxy timeout of its own domain (apps/path-routes.ts)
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
  await import('../monitoring/uptime.ts')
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
  (await import('../apps/path-routes.ts')).decorateSites(lists);
  // Path redirects to any URL, on their host's site.
  urlRedirects.decorateSites(lists);
  const nodes = await import('../servers/nodes.ts');
  const elsewhere = new Map<string, { v4: string | null; v6: string | null }>();
  for (const [server, list] of remote) {
    const ips = nodes.serverIps(server);
    for (const x of list) elsewhere.set(x.domain, ips);
  }
  // Cloudflare records first (when a token is saved), so the certificate
  // request that follows can succeed.
  const { syncDns } = await import('./dns.ts');
  const failover = await import('../servers/failover.ts');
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
  const nodes = await import('../servers/nodes.ts');
  const r = await nodes.agentOn<{ confirmed?: unknown }>(server, 'POST', '/proxy/withdrawn', { domains }, 6 * 60_000);
  if (r?.confirmed !== true) throw new Error('the proxy did not confirm it');
}

/** Proxy state of every server's sites, merged. */
export type ProxyState = { state: string; message: string; at: string; rev?: string };

export async function proxyStatus(): Promise<Record<string, ProxyState>> {
  if (config.proxyMode === 'none') return {};
  const nodes = await import('../servers/nodes.ts');
  const main = await nodes.agentOn<Record<string, ProxyState>>(null, 'GET', '/proxy/status').catch((e) => {
    if (!config.coreOn) throw e;
    return {} as Record<string, ProxyState>;
  });
  // An address that failover protects is served by two servers: the one it points at counts.
  const { protectedDomains } = await import('../servers/failover.ts');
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
