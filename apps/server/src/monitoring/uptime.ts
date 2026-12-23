// Uptime monitoring: HTTP(S) checks of any URL (the projects', apps' and
// services' addresses, or anything else) from this server, every minute by
// default; two failures in a row = down (notification), first success =
// up again. A public status page shows the monitors marked public.
//
// The check goes out through public DNS and back in (Cloudflare, nginx, the
// certificate), so it sees what visitors see - except when the whole server
// is down; for that, an outside check of the status page itself helps.

import * as nodes from '../servers/nodes.ts';
import { audit, db, type User, kvGet, kvSet } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { notify } from './notify.ts';
import { notifyT } from '../lib/locale.ts';
import { config } from '../lib/config.ts';
import { BlockedUrlError, checkUrl } from '../../../agent/src/lib/net-guard.ts';
import { probe as agentProbe, uptimeAllow } from '../../../agent/src/servers/uptime.ts';
import { heldBack, inRehearsal } from '../backups/rehearsal.ts';

export type Monitor = {
  id: number;
  name: string;
  url: string;
  interval_s: number;
  keyword: string;
  public: number;
  target: string;
  state: 'unknown' | 'up' | 'down' | 'partial'; // partial: reached from some servers, not all
  fails: number;
  last_check: number | null;
  last_ms: number | null;
  last_error: string;
  since: number | null;
};

// Joined servers keep a copy of the list (they check it while the main server is gone).
const changed = () => void import('../servers/watch.ts').then((w) => w.pushAlertSettings()).catch(() => {});

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

function validated(input: Record<string, unknown>) {
  const url = str(input.url);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new HttpError(400, 'UPTIME_URL_INVALID');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw new HttpError(400, 'UPTIME_URL_SCHEME');
  // Local and private addresses are refused here already (the probe checks the resolved address too).
  try {
    checkUrl(u.toString(), { allow: uptimeAllow(config.uptimeAllowPrivate) });
  } catch (e) {
    if (e instanceof BlockedUrlError) {
      if (e.reason === 'dns') throw new HttpError(400, 'UPTIME_URL_DNS');
      if (e.reason === 'port') throw new HttpError(400, 'UPTIME_URL_PORT_NOT_ALLOWED');
      if (e.reason === 'credentials') throw new HttpError(400, 'URL_CREDENTIALS_NOT_ALLOWED');
      if (e.reason === 'invalid' || e.reason === 'scheme') throw new HttpError(400, 'UPTIME_URL_SCHEME');
      throw new HttpError(400, 'UPTIME_URL_LOCAL_BLOCKED');
    }
    throw e;
  }
  const name = str(input.name) || u.host;
  if (name.length > 60) throw new HttpError(400, 'NAME_TOO_LONG', { max: 60 });
  const interval = Number(input.interval ?? 60);
  if (![30, 60, 120, 300, 600].includes(interval)) throw new HttpError(400, 'UPTIME_INTERVAL_INVALID');
  const keyword = str(input.keyword).slice(0, 100);
  // Private unless asked: the public status page shows only what was chosen for it.
  return {
    name,
    url: u.toString(),
    interval,
    keyword,
    public: input.public === true || input.public === 1,
    target: str(input.target).slice(0, 80),
  };
}

export function listMonitors(): Monitor[] {
  return db.prepare('SELECT * FROM monitors ORDER BY name').all() as Monitor[];
}

export function createMonitor(user: User, input: Record<string, unknown>) {
  const v = validated(input);
  if (db.prepare('SELECT 1 FROM monitors WHERE url = ?').get(v.url)) throw new HttpError(409, 'UPTIME_URL_EXISTS');
  const id = Number(
    db
      .prepare('INSERT INTO monitors (name, url, interval_s, keyword, public, target) VALUES (?, ?, ?, ?, ?, ?)')
      .run(v.name, v.url, v.interval, v.keyword, v.public ? 1 : 0, v.target).lastInsertRowid,
  );
  audit(user.id, 'uptime.create', v.url);
  changed();
  void check(getMonitor(id)!);
  return getMonitor(id)!;
}

export function getMonitor(id: number) {
  return db.prepare('SELECT * FROM monitors WHERE id = ?').get(id) as Monitor | undefined;
}

export function updateMonitor(user: User, id: number, input: Record<string, unknown>) {
  const m = getMonitor(id);
  if (!m) throw new HttpError(404, 'UPTIME_MONITOR_NOT_FOUND');
  const v = validated({ ...m, interval: m.interval_s, public: !!m.public, ...input });
  db.prepare('UPDATE monitors SET name = ?, url = ?, interval_s = ?, keyword = ?, public = ? WHERE id = ?').run(
    v.name,
    v.url,
    v.interval,
    v.keyword,
    v.public ? 1 : 0,
    id,
  );
  audit(user.id, 'uptime.update', v.url);
  changed();
  return getMonitor(id)!;
}

export function deleteMonitor(user: User, id: number) {
  const m = getMonitor(id);
  if (!m) throw new HttpError(404, 'UPTIME_MONITOR_NOT_FOUND');
  db.prepare('DELETE FROM monitors WHERE id = ?').run(id);
  audit(user.id, 'uptime.delete', m.url);
  changed();
}

// ---- automatic monitors (optional, off by default) ----
// When on, every new Supabase project, app (first live deploy) and web
// service gets a private monitor of its address.

export const autoWatchOn = () => kvGet('uptime.auto') === '1';
export function setAutoWatch(user: User, on: boolean) {
  kvSet('uptime.auto', on ? '1' : '0');
  audit(user.id, 'uptime.auto', '', on ? 'on' : 'off');
}

/** Adds a private monitor for `target` (project:<slug>, app:<slug>, service:<slug>) if automatic monitors are on. */
export function autoWatch(target: string) {
  if (!autoWatchOn() || db.prepare('SELECT 1 FROM monitors WHERE target = ?').get(target)) return;
  const s = suggestions().find((x) => x.target === target);
  if (!s || db.prepare('SELECT 1 FROM monitors WHERE url = ?').get(s.url)) return;
  const id = Number(
    db
      .prepare("INSERT INTO monitors (name, url, interval_s, keyword, public, target) VALUES (?, ?, 60, '', 0, ?)")
      .run(s.name, s.url, s.target).lastInsertRowid,
  );
  changed();
  void check(getMonitor(id)!).catch(() => {});
}

// Addresses Hangar knows and does not watch yet.
export function suggestions() {
  const watched = new Set(listMonitors().map((m) => new URL(m.url).host));
  return addresses().filter((x) => !watched.has(new URL(x.url).host));
}

/**
 * Monitors tied to a project, app or service follow its address: after a
 * domain change the host is switched (the path the user chose is kept).
 */
export function followAddresses() {
  const now = new Map(addresses().map((x) => [x.target, new URL(x.url).host]));
  let n = 0;
  for (const m of listMonitors()) {
    const host = m.target ? now.get(m.target) : undefined;
    if (!host) continue;
    const u = new URL(m.url);
    if (u.host === host) continue;
    u.host = host;
    db.prepare('UPDATE monitors SET url = ? WHERE id = ?').run(u.toString(), m.id);
    n++;
  }
  if (n) changed();
}

// Every address Hangar serves, with the resource it belongs to.
function addresses() {
  const out: { name: string; url: string; target: string }[] = [];
  for (const p of db
    .prepare(
      `SELECT slug, name, domain, components FROM projects WHERE domain IS NOT NULL AND status IN ('running', 'stopped')`,
    )
    .all() as {
    slug: string;
    name: string;
    domain: string;
    components: string | null;
  }[]) {
    // A health URL of a component the project runs (401 without a key counts as up).
    const c = p.components ? (JSON.parse(p.components) as Record<string, boolean>) : { auth: true };
    const path = c.auth ? '/auth/v1/health' : c.rest ? '/rest/v1/' : null;
    if (path) out.push({ name: p.name, url: `https://${p.domain}${path}`, target: `project:${p.slug}` });
  }
  for (const a of db
    .prepare(
      `SELECT slug, name, domain, health_path FROM apps WHERE domain IS NOT NULL AND live_deployment_id IS NOT NULL`,
    )
    .all() as {
    slug: string;
    name: string;
    domain: string;
    health_path: string;
  }[])
    out.push({ name: a.name, url: `https://${a.domain}${a.health_path || '/'}`, target: `app:${a.slug}` });
  for (const s of db
    .prepare(`SELECT slug, name, domain FROM services WHERE domain IS NOT NULL AND status = 'running'`)
    .all() as { slug: string; name: string; domain: string }[])
    out.push({ name: s.name, url: `https://${s.domain}/`, target: `service:${s.slug}` });
  return out;
}

// From this (the main) server: the agent's probe (public addresses only,
// checked and pinned; HANGAR_UPTIME_ALLOW_PRIVATE is the opt-in).
const probe = (m: Monitor): Promise<Probe> => agentProbe({ url: m.url, keyword: m.keyword });
type Probe = { ok: boolean; ms: number; code: number | null; error: string };

// Every server checks (the main one here, joined ones through their agent).
// The address is down only when no server reaches it: one server's network
// trouble is not an outage. Reached from some and not from others = partial,
// reported only when it lasts (PARTIAL_AFTER checks in a row).
const PARTIAL_AFTER = 3;
const partialRuns = new Map<number, number>();

async function probeEverywhere(m: Monitor) {
  const servers = nodes.listServers().filter((s) => s.online);
  const remote = await Promise.all(
    servers.map(
      (s) =>
        nodes
          .agentOn<Probe>(s.id, 'POST', '/uptime/probe', { url: m.url, keyword: m.keyword }, 25_000)
          .then((r) => ({ loc: s.id, name: s.name, ...r }))
          .catch(() => null), // the server could not be asked: it does not vote
    ),
  );
  return [
    { loc: 0, name: nodes.mainLabel(), ...(await probe(m)) },
    ...remote.filter((x): x is NonNullable<typeof x> => x !== null),
  ];
}

async function check(m: Monitor) {
  const all = await probeEverywhere(m);
  // Deleted while it was being checked (e.g. with its app): nothing to record.
  if (!db.prepare('SELECT 1 FROM monitors WHERE id = ?').get(m.id)) return;
  const now = Math.floor(Date.now() / 1000);
  const up = all.filter((r) => r.ok);
  const okAny = up.length > 0;
  const okAll = up.length === all.length;
  const keep = db.prepare(
    'INSERT OR REPLACE INTO monitor_locations (monitor_id, loc, ts, ok, ms, code, error) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const r of all) keep.run(m.id, r.loc, now, r.ok ? 1 : 0, r.ms, r.code, r.error);
  // The time series: reached at all (visitors could use it), fastest answer.
  const best = okAny ? up.reduce((a, b) => (b.ms < a.ms ? b : a)) : all[0];
  db.prepare('INSERT OR REPLACE INTO monitor_samples (monitor_id, ts, ok, ms, code) VALUES (?, ?, ?, ?, ?)').run(
    m.id,
    now,
    okAny ? 1 : 0,
    best.ms,
    best.code,
  );
  const where = (list: typeof all) => list.map((r) => `${r.name}: ${r.error || 'ok'}`).join(' · ');
  const many = all.length > 1;
  const fails = okAny ? 0 : m.fails + 1;
  let state = m.state;
  let since = m.since;
  if (okAny) {
    const runs = okAll ? 0 : (partialRuns.get(m.id) ?? 0) + 1;
    partialRuns.set(m.id, runs);
    const next = okAll || runs < PARTIAL_AFTER ? (m.state === 'partial' && !okAll ? 'partial' : 'up') : 'partial';
    if (m.state === 'down')
      notify(
        'down',
        `🟢 ${notifyT('monitor:uptimeUp', { name: esc(m.name), minutes: Math.round((now - (m.since ?? now)) / 60) })}\n${esc(m.url)}`,
        { key: `uptime:${m.id}:up`, everyMs: 0 },
      );
    else if (next === 'partial' && m.state !== 'partial')
      notify(
        'down',
        `🟠 ${notifyT('monitor:uptimePartial', { name: esc(m.name) })}\n${esc(where(all))}\n${esc(m.url)}`,
        {
          key: `uptime:${m.id}:partial`,
          everyMs: 0,
        },
      );
    else if (next === 'up' && m.state === 'partial')
      notify('down', `🟢 ${notifyT('monitor:uptimeWhole', { name: esc(m.name) })}\n${esc(m.url)}`, {
        key: `uptime:${m.id}:whole`,
        everyMs: 0,
      });
    if (next !== m.state) since = now;
    state = next;
  } else if (fails >= 2 && m.state !== 'down') {
    partialRuns.delete(m.id);
    notify(
      'down',
      `🔴 ${notifyT(many ? 'monitor:uptimeDownEverywhere' : 'monitor:uptimeDown', { name: esc(m.name), error: esc(many ? where(all) : all[0].error) })}\n${esc(m.url)}`,
      { key: `uptime:${m.id}`, everyMs: 0 },
    );
    state = 'down';
    since = now;
  }
  const errText = okAll ? '' : many ? where(all.filter((r) => !r.ok)) : all[0].error;
  db.prepare(
    'UPDATE monitors SET state = ?, fails = ?, last_check = ?, last_ms = ?, last_error = ?, since = ? WHERE id = ?',
  ).run(state, fails, now, best.ms, errText.slice(0, 500), since, m.id);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

let busy = false;
export function startUptime() {
  setInterval(async () => {
    if (busy) return;
    if (inRehearsal()) return heldBack('uptime checks');
    busy = true;
    try {
      const now = Math.floor(Date.now() / 1000);
      const due = listMonitors().filter((m) => !m.last_check || now - m.last_check >= m.interval_s - 5);
      // A few at a time.
      for (let i = 0; i < due.length; i += 8)
        await Promise.all(due.slice(i, i + 8).map((m) => check(m).catch(() => {})));
      db.prepare('DELETE FROM monitor_samples WHERE ts < ?').run(now - 90 * 86400);
    } finally {
      busy = false;
    }
  }, 30_000).unref();
}

// Per day for 90 days: share of successful checks; and the last 24 hours.
function history(id: number) {
  const since = Math.floor(Date.now() / 1000) - 90 * 86400;
  const days = db
    .prepare(
      `SELECT date(ts, 'unixepoch') AS day, count(*) AS n, sum(ok) AS ok, avg(ms) AS ms FROM monitor_samples WHERE monitor_id = ? AND ts >= ? GROUP BY day ORDER BY day`,
    )
    .all(id, since) as { day: string; n: number; ok: number; ms: number }[];
  const total = days.reduce((a, d) => a + d.n, 0);
  const ok = days.reduce((a, d) => a + d.ok, 0);
  const last24 = db
    .prepare(
      `SELECT (ts / 900) * 900 AS t, avg(ms) AS ms, min(ok) AS ok FROM monitor_samples WHERE monitor_id = ? AND ts >= ? GROUP BY t ORDER BY t`,
    )
    .all(id, Math.floor(Date.now() / 1000) - 86400) as { t: number; ms: number; ok: number }[];
  return {
    days: days.map((d) => ({ day: d.day, uptime: d.ok / d.n, ms: Math.round(d.ms) })),
    uptime90: total ? ok / total : null,
    last24,
  };
}

export function monitorsView() {
  const names = new Map<number, string>([
    [0, nodes.mainLabel()],
    ...nodes.listServers().map((s) => [s.id, s.name] as [number, string]),
  ]);
  const locs = db.prepare(
    'SELECT loc, ts, ok, ms, code, error FROM monitor_locations WHERE monitor_id = ? ORDER BY loc',
  );
  return listMonitors().map((m) => ({
    ...m,
    ...history(m.id),
    locations: (
      locs.all(m.id) as { loc: number; ts: number; ok: number; ms: number | null; code: number | null; error: string }[]
    )
      .filter((l) => names.has(l.loc))
      .map((l) => ({ ...l, ok: !!l.ok, server: names.get(l.loc)! })),
  }));
}

/** For joined servers: what to keep checking while the main server is gone. */
export function standbyList() {
  const onMain: string[] = [];
  const monitors: { id: number; name: string; url: string; keyword: string }[] = [];
  for (const m of listMonitors()) {
    const [kind, slug] = m.target.split(':');
    const table = kind === 'app' ? 'apps' : kind === 'service' ? 'services' : kind === 'project' ? 'projects' : null;
    const r =
      table && slug
        ? (db.prepare(`SELECT server_id FROM ${table} WHERE slug = ?`).get(slug) as
            { server_id: number | null } | undefined)
        : undefined;
    if (r && !r.server_id) onMain.push(m.name);
    else monitors.push({ id: m.id, name: m.name, url: m.url, keyword: m.keyword });
  }
  return { monitors, onMain };
}

// The public status page: names, states and history; no URLs or errors.
export function publicStatus() {
  const list = listMonitors().filter((m) => m.public);
  if (!list.length) return null; // nothing chosen for the public page: it is closed
  const items = list.map((m) => {
    const h = history(m.id);
    // Partial (some of our servers could not reach it) is still up for visitors.
    return {
      name: m.name,
      state: m.state === 'partial' ? 'up' : m.state,
      since: m.since,
      uptime90: h.uptime90,
      days: h.days.map((d) => ({ day: d.day, uptime: d.uptime })),
    };
  });
  const down = items.filter((i) => i.state === 'down').length;
  const unknown = items.filter((i) => i.state === 'unknown').length;
  const overall = down ? (down === items.length ? 'down' : 'partial') : unknown ? 'checking' : 'ok';
  return { title: config.orgName, overall, items, updatedAt: new Date().toISOString() };
}
