// Redirects to any URL: a whole host (example.com -> https://new.example) or a
// path prefix of a host (example.com/old/ -> https://google.com), 301
// (permanent) or 302 (temporary), optionally keeping the rest of the path and
// the query (keep_path: example.com/old/a?x=1 -> https://google.com/a?x=1).
//
// Apps' redirect domains (app_domains) and projects'/services'
// (resource_redirects) stay as they are: they follow the resource's main
// domain when it changes, which a fixed URL cannot. The addresses page shows
// all kinds in one list (domains.ts).
//
// A whole-host redirect owns its host (domainTaken) and is served on one
// server (server_id, default the main one). A path redirect lives on a host
// that is already served: an app's main domain, a path-only host
// (route_hosts), or a redirecting host (this table, app_domains,
// resource_redirects); on a host nothing uses yet a path-only host is made
// for it, like for an app's path route. A host with path redirects never
// goes unserved: when its site goes away, healHosts keeps it as a path-only
// host (root 404) so the redirects keep working and nobody else takes it.
//
// The URL is rendered into nginx/Caddy config: only plain http(s) URLs with
// a strict character set are accepted (the agent checks again).

import { audit, db, type User } from './db.ts';
import { HttpError, checkDomain, domainTaken, type ProxySite } from './projects.ts';
import { canAccessApp, type App } from './apps.ts';
import * as R from './app-routes.ts';
import * as quota from './quotas.ts';

export type RedirectRow = {
  id: number;
  host: string;
  path_prefix: string; // '' = the whole host
  target_url: string;
  status: 301 | 302;
  keep_path: number;
  server_id: number | null;
  owner_id: number | null;
  created_at: string;
};

export const MAX_URL = 2000;
export const MAX_PER_HOST = 50;
// The same as the agent's REDIRECT_URL_RE (apps/agent/src/proxy-routes.ts).
const URL_RE =
  /^https?:\/\/(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?(?:[/?][A-Za-z0-9._~!*()+,=:@%&?/-]*)?$/;
// eslint-disable-next-line no-control-regex -- control characters are rejected on purpose
const BAD_CHARS = /[\s"'`<>{}\\;$#^|\x00-\x1f\x7f]/;

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * A redirect target: http(s), a host name (or IPv4), optional port, path and
 * query. "google.com/x" becomes "https://google.com/x".
 */
export function parseUrl(raw: unknown, keepPath: boolean): string {
  let s = str(raw);
  if (!s) throw new HttpError(400, 'Hedef adresi yaz (ör. https://example.com).');
  if (s.length > MAX_URL) throw new HttpError(400, `Hedef adres en fazla ${MAX_URL} karakter olabilir.`);
  if (BAD_CHARS.test(s))
    throw new HttpError(
      400,
      'Hedef adreste boşluk, tırnak, süslü parantez, < > \\ ; $ # ^ | ya da kontrol karakteri olamaz.',
    );
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (scheme && !/^https?:\/\//i.test(s) && !/^[^/]*:\d/.test(s))
    throw new HttpError(400, 'Yalnızca http:// ya da https:// adresine yönlendirilebilir.');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  // Scheme and host in lower case; the path as written.
  const m = /^(https?:\/\/)([^/?]*)(.*)$/i.exec(s)!;
  s = `${m[1].toLowerCase()}${m[2].toLowerCase()}${m[3]}`;
  if (!URL_RE.test(s))
    throw new HttpError(
      400,
      'Geçersiz hedef adres. Örnek: https://example.com/sayfa (Türkçe karakterleri %-kodlu yaz).',
    );
  const port = /:(\d+)/.exec(m[2])?.[1];
  if (port && (Number(port) < 1 || Number(port) > 65535)) throw new HttpError(400, 'Geçersiz port.');
  if (keepPath && s.includes('?'))
    throw new HttpError(400, 'Yolun geri kalanı korunurken hedef adreste ? (sorgu) olamaz.');
  return s;
}

/** Would the redirect send visitors back to itself? */
function loops(host: string, prefix: string, url: string) {
  const m = /^https?:\/\/([^/?:]+)(?::\d+)?([^?]*)/.exec(url)!;
  if (m[1] !== host) return false;
  if (!prefix) return true;
  const path = m[2] || '/';
  return path.startsWith(prefix) || `${path}/` === prefix || `${path}/`.startsWith(prefix);
}

export const findRedirect = (host: string, prefix: string) =>
  db.prepare('SELECT * FROM redirects WHERE host = ? AND path_prefix = ?').get(host, prefix) as RedirectRow | undefined;
export const wholeRedirect = (host: string) => findRedirect(host, '');
export const allRedirects = () =>
  db.prepare('SELECT * FROM redirects ORDER BY host, path_prefix').all() as RedirectRow[];

/** May the user see and change things on this host (it is theirs)? */
export function hostIsUsers(user: User, host: string): boolean {
  if (user.role === 'admin') return true;
  const own = (sql: string) => !!db.prepare(sql).get(host, user.id);
  return (
    own('SELECT 1 FROM apps WHERE domain = ? AND owner_id = ?') ||
    own('SELECT 1 FROM route_hosts WHERE domain = ? AND owner_id = ?') ||
    own(`SELECT 1 FROM redirects WHERE host = ? AND path_prefix = '' AND owner_id = ?`) ||
    own('SELECT 1 FROM app_domains d JOIN apps a ON a.id = d.app_id WHERE d.domain = ? AND a.owner_id = ?') ||
    own(
      'SELECT 1 FROM resource_redirects r LEFT JOIN projects p ON p.id = r.project_id LEFT JOIN services s ON s.id = r.service_id WHERE r.domain = ? AND COALESCE(p.owner_id, s.owner_id) = ?',
    )
  );
}

export const canSee = (user: User, r: RedirectRow) =>
  user.role === 'admin' || r.owner_id === user.id || hostIsUsers(user, r.host);

const notHere = (host: string) =>
  new HttpError(
    400,
    `${host} adresine yol yönlendirmesi eklenemez: yalnızca bir uygulamanın ana adresine, yalnızca yollardan oluşan bir adrese ya da yönlendirilen bir adrese eklenebilir.`,
  );

/** Where a path redirect on this host is served; newHost: nothing uses the host yet. */
function pathHost(user: User, host: string): { server: number | null; newHost: boolean } {
  const app = db.prepare('SELECT * FROM apps WHERE domain = ?').get(host) as App | undefined;
  if (app) {
    if (!canAccessApp(user, app)) throw notHere(host);
    return { server: app.server_id ?? null, newHost: false };
  }
  const rh = R.routeHost(host);
  if (rh) {
    if (!R.canUseRouteHost(user, rh)) throw notHere(host);
    return { server: rh.server_id ?? null, newHost: false };
  }
  const whole = wholeRedirect(host);
  if (whole) {
    if (!canSee(user, whole)) throw notHere(host);
    return { server: whole.server_id ?? null, newHost: false };
  }
  const red = db
    .prepare('SELECT a.* FROM app_domains d JOIN apps a ON a.id = d.app_id WHERE d.domain = ?')
    .get(host) as App | undefined;
  if (red) {
    if (!canAccessApp(user, red)) throw notHere(host);
    return { server: red.server_id ?? null, newHost: false };
  }
  const rr = db
    .prepare(
      'SELECT COALESCE(p.owner_id, s.owner_id) AS owner_id, COALESCE(p.server_id, s.server_id) AS server_id FROM resource_redirects r LEFT JOIN projects p ON p.id = r.project_id LEFT JOIN services s ON s.id = r.service_id WHERE r.domain = ?',
    )
    .get(host) as { owner_id: number | null; server_id: number | null } | undefined;
  if (rr) {
    if (user.role !== 'admin' && rr.owner_id !== user.id) throw notHere(host);
    return { server: rr.server_id ?? null, newHost: false };
  }
  // A Supabase project's or a web service's address: the whole host is theirs.
  if (domainTaken(host)) throw notHere(host);
  return { server: null, newHost: true };
}

async function sync() {
  const { syncProxy } = await import('./projects.ts');
  await syncProxy().catch((e) => console.error(`proxy sync failed: ${(e as Error).message}`));
}

export type RedirectInput = { url?: unknown; permanent?: unknown; keepPath?: unknown; server?: unknown };

const describe = (r: { target_url: string; status: number }) =>
  `${r.target_url} (${r.status === 301 ? 'kalıcı' : 'geçici'})`;

/** Adds a redirect for a host (path null) or a host + path prefix. */
export async function addRedirect(
  user: User,
  host: string,
  prefix: string | null,
  input: RedirectInput,
): Promise<{ row: RedirectRow; message: string }> {
  // The rest of the path is kept by default when a whole host moves, not for one page.
  const keep = input.keepPath === undefined || input.keepPath === null ? !prefix : input.keepPath === true;
  const url = parseUrl(input.url, keep);
  const status = input.permanent === false ? 302 : 301;
  if (loops(host, prefix ?? '', url)) throw new HttpError(400, 'Adres kendisine yönlendirilemez (sonsuz döngü olur).');
  const text = `${host}${prefix ?? ''}`;
  let server: number | null;
  if (!prefix) {
    checkDomain(host);
    server = quota.serverFor(user.id, input.server);
    await quota.enforce(user, user.id, { kind: 'app', slug: '', domains: [host], server });
  } else {
    const route = R.findRoute(host, prefix);
    if (route) {
      const a = db.prepare('SELECT slug FROM apps WHERE id = ?').get(route.app_id) as { slug: string } | undefined;
      throw new HttpError(409, `${text} yolunu zaten "${a?.slug ?? '?'}" uygulaması karşılıyor.`);
    }
    if (findRedirect(host, prefix)) throw new HttpError(409, `${text} zaten bir yönlendirme.`);
    const n = (
      db.prepare(`SELECT COUNT(*) AS n FROM redirects WHERE host = ? AND path_prefix != ''`).get(host) as { n: number }
    ).n;
    if (n >= MAX_PER_HOST) throw new HttpError(400, `Bir adreste en fazla ${MAX_PER_HOST} yol yönlendirmesi olabilir.`);
    const h = pathHost(user, host);
    server = h.server;
    if (h.newHost) {
      checkDomain(host);
      server = quota.serverFor(user.id, input.server);
      await quota.enforce(user, user.id, { kind: 'app', slug: '', domains: [host], server });
    }
    db.exec('BEGIN');
    try {
      if (h.newHost)
        db.prepare('INSERT INTO route_hosts (domain, server_id, owner_id) VALUES (?, ?, ?)').run(host, server, user.id);
      db.prepare(
        'INSERT INTO redirects (host, path_prefix, target_url, status, keep_path, server_id, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(host, prefix, url, status, keep ? 1 : 0, server, user.id);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    audit(
      user.id,
      'domain.redirect.add',
      text,
      `-> ${url} ${status}${keep ? ' keep_path' : ''}${h.newHost ? ' (path-only host)' : ''}`,
    );
    await sync();
    const row = findRedirect(host, prefix)!;
    return {
      row,
      message: `${text} → ${describe(row)} yönlendirmesi eklendi.${h.newHost ? ` ${host} yalnızca yollardan oluşan yeni bir adres; kökü 404 döner.` : ''}`,
    };
  }
  db.prepare(
    'INSERT INTO redirects (host, path_prefix, target_url, status, keep_path, server_id, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(host, '', url, status, keep ? 1 : 0, server, user.id);
  audit(user.id, 'domain.redirect.add', text, `-> ${url} ${status}${keep ? ' keep_path' : ''}`);
  await sync();
  const row = wholeRedirect(host)!;
  return { row, message: `${text} → ${describe(row)} yönlendirmesi eklendi.` };
}

/** Changes the target, permanence or keep_path; what is not given stays. */
export async function updateRedirect(user: User, r: RedirectRow, input: RedirectInput): Promise<string> {
  const keep = input.keepPath === undefined || input.keepPath === null ? r.keep_path === 1 : input.keepPath === true;
  const url = parseUrl(
    input.url === undefined || input.url === null || input.url === '' ? r.target_url : input.url,
    keep,
  );
  const status =
    input.permanent === undefined || input.permanent === null ? r.status : input.permanent === false ? 302 : 301;
  if (loops(r.host, r.path_prefix, url))
    throw new HttpError(400, 'Adres kendisine yönlendirilemez (sonsuz döngü olur).');
  db.prepare('UPDATE redirects SET target_url = ?, status = ?, keep_path = ? WHERE id = ?').run(
    url,
    status,
    keep ? 1 : 0,
    r.id,
  );
  audit(
    user.id,
    'domain.redirect.update',
    `${r.host}${r.path_prefix}`,
    `-> ${url} ${status}${keep ? ' keep_path' : ''}`,
  );
  await sync();
  return `${r.host}${r.path_prefix} → ${describe({ target_url: url, status })}.`;
}

/** Removes it. The paths of a whole host that goes keep working: the host becomes path-only. */
export async function removeRedirect(user: User, r: RedirectRow): Promise<string> {
  const text = `${r.host}${r.path_prefix}`;
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM redirects WHERE id = ?').run(r.id);
    const rest =
      !r.path_prefix && db.prepare(`SELECT 1 FROM redirects WHERE host = ? AND path_prefix != ''`).get(r.host);
    if (rest)
      db.prepare('INSERT OR IGNORE INTO route_hosts (domain, server_id, owner_id) VALUES (?, ?, ?)').run(
        r.host,
        r.server_id,
        r.owner_id,
      );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  audit(user.id, 'domain.redirect.remove', text, r.target_url);
  await sync();
  return `${text} yönlendirmesi kaldırıldı.`;
}

/**
 * Before every proxy sync: a host with path redirects whose site went away
 * (its app was deleted or took another address, a redirect was removed)
 * stays as a path-only host, so the redirects keep working and the name is
 * not free for someone else while they exist.
 */
export function healHosts() {
  db.prepare(
    `INSERT OR IGNORE INTO route_hosts (domain, server_id, owner_id)
     SELECT r.host, r.server_id, r.owner_id FROM redirects r
     WHERE r.path_prefix != ''
       AND r.id = (SELECT MIN(id) FROM redirects x WHERE x.host = r.host AND x.path_prefix != '')
       AND NOT EXISTS (SELECT 1 FROM apps WHERE domain = r.host)
       AND NOT EXISTS (SELECT 1 FROM app_domains WHERE domain = r.host)
       AND NOT EXISTS (SELECT 1 FROM resource_redirects WHERE domain = r.host)
       AND NOT EXISTS (SELECT 1 FROM redirects w WHERE w.host = r.host AND w.path_prefix = '')
       AND NOT EXISTS (SELECT 1 FROM projects WHERE domain = r.host)
       AND NOT EXISTS (SELECT 1 FROM project_domains WHERE domain = r.host)
       AND NOT EXISTS (SELECT 1 FROM services WHERE domain = r.host)`,
  ).run();
}

/** The whole-host redirects as proxy sites, by server. */
export function hostSites(): { server: number | null; site: ProxySite }[] {
  return (db.prepare(`SELECT * FROM redirects WHERE path_prefix = '' ORDER BY host`).all() as RedirectRow[]).map(
    (r) => ({
      server: r.server_id ?? null,
      site: {
        domain: r.host,
        kind: 'redirect',
        to: { url: r.target_url, status: r.status, keepPath: r.keep_path === 1 },
      },
    }),
  );
}

/** Path redirects go on their host's site (an app, a path-only host, a redirect), wherever it is served. */
export function decorateSites(lists: Map<number | null, ProxySite[]>) {
  const rows = db
    .prepare(`SELECT * FROM redirects WHERE path_prefix != '' ORDER BY host, path_prefix`)
    .all() as RedirectRow[];
  if (!rows.length) return;
  const byDomain = new Map<string, ProxySite>();
  for (const sites of lists.values())
    for (const s of sites) if (['app', 'static', 'routes', 'redirect'].includes(s.kind)) byDomain.set(s.domain, s);
  for (const r of rows) {
    const site = byDomain.get(r.host);
    if (!site) continue;
    // A prefix an app route already serves wins (cannot happen through the API).
    if (site.routes?.some((x) => x.prefix === r.path_prefix)) continue;
    (site.redirects ??= []).push({
      prefix: r.path_prefix,
      url: r.target_url,
      status: r.status,
      keepPath: r.keep_path === 1,
    });
  }
}

/** Is a path redirect served right now (its host has a site)? For the list. */
export function hostServed(host: string): boolean {
  const app = db.prepare('SELECT live_deployment_id, active_port FROM apps WHERE domain = ?').get(host) as
    { live_deployment_id: number | null; active_port: number | null } | undefined;
  if (app) return !!app.live_deployment_id;
  return !!(
    R.routeHost(host) ??
    wholeRedirect(host) ??
    db
      .prepare('SELECT 1 FROM app_domains d JOIN apps a ON a.id = d.app_id WHERE d.domain = ? AND a.domain IS NOT NULL')
      .get(host) ??
    db.prepare('SELECT 1 FROM resource_redirects WHERE domain = ?').get(host)
  );
}
