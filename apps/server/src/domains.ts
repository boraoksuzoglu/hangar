// Addresses: every host name (and host + path) Hangar serves, in one place.
//
// An address is a host (example.com) or a host and a path prefix
// (example.com/api/). Underneath it is one of:
//   main      an app's main domain (apps.domain), a project's main domain
//             (projects.domain) or a web service's address (services.domain)
//   redirect  301 to a resource's main domain: app_domains for apps,
//             resource_redirects for projects and services (they follow it
//             when it changes); or, with `url`, to any URL, for a whole host
//             or a path (redirects.ts: 301/302, keep the rest of the path)
//   supabase  an extra address of a Supabase project (project_domains;
//             serves the project like the main one)
//   path      a path prefix served by an app (app_routes) on a host whose
//             root another app owns, or on a path-only host (route_hosts:
//             the root answers 404, only the paths are served)
//
// addAddress decides which one from what the address points at:
//   host, target without a main domain  -> its main domain
//   host, target with one               -> redirect (app/service) or extra
//                                          address (project); makeMain swaps
//   host + path, target an app          -> a path route; the host's root
//                                          owner (same server) keeps it, or
//                                          a new path-only host
//   redirect {to}                       -> host -> 301 to the main domain `to`
//   redirect {url, permanent, keepPath} -> host or host + path -> any URL
// Access: admins see and change everything; members only their resources'
// addresses, within their quota's allowed domain patterns.

import { audit, db, type Project, type User } from './db.ts';
import { config } from './config.ts';
import * as A from './apps.ts';
import * as P from './projects.ts';
import * as S from './services.ts';
import * as R from './app-routes.ts';
import * as quota from './quotas.ts';
import { checkDns, dnsStatus } from './dns.ts';
import * as X from './redirects.ts';
import { HttpError } from './projects.ts';

const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export type Address = { host: string; path: string | null };
export const addressText = (a: Address) => `${a.host}${a.path ?? ''}`;

/**
 * "example.com", "www.example.com", "example.com/api", "https://example.com/api/"
 * or a short name ("shop" -> shop.<HANGAR_DOMAIN_SUFFIX>). The path is a
 * prefix: /api -> /api/; "/" alone is the host itself.
 */
export function parseAddress(raw: unknown): Address {
  const s = str(raw).replace(/^https?:\/\//i, '');
  const i = s.indexOf('/');
  let host = (i < 0 ? s : s.slice(0, i)).toLowerCase().replace(/\.$/, '');
  const rest = i < 0 ? '' : s.slice(i);
  if (/[?#]/.test(rest))
    throw new HttpError(400, 'Adreste ? ya da # olamaz; yalnızca alan adı ve yol (example.com/api).');
  if (host.includes(':')) throw new HttpError(400, 'Adreste port olamaz.');
  if (host && !host.includes('.') && config.domainSuffix) host = `${host}.${config.domainSuffix}`;
  if (!DOMAIN_RE.test(host))
    throw new HttpError(400, 'Geçersiz adres. Örnek: example.com, www.example.com ya da example.com/api');
  const path = rest.replace(/\/+$/, '');
  return { host, path: path ? R.checkPrefix(path) : null };
}

/** The server a host is served on (main domain owner, redirect, path-only host); undefined = not used. */
export function hostServer(host: string): number | null | undefined {
  const row =
    (db.prepare('SELECT server_id FROM apps WHERE domain = ?').get(host) as { server_id: number | null } | undefined) ??
    (db.prepare('SELECT server_id FROM route_hosts WHERE domain = ?').get(host) as
      { server_id: number | null } | undefined) ??
    (db.prepare('SELECT a.server_id FROM app_domains d JOIN apps a ON a.id = d.app_id WHERE d.domain = ?').get(host) as
      { server_id: number | null } | undefined) ??
    (db
      .prepare(
        'SELECT server_id FROM projects WHERE domain = ? OR id = (SELECT project_id FROM project_domains WHERE domain = ?)',
      )
      .get(host, host) as { server_id: number | null } | undefined) ??
    (db.prepare('SELECT server_id FROM services WHERE domain = ?').get(host) as
      { server_id: number | null } | undefined) ??
    (db.prepare(`SELECT server_id FROM redirects WHERE host = ? AND path_prefix = ''`).get(host) as
      { server_id: number | null } | undefined) ??
    (db
      .prepare(
        'SELECT COALESCE(p.server_id, s.server_id) AS server_id FROM resource_redirects r LEFT JOIN projects p ON p.id = r.project_id LEFT JOIN services s ON s.id = r.service_id WHERE r.domain = ?',
      )
      .get(host) as { server_id: number | null } | undefined);
  return row ? (row.server_id ?? null) : undefined;
}

// ---------------- the list ----------------

export type Kind = 'app' | 'project' | 'service';
export type AddrType = 'main' | 'redirect' | 'path' | 'supabase' | 'service';
export type Target = { kind: Kind; slug: string; name: string; ready?: boolean };
export type Row = {
  address: string;
  host: string;
  path: string | null;
  type: AddrType;
  target: Target | null; // null: a redirect to a URL (no Hangar resource behind it)
  primary?: boolean; // supabase: the project's main address
  redirectTo?: string | null; // redirect: where it goes (null: the target has no main domain, not served)
  url?: string; // redirect to any URL: the target
  permanent?: boolean; // ... 301 (true) or 302
  keepPath?: boolean; // ... the rest of the path and the query are appended
  strip?: boolean; // path
  timeout?: number; // path
  state?: R.RouteState; // path: rendered or why not
  note?: string;
  server: number | null;
};
export type HostGroup = {
  host: string;
  server: number | null;
  serverName: string;
  pathOnly: boolean; // a path-only host: the root answers 404
  rootOwner: Target | null; // the resource at the root (app/project/service main or extra), when visible
  tls: { state: string; message: string; at: string } | null;
  dns: { state: string; message: string; at: string } | null; // Cloudflare automation
  check: { state: string; message: string } | null; // does the name point at its server (public DNS, cached)
  rows: Row[];
};

// Public DNS of every listed host, checked in the background and cached
// for a few minutes (the list never waits for it).
const CHECK_TTL = 5 * 60_000;
const checks = new Map<string, { at: number; state: string; message: string }>();
const checking = new Set<string>();
function dnsCheckOf(host: string, server: string): { state: string; message: string } | null {
  const c = checks.get(host);
  if ((!c || Date.now() - c.at > CHECK_TTL) && !checking.has(host) && checking.size < 8) {
    checking.add(host);
    checkDns(host, server || undefined)
      .then((r) => checks.set(host, { at: Date.now(), state: r.state, message: r.message }))
      .catch(() => checks.set(host, { at: Date.now(), state: 'unknown', message: '' }))
      .finally(() => checking.delete(host));
  }
  return c && c.state !== 'unknown' ? { state: c.state, message: c.message } : null;
}
/** Forget a host's DNS result (it was just added: check again). */
export const recheckDns = (host: string) => checks.delete(host);

type ProxyStates = Record<string, { state: string; message: string; at: string }>;

const serverLabel = async (id: number | null) => {
  const nodes = await import('./nodes.ts');
  return id ? (nodes.serverName(id) ?? `#${id}`) : nodes.mainLabel();
};

async function readyTemplates(): Promise<Set<string>> {
  try {
    return new Set(
      (await S.templates()).filter((t) => (t as { category?: string }).category === 'app').map((t) => t.id),
    );
  } catch {
    return new Set();
  }
}

/** Every address the user may see, grouped by host. `resource` ("app:web") limits it to one resource's. */
export async function listAddresses(
  user: User,
  opts: { resource?: string; proxy?: ProxyStates; dnsCheck?: boolean } = {},
) {
  const admin = user.role === 'admin';
  const mine = (owner: number | null) => admin || owner === user.id;
  const ready = await readyTemplates();
  const rows: Row[] = [];
  const apps = db.prepare('SELECT * FROM apps').all() as A.App[];
  const appById = new Map(apps.map((a) => [a.id, a]));
  const appT = (a: A.App): Target => ({ kind: 'app', slug: a.slug, name: a.name });
  for (const a of apps) {
    if (!mine(a.owner_id)) continue;
    if (a.domain)
      rows.push({
        address: a.domain,
        host: a.domain,
        path: null,
        type: 'main',
        target: appT(a),
        server: a.server_id ?? null,
      });
    for (const d of A.redirectDomains(a))
      rows.push({
        address: d,
        host: d,
        path: null,
        type: 'redirect',
        target: appT(a),
        redirectTo: a.domain,
        server: a.server_id ?? null,
        ...(a.domain ? {} : { note: 'Uygulamanın ana adresi yok; yönlendirme çalışmıyor.' }),
      });
  }
  for (const r of db.prepare('SELECT * FROM app_routes ORDER BY domain, path_prefix').all() as R.RouteRow[]) {
    const a = appById.get(r.app_id);
    if (!a || !mine(a.owner_id)) continue;
    const st = R.routeState(r, a);
    rows.push({
      address: `${r.domain}${r.path_prefix}`,
      host: r.domain,
      path: r.path_prefix,
      type: 'path',
      target: appT(a),
      strip: r.strip_prefix === 1,
      timeout: r.timeout_s,
      state: st.state,
      ...(st.message ? { note: st.message } : {}),
      server: a.server_id ?? null,
    });
  }
  for (const p of db.prepare(`SELECT * FROM projects WHERE status != 'deleting'`).all() as (Project & {
    name: string;
  })[]) {
    if (!mine(p.owner_id)) continue;
    const t: Target = { kind: 'project', slug: p.slug, name: p.name };
    if (p.domain)
      rows.push({
        address: p.domain,
        host: p.domain,
        path: null,
        type: 'supabase',
        primary: true,
        target: t,
        server: p.server_id ?? null,
      });
    for (const d of P.extraDomains(p))
      rows.push({
        address: d,
        host: d,
        path: null,
        type: 'supabase',
        primary: false,
        target: t,
        server: p.server_id ?? null,
      });
  }
  const services = db.prepare(`SELECT * FROM services WHERE status != 'deleting'`).all() as S.Service[];
  for (const s of services) {
    if (!mine(s.owner_id) || !s.domain) continue;
    rows.push({
      address: s.domain,
      host: s.domain,
      path: null,
      type: 'service',
      target: { kind: 'service', slug: s.slug, name: s.name, ready: ready.has(s.template) },
      server: s.server_id ?? null,
    });
  }
  const rr = db
    .prepare(
      `SELECT r.domain, p.slug AS p_slug, p.name AS p_name, p.domain AS p_domain, p.owner_id AS p_owner, p.server_id AS p_server,
              s.slug AS s_slug, s.name AS s_name, s.domain AS s_domain, s.owner_id AS s_owner, s.server_id AS s_server, s.template AS s_template
       FROM resource_redirects r LEFT JOIN projects p ON p.id = r.project_id LEFT JOIN services s ON s.id = r.service_id ORDER BY r.domain`,
    )
    .all() as Record<string, any>[];
  for (const x of rr) {
    const isP = !!x.p_slug;
    if (!mine(isP ? x.p_owner : x.s_owner)) continue;
    const target: Target = isP
      ? { kind: 'project', slug: x.p_slug, name: x.p_name }
      : { kind: 'service', slug: x.s_slug, name: x.s_name, ready: ready.has(x.s_template) };
    rows.push({
      address: x.domain,
      host: x.domain,
      path: null,
      type: 'redirect',
      target,
      redirectTo: (isP ? x.p_domain : x.s_domain) ?? null,
      server: (isP ? x.p_server : x.s_server) ?? null,
    });
  }
  // Redirects to any URL: the creator's, and those on the user's hosts.
  for (const r of X.allRedirects()) {
    if (!X.canSee(user, r)) continue;
    const path = r.path_prefix || null;
    const served = !path || X.hostServed(r.host);
    rows.push({
      address: `${r.host}${r.path_prefix}`,
      host: r.host,
      path,
      type: 'redirect',
      target: null,
      url: r.target_url,
      permanent: r.status === 301,
      keepPath: r.keep_path === 1,
      server: path ? (hostServer(r.host) ?? r.server_id ?? null) : (r.server_id ?? null),
      ...(served ? {} : { note: `${r.host} şu an yayında değil; bu yönlendirme çalışmıyor.` }),
    });
  }
  let list = rows;
  if (opts.resource) {
    const [kind, slug] = opts.resource.split(':');
    list = rows.filter((r) => r.target?.kind === kind && r.target.slug === slug);
  }
  // Group by host: the root row(s) first, then the paths.
  const hosts = new Map<string, Row[]>();
  for (const r of list) hosts.set(r.host, [...(hosts.get(r.host) ?? []), r]);
  const routeHosts = new Map(
    (db.prepare('SELECT * FROM route_hosts').all() as R.RouteHost[]).map((h) => [h.domain, h]),
  );
  const proxy = opts.proxy ?? {};
  const out: HostGroup[] = [];
  for (const [host, rs] of [...hosts.entries()].sort(([a], [b]) => sortKey(a).localeCompare(sortKey(b)))) {
    rs.sort((a, b) => (a.path ? 1 : 0) - (b.path ? 1 : 0) || (a.path ?? '').localeCompare(b.path ?? ''));
    const rh = routeHosts.get(host);
    const root = rs.find((r) => !r.path);
    const server = rh ? (rh.server_id ?? null) : (root ?? rs[0]).server;
    const serverName = await serverLabel(server);
    out.push({
      host,
      server,
      serverName,
      pathOnly: !!rh,
      rootOwner: root?.target ?? null,
      tls: proxy[host] ?? null,
      dns: dnsStatus(host),
      check: opts.dnsCheck
        ? dnsCheckOf(host, server ? ((await import('./nodes.ts')).serverName(server) ?? '') : '')
        : null,
      rows: rs,
    });
  }
  return out;
}

// Groups sort by the registrable part, so example.com, www.example.com and
// api.example.com sit together.
const sortKey = (h: string) => h.split('.').reverse().join('.');

/** The catch-all apps the user may see (host names no other site serves go to them). */
export async function catchAllList(user: User) {
  const rows = db.prepare('SELECT slug, name, domain, server_id, owner_id FROM apps WHERE catch_all = 1').all() as {
    slug: string;
    name: string;
    domain: string | null;
    server_id: number | null;
    owner_id: number | null;
  }[];
  const out = [];
  for (const r of rows)
    if (user.role === 'admin' || r.owner_id === user.id)
      out.push({
        app: r.slug,
        name: r.name,
        domain: r.domain,
        server: r.server_id ?? null,
        serverName: await serverLabel(r.server_id ?? null),
      });
  return out;
}

/** What an address can point at (the add dialog). */
export async function targets(user: User) {
  const ready = await readyTemplates();
  const admin = user.role === 'admin';
  const apps = (db.prepare('SELECT * FROM apps ORDER BY name').all() as A.App[]).filter(
    (a) => admin || a.owner_id === user.id,
  );
  const projects = (
    db.prepare(`SELECT * FROM projects WHERE status != 'deleting' ORDER BY name`).all() as Project[]
  ).filter((p) => admin || p.owner_id === user.id);
  // Only services with a web address (ready-made apps such as Umami).
  const services = (
    db
      .prepare(`SELECT * FROM services WHERE domain IS NOT NULL AND status != 'deleting' ORDER BY name`)
      .all() as S.Service[]
  ).filter((s) => admin || s.owner_id === user.id);
  return {
    apps: await Promise.all(
      apps.map(async (a) => ({
        slug: a.slug,
        name: a.name,
        domain: a.domain,
        server: a.server_id ?? null,
        serverName: await serverLabel(a.server_id ?? null),
        static: A.liveSite(a).static,
      })),
    ),
    projects: await Promise.all(
      projects.map(async (p) => ({
        slug: p.slug,
        name: p.name,
        domain: p.domain,
        server: p.server_id ?? null,
        serverName: await serverLabel(p.server_id ?? null),
      })),
    ),
    services: await Promise.all(
      services.map(async (s) => ({
        slug: s.slug,
        name: s.name,
        domain: s.domain,
        server: s.server_id ?? null,
        serverName: await serverLabel(s.server_id ?? null),
        ready: ready.has(s.template),
      })),
    ),
  };
}

// ---------------- what is at an address ----------------

type Placement =
  | { type: 'main'; app: A.App }
  | { type: 'redirect'; app: A.App }
  | { type: 'supabase'; project: Project; primary: boolean }
  | { type: 'service'; service: S.Service }
  | { type: 'redirect-project'; project: Project }
  | { type: 'redirect-service'; service: S.Service }
  | { type: 'path'; route: R.RouteRow; app: A.App }
  | { type: 'url'; redirect: X.RedirectRow }
  | { type: 'path-host' };

const notFound = (a: Address) => new HttpError(404, `${addressText(a)} Hangar'da tanımlı değil.`);

/** What serves this address, if the user may see it (else 404). */
function placementOf(user: User, a: Address): Placement {
  const admin = user.role === 'admin';
  const mine = (owner: number | null) => admin || owner === user.id;
  if (a.path) {
    const route = R.findRoute(a.host, a.path);
    const app = route ? (db.prepare('SELECT * FROM apps WHERE id = ?').get(route.app_id) as A.App) : undefined;
    if (route && app && mine(app.owner_id)) return { type: 'path', route, app };
    const red = X.findRedirect(a.host, a.path);
    if (red && X.canSee(user, red)) return { type: 'url', redirect: red };
    throw notFound(a);
  }
  const app = db.prepare('SELECT * FROM apps WHERE domain = ?').get(a.host) as A.App | undefined;
  if (app && mine(app.owner_id)) return { type: 'main', app };
  const red = db
    .prepare('SELECT a.* FROM app_domains d JOIN apps a ON a.id = d.app_id WHERE d.domain = ?')
    .get(a.host) as A.App | undefined;
  if (red && mine(red.owner_id)) return { type: 'redirect', app: red };
  const p = P.projectByDomain(a.host);
  if (p && mine(p.owner_id)) return { type: 'supabase', project: p, primary: p.domain === a.host };
  const s = db.prepare('SELECT * FROM services WHERE domain = ?').get(a.host) as S.Service | undefined;
  if (s && mine(s.owner_id)) return { type: 'service', service: s };
  const rr = db.prepare('SELECT * FROM resource_redirects WHERE domain = ?').get(a.host) as
    { project_id: number | null; service_id: number | null } | undefined;
  if (rr?.project_id) {
    const rp = db.prepare('SELECT * FROM projects WHERE id = ?').get(rr.project_id) as Project;
    if (mine(rp.owner_id)) return { type: 'redirect-project', project: rp };
  }
  if (rr?.service_id) {
    const rs = db.prepare('SELECT * FROM services WHERE id = ?').get(rr.service_id) as S.Service;
    if (mine(rs.owner_id)) return { type: 'redirect-service', service: rs };
  }
  const whole = X.wholeRedirect(a.host);
  if (whole && X.canSee(user, whole)) return { type: 'url', redirect: whole };
  const h = R.routeHost(a.host);
  if (h && R.canUseRouteHost(user, h)) return { type: 'path-host' };
  throw notFound(a);
}

// ---------------- add ----------------

export type AddInput = {
  address?: unknown;
  type?: unknown; // app | service | project | redirect
  slug?: unknown; // app/service/project
  to?: unknown; // redirect: the main domain it goes to
  url?: unknown; // redirect to any URL (host or host + path)
  permanent?: unknown; // ... 301 (default) or 302 (false)
  keepPath?: unknown; // ... append the rest of the path and query (default: yes for a host, no for a path)
  server?: unknown; // ... a new host: where it is served (default the main server)
  stripPrefix?: unknown;
  timeoutS?: unknown;
  makeMain?: unknown; // host only: make it the target's main address
};
export type AddResult = {
  address: string;
  host: string;
  action: 'main' | 'redirect' | 'supabase' | 'path';
  message: string;
  server: string | null;
  dnsServer: string;
};

async function serverInfo(id: number | null) {
  const nodes = await import('./nodes.ts');
  // The name DNS checks take ('' = the main server), and a label for texts.
  return {
    dnsServer: id ? (nodes.serverName(id) ?? '') : '',
    label: (await import('./nodes.ts')).listServers().length ? await serverLabel(id) : null,
  };
}

function resolveTarget(
  user: User,
  type: string,
  slug: string,
): { kind: Kind; app?: A.App; project?: Project; service?: S.Service } {
  if (!slug) throw new HttpError(400, 'Hedef seç: uygulama, servis ya da Supabase projesi.');
  if (type === 'app') return { kind: 'app', app: A.appForUser(user, slug) };
  if (type === 'project' || type === 'supabase') return { kind: 'project', project: P.projectForUser(user, slug) };
  if (type === 'service') return { kind: 'service', service: S.serviceForUser(user, slug) };
  throw new HttpError(400, 'Hedef türü: app, service, project ya da redirect.');
}

/** The resource whose main domain is `to` (a redirect target). */
function mainOwner(user: User, to: string): { app?: A.App; project?: Project; service?: S.Service } {
  const admin = user.role === 'admin';
  const mine = (owner: number | null) => admin || owner === user.id;
  const app = db.prepare('SELECT * FROM apps WHERE domain = ?').get(to) as A.App | undefined;
  if (app && mine(app.owner_id)) return { app };
  const p = db.prepare('SELECT * FROM projects WHERE domain = ?').get(to) as Project | undefined;
  if (p && mine(p.owner_id)) return { project: p };
  const s = db.prepare('SELECT * FROM services WHERE domain = ?').get(to) as S.Service | undefined;
  if (s && mine(s.owner_id)) return { service: s };
  throw new HttpError(
    400,
    `${to} bir uygulamanın, servisin ya da Supabase projesinin ana adresi değil. Yönlendirme bir ana adrese yapılır.`,
  );
}

async function addResourceRedirect(user: User, host: string, t: { project?: Project; service?: S.Service }) {
  const domain = P.checkDomain(host);
  const r = t.project ?? t.service!;
  await quota.enforce(user, r.owner_id, { kind: t.project ? 'project' : 'service', slug: r.slug, domains: [domain] });
  db.prepare('INSERT INTO resource_redirects (domain, project_id, service_id) VALUES (?, ?, ?)').run(
    domain,
    t.project?.id ?? null,
    t.service?.id ?? null,
  );
  audit(user.id, 'domain.redirect', r.slug, `${domain} -> ${r.domain}`);
  await P.syncProxy().catch((e) => console.error(`proxy sync failed: ${(e as Error).message}`));
}

/** Adds an address; see the decision rules at the top. */
export async function addAddress(user: User, input: AddInput): Promise<AddResult> {
  const a = parseAddress(input.address);
  const hasUrl = input.url !== undefined && input.url !== null && input.url !== '';
  const type = str(input.type) || (hasUrl || str(input.to) ? 'redirect' : '');
  const makeMain = input.makeMain === true;
  const done = async (action: AddResult['action'], message: string, server: number | null): Promise<AddResult> => {
    const s = await serverInfo(server);
    recheckDns(a.host);
    return { address: addressText(a), host: a.host, action, message, server: s.label, dnsServer: s.dnsServer };
  };
  if ((type === 'redirect' && hasUrl) || type === 'url') {
    const r = await X.addRedirect(user, a.host, a.path, {
      url: input.url,
      permanent: input.permanent,
      keepPath: input.keepPath,
      server: input.server,
    });
    return done('redirect', r.message, r.row.path_prefix ? (hostServer(a.host) ?? r.row.server_id) : r.row.server_id);
  }
  if (type === 'redirect') {
    if (a.path) throw new HttpError(400, 'Yönlendirme yalnızca alan adının tamamı için olur; yol eklenemez.');
    const to = parseAddress(input.to);
    if (to.path) throw new HttpError(400, 'Yönlendirme hedefi bir ana adres olmalı (yolsuz).');
    if (to.host === a.host) throw new HttpError(400, 'Adres kendisine yönlendirilemez.');
    const o = mainOwner(user, to.host);
    if (o.app) {
      await A.updateApp(user, o.app, { redirectDomains: [...A.redirectDomains(o.app), a.host] });
      return done('redirect', `${a.host} → ${to.host} (301) yönlendirmesi eklendi.`, o.app.server_id ?? null);
    }
    await addResourceRedirect(user, a.host, o);
    return done(
      'redirect',
      `${a.host} → ${to.host} (301) yönlendirmesi eklendi.`,
      (o.project ?? o.service)!.server_id ?? null,
    );
  }
  const t = resolveTarget(user, type, str(input.slug));
  if (a.path) {
    if (!t.app)
      throw new HttpError(
        400,
        'Yol yalnızca bir uygulamaya verilebilir; Supabase projeleri ve servisler alan adının tamamında çalışır.',
      );
    const r = await R.addRoute(user, t.app, {
      domain: a.host,
      pathPrefix: a.path,
      stripPrefix: input.stripPrefix === true,
      timeoutS: input.timeoutS,
    });
    const owner = r.owner
      ? (db.prepare('SELECT slug FROM apps WHERE id = ?').get(r.owner) as { slug: string }).slug
      : null;
    return done(
      'path',
      `${addressText(a)} → "${t.app.slug}"${r.strip ? ` (önek çıkarılarak: ${a.path}x → /x)` : ''}. ${owner ? `${a.host} kök adresi "${owner}" uygulamasında kalır.` : r.newHost ? `${a.host} yalnızca yollardan oluşan yeni bir adres; kökü 404 döner.` : `${a.host} yalnızca yollardan oluşuyor.`}`,
      t.app.server_id ?? null,
    );
  }
  if (t.app) {
    const app = t.app;
    if (!app.domain) {
      await A.updateApp(user, app, { domain: a.host });
      return done('main', `${a.host} artık "${app.slug}" uygulamasının ana adresi.`, app.server_id ?? null);
    }
    if (makeMain) {
      const old = app.domain;
      await A.updateApp(user, app, {
        domain: a.host,
        redirectDomains: [...A.redirectDomains(app).filter((d) => d !== a.host), old],
      });
      return done(
        'main',
        `${a.host} artık "${app.slug}" uygulamasının ana adresi; ${old} oraya yönlendiriyor.${incomingNote(old)}`,
        app.server_id ?? null,
      );
    }
    await A.updateApp(user, app, { redirectDomains: [...A.redirectDomains(app), a.host] });
    return done('redirect', `${a.host} → ${app.domain} (301) yönlendirmesi eklendi.`, app.server_id ?? null);
  }
  if (t.project) {
    const p = t.project;
    if (!p.domain || makeMain) {
      await P.setPrimaryDomain(user, p, a.host, true);
      return done(
        'supabase',
        `${a.host} artık "${p.slug}" projesinin ana adresi${p.domain ? `; ${p.domain} ek adres olarak kalır` : ''}. OAuth geri dönüş adresini güncelle.`,
        p.server_id ?? null,
      );
    }
    await P.addDomain(user, p, a.host);
    return done(
      'supabase',
      `${a.host}, "${p.slug}" projesinin ek adresi oldu (API ve Studio orada da açılır).`,
      p.server_id ?? null,
    );
  }
  const s = t.service!;
  if (!s.domain) throw new HttpError(400, 'Bu servisin web arayüzü yok; adres verilemez.');
  if (makeMain) {
    const old = s.domain;
    await S.updateService(user, s, { domain: a.host });
    db.prepare('INSERT OR IGNORE INTO resource_redirects (domain, service_id) VALUES (?, ?)').run(old, s.id);
    await P.syncProxy().catch((e) => console.error(`proxy sync failed: ${(e as Error).message}`));
    return done(
      'main',
      `${a.host} artık "${s.slug}" servisinin adresi; ${old} oraya yönlendiriyor.`,
      s.server_id ?? null,
    );
  }
  await addResourceRedirect(user, a.host, { service: s });
  return done('redirect', `${a.host} → ${s.domain} (301) yönlendirmesi eklendi.`, s.server_id ?? null);
}

function incomingNote(host: string) {
  const n = (db.prepare('SELECT COUNT(*) AS n FROM app_routes WHERE domain = ?').get(host) as { n: number }).n;
  return n ? ` ${host} üzerindeki ${n} yol artık çalışmıyor (adres yönlendirme oldu); yolları yeni adrese taşı.` : '';
}

// ---------------- remove ----------------

export async function removeAddress(user: User, raw: unknown): Promise<{ address: string; message: string }> {
  const a = parseAddress(raw);
  const pl = placementOf(user, a);
  const text = addressText(a);
  const sync = () => P.syncProxy().catch((e) => console.error(`proxy sync failed: ${(e as Error).message}`));
  switch (pl.type) {
    case 'path':
      await R.removeRoute(user, pl.route);
      return { address: text, message: `${text} kaldırıldı.` };
    case 'path-host':
      throw new HttpError(400, `${a.host} yalnızca yollardan oluşuyor; yollarını kaldırınca adres de kalkar.`);
    case 'url':
      return { address: text, message: await X.removeRedirect(user, pl.redirect) };
    case 'redirect':
      await A.updateApp(user, pl.app, { redirectDomains: A.redirectDomains(pl.app).filter((d) => d !== a.host) });
      return { address: text, message: `${text} yönlendirmesi kaldırıldı.` };
    case 'redirect-project':
    case 'redirect-service':
      db.prepare('DELETE FROM resource_redirects WHERE domain = ?').run(a.host);
      audit(user.id, 'domain.redirect.remove', (pl.type === 'redirect-project' ? pl.project : pl.service).slug, a.host);
      await sync();
      return { address: text, message: `${text} yönlendirmesi kaldırıldı.` };
    case 'supabase':
      if (pl.primary)
        throw new HttpError(400, 'Supabase projesinin ana adresi kaldırılamaz. Önce başka bir adresini ana adres yap.');
      await P.removeDomain(user, pl.project, a.host);
      return { address: text, message: `${text} kaldırıldı.` };
    case 'service':
      throw new HttpError(400, 'Servisin adresi kaldırılamaz; başka bir adres ekleyip ana adres yap.');
    case 'main': {
      const app = pl.app;
      if (app.catch_all === 1)
        throw new HttpError(400, 'Tanımsız alan adları bu uygulamaya yönlendirilirken ana alan adı kaldırılamaz.');
      if (A.redirectDomains(app).length)
        throw new HttpError(
          400,
          `"${app.slug}" uygulamasının yönlendirmeleri ${a.host} adresine gidiyor. Önce onları kaldır ya da birini ana adres yap.`,
        );
      // Other apps' paths on it keep working: the host stays as a path-only one.
      const kept = R.keepAsRouteHost(a.host, app);
      try {
        await A.updateApp(user, app, { domain: '' });
      } catch (e) {
        if (kept) {
          db.prepare('UPDATE app_routes SET owner_app_id = ? WHERE domain = ?').run(app.id, a.host);
          db.prepare('DELETE FROM route_hosts WHERE domain = ?').run(a.host);
        }
        throw e;
      }
      return {
        address: text,
        message: kept
          ? `${a.host} artık "${app.slug}" uygulamasının değil; üzerindeki yollar çalışmaya devam ediyor, kök adres 404 döner.`
          : `${a.host} kaldırıldı; "${app.slug}" uygulamasının adresi yok.`,
      };
    }
  }
}

// ---------------- change ----------------

export type UpdateInput = AddInput;

/**
 * Changes an address: a path's prefix stripping, timeout or app; a
 * redirect or extra address made the main one (makeMain); or another target
 * (the address is removed and added again there; put back if that fails).
 */
export async function updateAddress(user: User, input: UpdateInput): Promise<{ address: string; message: string }> {
  const a = parseAddress(input.address);
  const text = addressText(a);
  const pl = placementOf(user, a);
  const type = str(input.type);
  const slug = str(input.slug);
  const to = str(input.to);
  const hasUrl = input.url !== undefined && input.url !== null && input.url !== '';
  // A redirect to a URL changes in place (target, 301/302, keep_path).
  if (pl.type === 'url' && (!type || type === 'redirect' || type === 'url') && !slug && !to && input.makeMain !== true)
    return {
      address: text,
      message: await X.updateRedirect(user, pl.redirect, {
        url: input.url,
        permanent: input.permanent,
        keepPath: input.keepPath,
      }),
    };
  if (pl.type === 'url' && input.makeMain === true)
    throw new HttpError(400, 'Başka bir adrese yönlendiren adres ana adres yapılamaz.');
  if (pl.type === 'path' && type !== 'redirect' && type !== 'url') {
    const app = slug && slug !== pl.app.slug ? A.appForUser(user, slug) : pl.app;
    if (type && type !== 'app') throw new HttpError(400, 'Yol yalnızca bir uygulamaya verilebilir.');
    await R.updateRoute(user, pl.route, app, { stripPrefix: input.stripPrefix, timeoutS: input.timeoutS });
    return {
      address: text,
      message: app.id !== pl.app.id ? `${text} artık "${app.slug}" uygulamasında.` : `${text} güncellendi.`,
    };
  }
  if (input.makeMain === true && !type && !slug && !to && !hasUrl) {
    switch (pl.type) {
      case 'redirect': {
        const app = pl.app;
        const old = app.domain!;
        await A.updateApp(user, app, {
          domain: a.host,
          redirectDomains: [...A.redirectDomains(app).filter((d) => d !== a.host), old],
        });
        return {
          address: text,
          message: `${a.host} artık "${app.slug}" uygulamasının ana adresi; ${old} oraya yönlendiriyor.${incomingNote(old)}`,
        };
      }
      case 'supabase':
        if (pl.primary) return { address: text, message: `${a.host} zaten ana adres.` };
        await P.setPrimaryDomain(user, pl.project, a.host, true);
        return {
          address: text,
          message: `${a.host} artık "${pl.project.slug}" projesinin ana adresi; eskisi ek adres olarak kalır. OAuth geri dönüş adresini güncelle.`,
        };
      case 'redirect-project': {
        db.prepare('DELETE FROM resource_redirects WHERE domain = ?').run(a.host);
        try {
          await P.setPrimaryDomain(user, pl.project, a.host, true);
        } catch (e) {
          db.prepare('INSERT OR IGNORE INTO resource_redirects (domain, project_id) VALUES (?, ?)').run(
            a.host,
            pl.project.id,
          );
          throw e;
        }
        return {
          address: text,
          message: `${a.host} artık "${pl.project.slug}" projesinin ana adresi; eskisi ek adres olarak kalır.`,
        };
      }
      case 'redirect-service': {
        const s = pl.service;
        const old = s.domain!;
        db.prepare('DELETE FROM resource_redirects WHERE domain = ?').run(a.host);
        try {
          await S.updateService(user, s, { domain: a.host });
        } catch (e) {
          db.prepare('INSERT OR IGNORE INTO resource_redirects (domain, service_id) VALUES (?, ?)').run(a.host, s.id);
          throw e;
        }
        db.prepare('INSERT OR IGNORE INTO resource_redirects (domain, service_id) VALUES (?, ?)').run(old, s.id);
        await P.syncProxy().catch((e) => console.error(`proxy sync failed: ${(e as Error).message}`));
        return { address: text, message: `${a.host} artık "${s.slug}" servisinin adresi; ${old} oraya yönlendiriyor.` };
      }
      default:
        return { address: text, message: `${a.host} zaten ana adres.` };
    }
  }
  if (!type && !slug && !to && !hasUrl) throw new HttpError(400, 'Değişecek bir şey yok.');
  // Another target: remove, then add there; on failure put the old one back.
  const back = restoreInput(pl, a);
  await removeAddress(user, text);
  try {
    const r = await addAddress(user, {
      address: text,
      type,
      slug,
      to,
      url: input.url,
      permanent: input.permanent,
      keepPath: input.keepPath,
      server: input.server ?? (pl.type === 'url' ? (pl.redirect.server_id ?? undefined) : undefined),
      stripPrefix: input.stripPrefix,
      timeoutS: input.timeoutS,
      makeMain: input.makeMain,
    });
    return { address: text, message: r.message };
  } catch (e) {
    if (back)
      await addAddress(user, back).catch((e2) =>
        console.error(`address ${text}: could not put it back: ${(e2 as Error).message}`),
      );
    throw e;
  }
}

function restoreInput(pl: Placement, a: Address): AddInput | null {
  const address = addressText(a);
  switch (pl.type) {
    case 'main':
      return { address, type: 'app', slug: pl.app.slug };
    case 'redirect':
      return { address, type: 'app', slug: pl.app.slug };
    case 'supabase':
      return { address, type: 'project', slug: pl.project.slug };
    case 'redirect-project':
      return pl.project.domain ? { address, type: 'redirect', to: pl.project.domain } : null;
    case 'redirect-service':
      return pl.service.domain ? { address, type: 'redirect', to: pl.service.domain } : null;
    case 'url':
      return {
        address,
        type: 'redirect',
        url: pl.redirect.target_url,
        permanent: pl.redirect.status === 301,
        keepPath: pl.redirect.keep_path === 1,
        server: pl.redirect.server_id ?? undefined,
      };
    case 'path':
      return {
        address,
        type: 'app',
        slug: pl.app.slug,
        stripPrefix: pl.route.strip_prefix === 1,
        timeoutS: pl.route.timeout_s,
      };
    default:
      return null;
  }
}
