// Every minute: record host metrics (7 days kept), check that running
// projects and live apps are healthy, watch disk/RAM and certificates, and
// send notifications on changes.

import { config } from '../lib/config.ts';
import { db } from '../lib/db.ts';
import { esc, notify } from './notify.ts';
import { notifyLocale, notifyT } from '../lib/locale.ts';
import { proxyStatus } from '../supabase/projects.ts';
import { templates } from '../services/services.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { every } from '../lib/schedule.ts';
import { brokenVpns } from '../vpn/vpn.ts';

export type Host = {
  cpuPercent: number;
  cpus: number;
  memTotal: number;
  memUsed: number;
  memAvailable: number;
  swapTotal: number;
  swapUsed: number;
  load: number[];
  uptimeSeconds: number;
  diskTotal: number;
  diskUsed: number;
  diskFree: number;
};

// Always there: the database and the gateway. Auth, the Data API, Storage,
// imgproxy and Realtime run only when the project turned them on, and
// postgres-meta only while something uses it: checked when they exist.
const CORE_SERVICES = ['db', 'api-gw'];
const OPTIONAL_SERVICES = ['auth', 'rest', 'storage', 'imgproxy', 'realtime'];
const down = new Map<string, { since: number; reason: string; notified: boolean }>();
const highFor = new Map<number, { mem: number; disk: number }>(); // per server (0 = main)

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;
// "45%" / "%45": percent signs follow the notification language.
const pctText = (x: number) =>
  new Intl.NumberFormat(notifyLocale(), { style: 'percent', maximumFractionDigits: 0 }).format(x / 100);

/** CPU/RAM/disk over time; `server` 0 = the main one. */
export function history(hours: number, buckets: number, server = 0) {
  const since = Math.floor(Date.now() / 1000) - hours * 3600;
  const step = Math.max(60, Math.floor((hours * 3600) / buckets));
  const cols = `(ts / ?1) * ?1 AS t, avg(cpu) AS cpu, avg(100.0 * mem_used / mem_total) AS mem, max(100.0 * disk_used / disk_total) AS disk, avg(load1) AS load`;
  return (
    server
      ? db
          .prepare(`SELECT ${cols} FROM server_metrics WHERE ts >= ?2 AND server_id = ?3 GROUP BY t ORDER BY t`)
          .all(step, since, server)
      : db.prepare(`SELECT ${cols} FROM metrics WHERE ts >= ?2 GROUP BY t ORDER BY t`).all(step, since)
  ) as { t: number; cpu: number; mem: number; disk: number; load: number }[];
}

// Every server's host, every minute: stored for the charts, and RAM/disk
// alerts per server (only after 5 minutes above the line).
async function sample() {
  const nodes = await import('../servers/nodes.ts');
  const all = await nodes.onEveryServer<Host>('GET', '/system/host', undefined, 30_000);
  if (!all.some((x) => nodes.isHere(x.server))) throw new Error('agent unreachable');
  const now = Math.floor(Date.now() / 1000);
  for (const { server, r: h } of all) {
    const row = [now, h.cpuPercent, h.memUsed, h.memTotal, h.diskUsed, h.diskTotal, h.load[0]];
    if (server)
      db.prepare(
        'INSERT OR REPLACE INTO server_metrics (server_id, ts, cpu, mem_used, mem_total, disk_used, disk_total, load1) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(server, ...row);
    else
      db.prepare(
        'INSERT OR REPLACE INTO metrics (ts, cpu, mem_used, mem_total, disk_used, disk_total, load1) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(...row);
    const id = server ?? 0;
    const hi = highFor.get(id) ?? { mem: 0, disk: 0 };
    const memPct = (100 * h.memUsed) / h.memTotal;
    const diskPct = (100 * h.diskUsed) / h.diskTotal;
    hi.mem = memPct >= 90 ? hi.mem + 1 : 0;
    hi.disk = diskPct >= 85 ? hi.disk + 1 : 0;
    highFor.set(id, hi);
    const name = nodes.listServers().length ? ` · <b>${esc(nodes.serverName(server) ?? nodes.mainLabel())}</b>` : '';
    if (hi.mem >= 5)
      notify(
        'resources',
        `⚠️ <b>${notifyT('monitor:ramHigh', { pct: pctText(memPct) })}</b>${name} ${notifyT('monitor:ramHighText', { used: gb(h.memUsed), total: gb(h.memTotal) })}`,
        { key: `mem:${id}`, everyMs: 6 * 3600_000 },
      );
    if (hi.disk >= 5)
      notify(
        'resources',
        `⚠️ <b>${notifyT('monitor:diskFull', { pct: pctText(diskPct) })}</b> ${notifyT('monitor:diskFullText', { where: name, free: gb(h.diskFree) })}`,
        { key: `disk:${id}`, everyMs: 12 * 3600_000 },
      );
  }
  db.prepare('DELETE FROM metrics WHERE ts < ?').run(now - 7 * 86400);
  db.prepare('DELETE FROM server_metrics WHERE ts < ?').run(now - 7 * 86400);
}

async function watch() {
  type C = {
    name: string;
    state: string;
    health: string;
    project: string | null;
    service: string | null;
    app: string | null;
    svc?: string | null;
  };
  // Apps and services on joined servers run there.
  const { isHere, mainLabel, onEveryServer } = await import('../servers/nodes.ts');
  const all = await onEveryServer<{ containers: C[] }>('GET', '/containers', undefined, 30_000);
  if (!all.some((x) => isHere(x.server))) throw new Error('agent unreachable');
  const containers = all.flatMap((x) => x.r.containers.map((c) => ({ ...c, server: x.server })));
  // A joined server that is not connected: one problem for it, none for what runs there.
  const reached = new Set(all.map((x) => x.server ?? 0));
  const away = (server: number | null) => !isHere(server) && !reached.has(server ?? 0);

  const now = Date.now();
  const problems = new Map<string, string>();
  // The main server, while failover has the core run on another one.
  if (away(null)) problems.set('server:0', notifyT('monitor:serverNotConnected', { name: esc(mainLabel()) }));
  for (const s of (await import('../servers/nodes.ts')).listServers()) {
    if (s.lastSeen && !reached.has(s.id))
      problems.set(`server:${s.id}`, notifyT('monitor:serverNotConnected', { name: esc(s.name) }));
  }

  const projects = db.prepare(`SELECT slug, name, server_id FROM projects WHERE status = 'running'`).all() as {
    slug: string;
    name: string;
    server_id: number | null;
  }[];
  for (const p of projects) {
    if (away(p.server_id)) continue;
    const mine = containers.filter((c) => c.project === p.slug);
    const bad = [...CORE_SERVICES, ...OPTIONAL_SERVICES.filter((svc) => mine.some((x) => x.service === svc))]
      .map((svc) => {
        const c = mine.find((x) => x.service === svc);
        if (!c) return `${svc}: ${notifyT('monitor:missing')}`;
        if (c.state !== 'running') return `${svc}: ${c.state}`;
        if (c.health === 'unhealthy') return `${svc}: ${notifyT('monitor:unhealthy')}`;
        return null;
      })
      .filter(Boolean);
    if (bad.length)
      problems.set(
        `project:${p.slug}`,
        notifyT('monitor:project', { name: esc(p.name), problems: esc(bad.join(', ')) }),
      );
  }

  const apps = db
    .prepare(
      `SELECT a.slug, a.name, a.server_id, d.container FROM apps a JOIN deployments d ON d.id = a.live_deployment_id WHERE a.status = 'live' AND d.container IS NOT NULL`,
    )
    .all() as { slug: string; name: string; container: string }[];
  for (const a of apps) {
    if (away((a as { server_id?: number | null }).server_id ?? null)) continue;
    // On its own server: with failover the other one has a stopped copy of the same name.
    const c = containers.find(
      (x) => x.name === a.container && x.server === ((a as { server_id?: number | null }).server_id ?? null),
    );
    if (!c || c.state !== 'running')
      problems.set(
        `app:${a.slug}`,
        notifyT('monitor:app', { name: esc(a.name), problems: c ? esc(c.state) : notifyT('monitor:noContainer') }),
      );
  }

  const services = db
    .prepare(`SELECT slug, name, server_id, template FROM services WHERE status = 'running'`)
    .all() as { slug: string; name: string; server_id: number | null; template: string }[];
  // A ready-made web app (template category "app") is named as an app.
  const tpls = await templates().catch(() => []);
  for (const sv of services) {
    if (away(sv.server_id)) continue;
    // On its own server: with failover the other one has a copy of the same name.
    const mine = containers.filter((c) => c.svc === sv.slug && c.server === (sv.server_id ?? null));
    const bad = mine
      .filter((c) => c.state !== 'running' || c.health === 'unhealthy')
      .map((c) => `${c.service}: ${c.state !== 'running' ? c.state : notifyT('monitor:unhealthy')}`);
    if (!mine.length) bad.push(notifyT('monitor:noContainer'));
    const what = tpls.find((t) => t.id === sv.template)?.category === 'app' ? 'monitor:app' : 'monitor:service';
    if (bad.length)
      problems.set(`service:${sv.slug}`, notifyT(what, { name: esc(sv.name), problems: esc(bad.join(', ')) }));
  }

  // WireGuard: its keeper asks the servers every minute.
  const several = (await import('../servers/nodes.ts')).listServers().length > 0;
  for (const v of brokenVpns())
    problems.set(`vpn:${v.id}`, notifyT('monitor:vpn', { where: several ? ` (<b>${esc(v.server)}</b>)` : '' }));

  // Two checks in a row before telling anyone (restarts during deploys).
  for (const [key, reason] of problems) {
    const d = down.get(key) ?? { since: now, reason, notified: false };
    d.reason = reason;
    down.set(key, d);
    if (!d.notified && now - d.since >= 90_000) {
      d.notified = true;
      // Joined servers: watch.ts tells (own grace period, own event).
      if (!key.startsWith('server:')) notify('down', `🔴 ${reason}\n${esc(config.panelUrl)}`, { key, everyMs: 0 });
    }
  }
  for (const [key, d] of down) {
    if (problems.has(key)) continue;
    down.delete(key);
    if (d.notified && !key.startsWith('server:'))
      notify('down', `🟢 ${notifyT('monitor:recovered', { what: d.reason.split(':')[0] })}`, {
        key: `${key}:up`,
        everyMs: 0,
      });
  }

  // Certificates / addresses.
  const proxy = await proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>);
  for (const [domain, st] of Object.entries(proxy))
    if (st.state === 'error')
      notify(
        'certificate',
        {
          title: notifyT('domains:problem', { domain }),
          text: st.message.slice(0, 300),
          severity: 'warn',
          icon: '⚠️',
          link: `${config.panelUrl}/domains`,
          fields: [{ name: notifyT('domains:address'), value: domain }],
        },
        { key: domain, everyMs: 12 * 3600_000 },
      );
}

export function currentProblems() {
  return [...down.entries()].map(([key, d]) => ({
    key,
    reason: d.reason.replace(/<[^>]+>/g, ''),
    since: new Date(d.since).toISOString(),
  }));
}

export function startMonitor() {
  const tick = async () => {
    await sample().catch((e) => log.error('metrics', `${(e as Error).message}`));
    await watch().catch((e) => log.error('watch', `${(e as Error).message}`));
  };
  every('monitor', 60_000, tick, { firstAfter: 5_000 });
}
