// Path routes: an app also serves a path prefix of another app's domain on
// the same server, e.g. a static website owns example.com and an API app
// serves example.com/api/ (prefix stripped) and example.com/socket.io/.
//
// A route names the domain and remembers which app owned it when it was
// added (owner_app_id): it is rendered only while that app still has the
// domain as its main one, is live and is on the same server as the route's
// app. Otherwise it stays in the list, is not rendered, and the route app's
// page says why. The proxies put the routes first in the owner's site
// (agent: proxy-routes.ts); a route app that is not running answers 503.
//
// A path-only host (table route_hosts, made from the addresses page, the
// hangar_domains tool or an app created with an address like
// example.com/api): no app owns the root, the proxy answers 404 there and
// serves only the routes. It is on one server; it goes away with its last
// route, and an app on its server that takes it as its main domain adopts
// it (the routes then belong to that app's site).

import { audit, db, type User } from './db.ts';
import { HttpError, checkDomain, domainTaken, type ProxySite } from './projects.ts';
import { canAccessApp, getApp, liveSite, type App } from './apps.ts';
import * as quota from './quotas.ts';

export const MAX_ROUTES = 20;
export const MIN_TIMEOUT = 10;
export const MAX_TIMEOUT = 86400;
const PREFIX_RE = /^\/(?:[A-Za-z0-9._~-]+\/)+$/;

export type RouteHost = { domain: string; server_id: number | null; owner_id: number | null; created_at: string };
export type RouteRow = {
  id: number;
  app_id: number;
  owner_app_id: number | null;
  domain: string;
  path_prefix: string;
  strip_prefix: number;
  timeout_s: number;
  created_at: string;
};
export type RouteState = 'ok' | 'owner_missing' | 'owner_changed' | 'other_server' | 'owner_not_live' | 'app_not_live';

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export function parseTimeout(raw: unknown, def: number | null): number | null {
  if (raw === undefined || raw === '' || raw === null) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_TIMEOUT || n > MAX_TIMEOUT)
    throw new HttpError(400, `Zaman aşımı ${MIN_TIMEOUT} ile ${MAX_TIMEOUT} saniye arasında bir tam sayı olmalı.`);
  return n;
}

export function checkPrefix(raw: unknown): string {
  let p = str(raw);
  if (p && !p.endsWith('/')) p += '/';
  if (p && !p.startsWith('/')) p = `/${p}`;
  if (p === '/') throw new HttpError(400, 'Yol "/" olamaz: sitenin tamamı için alan adını o uygulamaya ver.');
  if (!p || p.length > 100 || !PREFIX_RE.test(p) || p.split('/').some((s) => s === '.' || s === '..'))
    throw new HttpError(
      400,
      `Geçersiz yol "${str(raw)}". Örnek: /api/ — yalnızca harf, rakam ve . _ ~ - kullanılabilir.`,
    );
  return p;
}

export function routesOf(a: Pick<App, 'id'>): RouteRow[] {
  return db.prepare('SELECT * FROM app_routes WHERE app_id = ? ORDER BY domain, path_prefix').all(a.id) as RouteRow[];
}

const servedFromPort = (a: App) => a.status !== 'stopped' && !!a.active_port && !liveSite(a).static;
const ownerLive = (o: App) => !!o.live_deployment_id && (liveSite(o).static || !!o.active_port);

/** Why a route is (not) in the proxy config. */
export function routeState(r: RouteRow, app: App): { state: RouteState; message: string; owner: string | null } {
  const owner = db.prepare('SELECT * FROM apps WHERE domain = ?').get(r.domain) as App | undefined;
  const host = owner ? undefined : routeHost(r.domain);
  if (host) {
    if ((host.server_id ?? null) !== (app.server_id ?? null))
      return {
        state: 'other_server',
        owner: null,
        message: `${r.domain} başka bir sunucuda sunuluyor; yol yalnızca aynı sunucuda çalışır, devre dışı.`,
      };
    if (!servedFromPort(app))
      return { state: 'app_not_live', owner: null, message: 'Bu uygulama çalışmıyor; bu yol 503 döner.' };
    return { state: 'ok', owner: null, message: '' };
  }
  if (!owner || owner.id === app.id) {
    const was = r.owner_app_id
      ? (db.prepare('SELECT slug FROM apps WHERE id = ?').get(r.owner_app_id) as { slug: string } | undefined)
      : undefined;
    return {
      state: 'owner_missing',
      owner: was?.slug ?? null,
      message: `${r.domain} artık hiçbir uygulamanın ana alan adı değil${was ? ` ("${was.slug}" adresini değiştirdi)` : ' (sahibi silindi)'}; bu yol devre dışı.`,
    };
  }
  if (owner.id !== r.owner_app_id)
    return {
      state: 'owner_changed',
      owner: owner.slug,
      message: `${r.domain} artık başka bir uygulamanın ("${owner.slug}"); bu yol devre dışı. Yeniden eklemek için kaydet.`,
    };
  if ((owner.server_id ?? null) !== (app.server_id ?? null))
    return {
      state: 'other_server',
      owner: owner.slug,
      message: `${r.domain} adresinin sahibi "${owner.slug}" başka bir sunucuda; yol yalnızca aynı sunucuda çalışır, devre dışı.`,
    };
  if (!ownerLive(owner))
    return {
      state: 'owner_not_live',
      owner: owner.slug,
      message: `${r.domain} adresinin sahibi "${owner.slug}" yayında değil; yol devre dışı.`,
    };
  if (!servedFromPort(app))
    return { state: 'app_not_live', owner: owner.slug, message: 'Bu uygulama çalışmıyor; bu yol 503 döner.' };
  return { state: 'ok', owner: owner.slug, message: '' };
}

export function routeHost(domain: string): RouteHost | undefined {
  return db.prepare('SELECT * FROM route_hosts WHERE domain = ?').get(domain) as RouteHost | undefined;
}

/** May this user put routes on (or adopt) the path-only host? */
export const canUseRouteHost = (user: User, h: RouteHost) => user.role === 'admin' || h.owner_id === user.id;

export function routesView(a: App) {
  return routesOf(a).map((r) => ({
    domain: r.domain,
    pathPrefix: r.path_prefix,
    stripPrefix: r.strip_prefix === 1,
    timeoutS: r.timeout_s,
    ...routeState(r, a),
  }));
}

/** Routes other apps add to this app's domain (read-only on its page). */
export function incomingRoutes(a: App) {
  if (!a.domain) return [];
  const rows = db
    .prepare(
      'SELECT r.*, x.slug AS app_slug, x.name AS app_name FROM app_routes r JOIN apps x ON x.id = r.app_id WHERE r.domain = ? ORDER BY r.path_prefix',
    )
    .all(a.domain) as (RouteRow & { app_slug: string; app_name: string })[];
  return rows.map((r) => ({
    app: r.app_slug,
    appName: r.app_name,
    pathPrefix: r.path_prefix,
    stripPrefix: r.strip_prefix === 1,
    timeoutS: r.timeout_s,
    state: routeState(r, getApp(r.app_slug)!).state,
  }));
}

function parseList(raw: unknown): unknown[] {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'Yollar bir liste olmalı.');
    }
  }
  if (!Array.isArray(raw)) throw new HttpError(400, 'Yollar bir liste olmalı.');
  return raw;
}

export type RouteItem = {
  domain: string;
  prefix: string;
  strip: boolean;
  timeout: number;
  owner: number | null;
  newHost: boolean;
};
type AppLike = Pick<App, 'id' | 'slug' | 'domain' | 'server_id' | 'owner_id'>;

/**
 * Checks one route of app `a` (a new app: id 0). The domain must be the main
 * domain of another live app on the same server, or a path-only host there;
 * with allowNewHost a domain nothing uses yet becomes a path-only host
 * (newHost: the caller checks the owner's quota for it). `except`: the id of
 * a route that is being replaced (moving a route to another app).
 */
export function checkRoute(
  user: User,
  a: AppLike,
  raw: unknown,
  opts: { allowNewHost?: boolean; except?: number } = {},
): RouteItem {
  const x = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const domain = str(x.domain).toLowerCase().replace(/\.$/, '');
  const prefix = checkPrefix(x.pathPrefix ?? x.path_prefix ?? x.path);
  const strip = (x.stripPrefix ?? x.strip_prefix ?? x.strip) === true;
  const timeout = parseTimeout(x.timeoutS ?? x.timeout_s ?? x.timeout, 60)!;
  if (!domain) throw new HttpError(400, 'Her yol için bir alan adı gerekli.');
  if (domain === a.domain)
    throw new HttpError(400, `${domain} bu uygulamanın kendi alan adı; yol başka bir uygulamanın alan adına eklenir.`);
  let owner: number | null = null;
  let newHost = false;
  const o = db.prepare('SELECT * FROM apps WHERE domain = ?').get(domain) as App | undefined;
  const host = o ? undefined : routeHost(domain);
  if (o && canAccessApp(user, o)) {
    if ((o.server_id ?? null) !== (a.server_id ?? null))
      throw new HttpError(
        400,
        `${domain} adresinin sahibi "${o.slug}" başka bir sunucuda. Yol yalnızca aynı sunucudaki bir uygulamanın alan adına eklenebilir.`,
      );
    if (!ownerLive(o))
      throw new HttpError(400, `${domain} adresinin sahibi "${o.slug}" henüz yayında değil. Önce onu deploy et.`);
    owner = o.id;
  } else if (host && canUseRouteHost(user, host)) {
    if ((host.server_id ?? null) !== (a.server_id ?? null))
      throw new HttpError(
        400,
        `${domain} başka bir sunucuda sunuluyor. Yol yalnızca aynı sunucudaki bir adrese eklenebilir.`,
      );
  } else if (!o && !host && !domainTaken(domain)) {
    if (!opts.allowNewHost)
      throw new HttpError(
        400,
        `${domain} henüz kullanılmıyor. Yalnızca yollardan oluşan bir adres için Alan adları sayfasından (ya da hangar_domains ile) ekle.`,
      );
    checkDomain(domain);
    newHost = true;
  } else {
    // Someone else's app or host, a redirect, a project, a service: as if it were not there.
    throw new HttpError(
      400,
      `${domain} bir uygulamanın ana alan adı değil. Yol yalnızca bir uygulamanın ana alan adına ya da yalnızca yollardan oluşan bir adrese eklenebilir.`,
    );
  }
  const taken = db
    .prepare(
      'SELECT r.id, x.slug FROM app_routes r JOIN apps x ON x.id = r.app_id WHERE r.domain = ? AND r.path_prefix = ? AND r.app_id != ?',
    )
    .get(domain, prefix, a.id) as { id: number; slug: string } | undefined;
  if (taken && taken.id !== opts.except)
    throw new HttpError(409, `${domain}${prefix} yolunu zaten "${taken.slug}" uygulaması karşılıyor.`);
  if (db.prepare('SELECT 1 FROM redirects WHERE host = ? AND path_prefix = ?').get(domain, prefix))
    throw new HttpError(409, `${domain}${prefix} bir yönlendirme; önce onu kaldır.`);
  return { domain, prefix, strip, timeout, owner, newHost };
}

function insertRoute(a: AppLike, r: RouteItem) {
  if (r.newHost)
    db.prepare('INSERT OR IGNORE INTO route_hosts (domain, server_id, owner_id) VALUES (?, ?, ?)').run(
      r.domain,
      a.server_id ?? null,
      a.owner_id ?? null,
    );
  db.prepare(
    'INSERT INTO app_routes (app_id, owner_app_id, domain, path_prefix, strip_prefix, timeout_s) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(a.id, r.owner, r.domain, r.prefix, r.strip ? 1 : 0, r.timeout);
}

/** Adds the route rows (and a path-only host for a new domain) in one go; no proxy sync. */
export function insertRoutes(a: AppLike, items: RouteItem[], replace = false, removeId?: number) {
  db.exec('BEGIN');
  try {
    if (replace) db.prepare('DELETE FROM app_routes WHERE app_id = ?').run(a.id);
    if (removeId) db.prepare('DELETE FROM app_routes WHERE id = ?').run(removeId);
    for (const r of items) insertRoute(a, r);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

async function sync() {
  const { syncProxy } = await import('./projects.ts');
  await syncProxy().catch((e) => console.error(`proxy sync failed: ${(e as Error).message}`));
}

const staticRefused = () =>
  new HttpError(
    400,
    'Statik site başka bir adreste yol olarak sunulamaz; yolu çalışan bir uygulama (container) karşılamalı.',
  );

/** Replace the app's routes. Each must point at the main domain of another live app on the same server (or a path-only host there). */
export async function setRoutes(user: User, a: App, raw: unknown) {
  const list = parseList(raw);
  if (list.length > MAX_ROUTES) throw new HttpError(400, `Bir uygulama en fazla ${MAX_ROUTES} yol ekleyebilir.`);
  const out: RouteItem[] = [];
  for (const item of list) {
    const r = checkRoute(user, a, item);
    if (out.some((o) => o.domain === r.domain && o.prefix === r.prefix))
      throw new HttpError(400, `${r.domain}${r.prefix} listede iki kez var.`);
    out.push(r);
  }
  if (out.length && liveSite(a).static) throw staticRefused();
  insertRoutes(a, out, true);
  audit(user.id, 'app.routes', a.slug, out.map((r) => `${r.domain}${r.prefix}`).join(', ') || '-');
  await sync();
  return routesView(getApp(a.slug)!);
}

/** One more route (addresses page, hangar_domains): a domain nothing uses yet becomes a path-only host. */
export async function addRoute(
  user: User,
  a: App,
  item: { domain: string; pathPrefix: string; stripPrefix?: boolean; timeoutS?: unknown },
) {
  if (routesOf(a).length >= MAX_ROUTES)
    throw new HttpError(400, `Bir uygulama en fazla ${MAX_ROUTES} yol ekleyebilir.`);
  const r = checkRoute(user, a, item, { allowNewHost: true });
  if (liveSite(a).static) throw staticRefused();
  if (r.newHost) await quota.enforce(user, a.owner_id, { kind: 'app', slug: a.slug, domains: [r.domain] });
  insertRoutes(a, [r]);
  audit(user.id, 'app.route.add', a.slug, `${r.domain}${r.prefix}${r.newHost ? ' (path-only host)' : ''}`);
  await sync();
  return r;
}

export function findRoute(domain: string, prefix: string) {
  return db.prepare('SELECT * FROM app_routes WHERE domain = ? AND path_prefix = ?').get(domain, prefix) as
    RouteRow | undefined;
}

export async function removeRoute(user: User, r: RouteRow) {
  const a = db.prepare('SELECT slug FROM apps WHERE id = ?').get(r.app_id) as { slug: string };
  db.prepare('DELETE FROM app_routes WHERE id = ?').run(r.id);
  audit(user.id, 'app.route.remove', a.slug, `${r.domain}${r.path_prefix}`);
  await sync();
}

/** Change a route: prefix stripping, timeout, or the app that serves it. */
export async function updateRoute(
  user: User,
  r: RouteRow,
  to: App,
  input: { stripPrefix?: unknown; timeoutS?: unknown },
) {
  const strip =
    input.stripPrefix === undefined || input.stripPrefix === null ? r.strip_prefix === 1 : input.stripPrefix === true;
  const timeout = input.timeoutS === undefined ? r.timeout_s : parseTimeout(input.timeoutS, 60)!;
  if (to.id !== r.app_id) {
    if (routesOf(to).length >= MAX_ROUTES)
      throw new HttpError(400, `Bir uygulama en fazla ${MAX_ROUTES} yol ekleyebilir.`);
    const item = checkRoute(
      user,
      to,
      { domain: r.domain, pathPrefix: r.path_prefix, stripPrefix: strip, timeoutS: timeout },
      { except: r.id },
    );
    if (liveSite(to).static) throw staticRefused();
    insertRoutes(to, [item], false, r.id);
  } else
    db.prepare('UPDATE app_routes SET strip_prefix = ?, timeout_s = ? WHERE id = ?').run(strip ? 1 : 0, timeout, r.id);
  audit(user.id, 'app.route.update', to.slug, `${r.domain}${r.path_prefix} strip=${strip} timeout=${timeout}`);
  await sync();
}

// ---------------- path-only hosts ----------------

/**
 * Can this app take the path-only host as its main domain? Only on the
 * host's server, by someone who may use the host, and not while the app
 * itself serves paths of it (they would point at itself).
 */
export function adoptable(user: User, host: string, a: { id: number; server_id: number | null }): boolean {
  const h = routeHost(host);
  if (!h || !canUseRouteHost(user, h)) return false;
  if ((h.server_id ?? null) !== (a.server_id ?? null))
    throw new HttpError(
      400,
      `${host} başka bir sunucuda (yalnızca yollar); ana adres olarak yalnızca o sunucudaki bir uygulamaya verilebilir.`,
    );
  if (a.id && db.prepare('SELECT 1 FROM app_routes WHERE app_id = ? AND domain = ?').get(a.id, host))
    throw new HttpError(400, `Bu uygulama ${host} adresinde yollar karşılıyor; önce o yolları kaldır.`);
  return true;
}

/** The app took the host as its main domain: its routes go into the app's site. Call after apps.domain is set. */
export function adoptHost(host: string, appId: number) {
  db.prepare('UPDATE app_routes SET owner_app_id = ? WHERE domain = ?').run(appId, host);
  db.prepare('DELETE FROM route_hosts WHERE domain = ?').run(host);
}

/**
 * The owner gives up its main domain while other apps serve paths of it (or
 * paths of it redirect, redirects.ts): the host stays as a path-only one so
 * those paths keep working.
 */
export function keepAsRouteHost(host: string, owner: Pick<App, 'id' | 'server_id' | 'owner_id'>): boolean {
  if (
    !db.prepare('SELECT 1 FROM app_routes WHERE domain = ? AND app_id != ?').get(host, owner.id) &&
    !db.prepare(`SELECT 1 FROM redirects WHERE host = ? AND path_prefix != ''`).get(host)
  )
    return false;
  db.prepare('INSERT OR IGNORE INTO route_hosts (domain, server_id, owner_id) VALUES (?, ?, ?)').run(
    host,
    owner.server_id ?? null,
    owner.owner_id ?? null,
  );
  db.prepare('UPDATE app_routes SET owner_app_id = NULL WHERE domain = ?').run(host);
  return true;
}

export const hasRoutes = (a: Pick<App, 'id'>) =>
  !!db.prepare('SELECT 1 FROM app_routes WHERE app_id = ? LIMIT 1').get(a.id);

/**
 * Called by syncProxy with every server's site list: the app sites get their
 * proxy timeout, the owners' sites the routes other apps add to them.
 */
export function decorateSites(lists: Map<number | null, ProxySite[]>) {
  const timeouts = new Map(
    (
      db.prepare('SELECT slug, proxy_timeout_s FROM apps WHERE proxy_timeout_s IS NOT NULL').all() as {
        slug: string;
        proxy_timeout_s: number;
      }[]
    ).map((r) => [r.slug, r.proxy_timeout_s]),
  );
  const rows = db.prepare('SELECT * FROM app_routes ORDER BY id').all() as RouteRow[];
  const apps = new Map<number, App>();
  const appById = (id: number) => {
    if (!apps.has(id)) apps.set(id, db.prepare('SELECT * FROM apps WHERE id = ?').get(id) as App);
    return apps.get(id);
  };
  for (const [server, sites] of lists) {
    for (const s of sites) if (s.kind === 'app' && s.slug && timeouts.has(s.slug)) s.timeout = timeouts.get(s.slug);
    for (const r of rows) {
      const app = appById(r.app_id);
      if (!app || (app.server_id ?? null) !== server) continue;
      const st = routeState(r, app);
      if (st.state !== 'ok' && st.state !== 'app_not_live') continue;
      const owner = r.owner_app_id ? appById(r.owner_app_id) : undefined;
      // The owner's site, or the path-only host's.
      const site = sites.find(
        (x) =>
          x.domain === r.domain &&
          (x.kind === 'routes' || (x.slug === owner?.slug && (x.kind === 'app' || x.kind === 'static'))),
      );
      if (!site) continue;
      (site.routes ??= []).push({
        prefix: r.path_prefix,
        strip: r.strip_prefix === 1,
        port: st.state === 'ok' ? app.active_port! : null,
        timeout: r.timeout_s,
        slug: app.slug,
      });
    }
  }
}
