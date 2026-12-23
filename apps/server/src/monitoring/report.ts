// Weekly health report: one short message every Monday morning (servers,
// what runs where, backups, pending updates, problems, last week's deploys
// and 5xx). Local time: HANGAR_REPORT_TZ (default UTC) at
// HANGAR_REPORT_HOUR (default 9); checked every 15 minutes, sent once a day.

import { allSavings } from '../supabase/savings.ts';
import { config } from '../lib/config.ts';
import { db, kvGet, kvSet } from '../lib/db.ts';
import { esc, notify, sendNow, wants } from './notify.ts';
import { backupSettings, backupStatus } from '../backups/backups.ts';
import { upgradesAvailable } from '../supabase/upgrades.ts';
import { lastCheck } from '../system/maintenance.ts';
import { appUpdates } from '../apps/base-images.ts';
import { currentProblems, type Host } from './monitor.ts';
import { listMonitors } from './uptime.ts';
import { openIncidents } from './alerts.ts';
import { fixedT } from '../lib/i18n.ts';
import { notifyLocale } from '../lib/locale.ts';
import { log } from '../../../agent/src/lib/log.ts';

function validTz(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const envTz = config.reportTz;
if (!validTz(envTz)) log.error('report', `HANGAR_REPORT_TZ: unknown time zone "${envTz}", using UTC`);
export const REPORT_TZ = validTz(envTz) ? envTz : 'UTC';
const hourEnv = config.reportHour;
export const REPORT_HOUR = Number.isInteger(hourEnv) && hourEnv >= 0 && hourEnv <= 23 ? hourEnv : 9;

/** Weekday, date and hour of `d` in the report's time zone. */
export function localParts(d: Date, tz = REPORT_TZ) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: 'numeric',
      weekday: 'short',
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return { weekday: p.weekday as string, day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(0)} GB`;
const sqlDate = (s: string) => new Date(`${s.replace(' ', 'T')}Z`);

export async function buildWeeklyReport(): Promise<string> {
  const nodes = await import('../servers/nodes.ts');
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 86400_000);
  // In the notification language: words, numbers, percentages and dates.
  const loc = notifyLocale();
  const r = fixedT(loc);
  const n = (x: number) => x.toLocaleString(loc);
  const pct = (x: number, digits = 0) =>
    new Intl.NumberFormat(loc, {
      style: 'percent',
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(x / 100);
  const date = (d: Date, withTime = false) =>
    new Intl.DateTimeFormat(loc, {
      timeZone: REPORT_TZ,
      day: 'numeric',
      month: 'short',
      ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
    }).format(d);
  const out: string[] = [`📋 <b>${r('report:title')}</b> · ${date(weekAgo)} – ${date(now)}`];
  const warn: string[] = [];

  // Servers.
  const joined = nodes.listServers();
  const hosts = new Map(
    (await nodes.onEveryServer<Host>('GET', '/system/host', undefined, 20_000)).map((x) => [x.server ?? 0, x.r]),
  );
  const serverNames = new Map<number, string>([
    [0, nodes.mainLabel()],
    ...joined.map((s) => [s.id, s.name] as [number, string]),
  ]);
  out.push('', `🖥 <b>${r('report:servers')}</b>`);
  for (const [id, name] of serverNames) {
    const h = hosts.get(id);
    const online = id === 0 || joined.find((s) => s.id === id)?.online;
    if (!h) {
      out.push(`• ${esc(name)}: 🔴 ${r(online ? 'report:noAnswer' : 'report:notConnected')}`);
      warn.push(r(online ? 'report:warnNoAnswer' : 'report:warnNotConnected', { name: esc(name) }));
      continue;
    }
    const mem = (100 * h.memUsed) / h.memTotal;
    const disk = (100 * h.diskUsed) / h.diskTotal;
    const flag = disk >= 85 || mem >= 90 ? ' ⚠️' : '';
    out.push(
      `• ${esc(name)}: CPU ${pct(h.cpuPercent)} · RAM ${pct(mem)} · disk ${pct(disk)} (${r('report:free', { size: gb(h.diskFree) })})${flag}`,
    );
    if (disk >= 85) warn.push(r('report:warnDisk', { name: esc(name), pct: pct(disk) }));
    if (mem >= 90) warn.push(`${esc(name)}: RAM ${pct(mem)}`);
  }

  // What runs where.
  const one = (sql: string) => db.prepare(sql).get() as { n: number; r: number | null };
  const byServer = (sql: string) => db.prepare(sql).all() as { s: number | null; n: number; r: number | null }[];
  const projects = byServer(
    `SELECT server_id AS s, count(*) AS n, sum(status = 'running') AS r FROM projects GROUP BY server_id`,
  );
  const apps = byServer(`SELECT server_id AS s, count(*) AS n, sum(status = 'live') AS r FROM apps GROUP BY server_id`);
  const svcs = byServer(
    `SELECT server_id AS s, count(*) AS n, sum(status = 'running') AS r FROM services GROUP BY server_id`,
  );
  const line = (label: string, rows: typeof apps, state: string) => {
    const total = rows.reduce((a, x) => a + x.n, 0);
    const ok = rows.reduce((a, x) => a + (x.r ?? 0), 0);
    const split =
      joined.length && rows.length
        ? ` (${rows.map((x) => `${esc(serverNames.get(x.s ?? 0) ?? '?')}: ${x.n}`).join(', ')})`
        : '';
    return total ? `${r('report:line', { label, ok, total, state })}${split}` : r('report:lineNone', { label });
  };
  out.push(
    '',
    `📦 <b>${r('report:running')}</b>`,
    line(r('report:kind.supabase'), projects, r('report:state.running')),
    line(r('report:kind.apps'), apps, r('report:state.live')),
    line(r('report:kind.services'), svcs, r('report:state.running')),
  );

  // Backups.
  out.push('', `💾 <b>${r('report:backups')}</b>`);
  const bs = await backupStatus();
  if (!bs.configured) {
    out.push(`⚠️ ${r('report:backupsNotConfigured')}`);
  } else {
    const w = one(
      `SELECT sum(status = 'ok') AS n, sum(status = 'error') AS r FROM backups WHERE started_at >= datetime('now', '-7 days')`,
    );
    out.push(
      `${r('report:backupsWeek', { ok: w.n ?? 0 })}${w.r ? `, <b>${r('report:backupsWeekFailed', { count: w.r })}</b>` : ''}`,
    );
    // The last scheduled run: the nightly rows of the 3 hours up to the newest one.
    const last = db
      .prepare(`SELECT max(started_at) AS at FROM backups WHERE trigger = 'nightly' AND status != 'running'`)
      .get() as { at: string | null };
    if (last.at) {
      const run = db
        .prepare(
          `SELECT sum(status = 'ok') AS n, sum(status = 'error') AS r FROM backups WHERE trigger = 'nightly' AND started_at >= datetime(?, '-3 hours') AND started_at <= ?`,
        )
        .get(last.at, last.at) as { n: number | null; r: number | null };
      out.push(
        `${r('report:lastRun', { date: date(sqlDate(last.at), true) })} · ${run.r ? `❌ ${r('report:runFailed', { failed: run.r, ok: run.n ?? 0 })}` : `✅ ${r('report:runOk', { ok: run.n ?? 0 })}`}`,
      );
      if (backupSettings().frequency !== 'off' && Date.now() - sqlDate(last.at).getTime() > 2 * 86400_000)
        warn.push(r('report:warnNoRecentBackup'));
    } else out.push(r('report:noBackupYet'));
    const failed = db
      .prepare(
        `SELECT DISTINCT project_slug AS s FROM backups WHERE status = 'error' AND started_at >= datetime('now', '-7 days') LIMIT 4`,
      )
      .all() as { s: string }[];
    if (failed.length)
      out.push(
        r('report:failing', {
          list: failed
            .map((f) =>
              esc(
                f.s === '_hangar'
                  ? r('report:hangarRegistry')
                  : f.s.startsWith('svc:')
                    ? r('report:serviceName', { name: f.s.slice(4) })
                    : f.s.startsWith('app:')
                      ? r('report:appName', { name: f.s.slice(4) })
                      : f.s,
              ),
            )
            .join(', '),
        }),
      );
  }

  // Updates.
  const upd: string[] = [];
  const hangar = lastCheck();
  if (hangar?.available?.tag)
    upd.push(
      r('report:hangarRelease', { version: esc(hangar.available.version ?? ''), current: esc(hangar.current.version) }),
    );
  else if (hangar?.available)
    upd.push(r('report:hangarCommits', { count: hangar.totalCommits || hangar.behind.length }));
  const sb = Object.entries(await upgradesAvailable()).filter(([, v]) => !v.upToDate && !v.blocked);
  if (sb.length)
    upd.push(
      r('report:supabaseUpgrades', {
        count: sb.length,
        list: `${sb
          .slice(0, 4)
          .map(([s]) => esc(s))
          .join(', ')}${sb.length > 4 ? '…' : ''}`,
      }),
    );
  const base = Object.keys(appUpdates().apps);
  if (base.length)
    upd.push(
      r('report:baseImages', {
        count: base.length,
        list: `${base.slice(0, 4).map(esc).join(', ')}${base.length > 4 ? '…' : ''}`,
      }),
    );
  out.push('', `⬆️ <b>${r('report:updates')}</b>`, ...(upd.length ? upd : [r('report:noUpdates')]));

  // Last week.
  const d = one(
    `SELECT count(*) AS n, sum(status = 'failed') AS r FROM deployments WHERE created_at >= datetime('now', '-7 days')`,
  );
  const since = Math.floor(weekAgo.getTime() / 1000);
  const req = db
    .prepare(`SELECT coalesce(sum(n), 0) AS n, coalesce(sum(e5), 0) AS e5 FROM request_stats WHERE ts >= ?`)
    .get(since) as { n: number; e5: number };
  const top = db
    .prepare(
      `SELECT key, sum(e5) AS e5, sum(n) AS n FROM request_stats WHERE ts >= ? GROUP BY key HAVING sum(e5) > 0 ORDER BY sum(e5) DESC LIMIT 5`,
    )
    .all(since) as {
    key: string;
    e5: number;
    n: number;
  }[];
  const names = new Map<string, string>([
    ...(db.prepare('SELECT slug, name FROM apps').all() as { slug: string; name: string }[]).map(
      (a) => [`app-${a.slug}`, a.name] as [string, string],
    ),
    ...(db.prepare('SELECT slug, name FROM projects').all() as { slug: string; name: string }[]).map(
      (x) => [`project-${x.slug}`, x.name] as [string, string],
    ),
  ]);
  out.push(
    '',
    `📈 <b>${r('report:lastWeek')}</b>`,
    d.r ? r('report:deploysFailed', { count: d.n, failed: d.r }) : r('report:deploys', { count: d.n }),
  );
  if (req.n)
    out.push(r('report:requests', { requests: n(req.n), errors: n(req.e5), pct: pct((100 * req.e5) / req.n, 2) }));
  if (top.length)
    out.push(
      r('report:top5xx', {
        list: top.map((t) => `${esc(names.get(t.key) ?? t.key.replace(/^(app|project)-/, ''))} ${n(t.e5)}`).join(', '),
      }),
    );

  // Problems now.
  // (The monitor's reasons are already escaped; disconnected servers are listed above.)
  const all = [
    ...warn,
    ...currentProblems()
      .filter((x) => !x.key.startsWith('server:'))
      .map((x) => x.reason),
    ...listMonitors()
      .filter((m) => m.state === 'down')
      .map((m) => r('report:uptimeDown', { name: esc(m.name) })),
    ...openIncidents().map(esc),
  ];
  out.push(
    '',
    all.length ? `⚠️ <b>${r('report:attention')}</b>` : `✅ ${r('report:noProblems')}`,
    ...all.slice(0, 8).map((x) => `• ${x}`),
  );
  if (all.length > 8) out.push(`• ${r('report:more', { count: all.length - 8 })}`);

  // Components that run but were not used lately (suggestions only).
  const sv = allSavings();
  if (sv.projects.length)
    out.push(
      '',
      `💡 <b>${r('report:savings')}</b> (~${sv.mb} MB)`,
      ...sv.projects
        .slice(0, 5)
        .map(
          (x) => `• ${r('report:unused', { name: esc(x.name), components: x.savings.map((s) => s.label).join(', ') })}`,
        ),
    );

  out.push('', esc(config.panelUrl));
  const html = out.join('\n');
  return html.length > 4000 ? `${html.slice(0, 3990)}…` : html;
}

/** "Send now" in the panel: to every enabled channel that takes the weekly report. */
export async function sendWeeklyReport() {
  return sendNow('weekly_report', await buildWeeklyReport());
}

export function reportSchedule() {
  return { tz: REPORT_TZ, hour: REPORT_HOUR, lastSent: kvGet('weekly_report_day') ?? null };
}

export function startWeeklyReport() {
  let busy = false;
  const tick = async () => {
    const t = localParts(new Date());
    if (busy || t.weekday !== 'Mon' || t.hour < REPORT_HOUR || kvGet('weekly_report_day') === t.day) return;
    if (!wants('weekly_report')) return;
    busy = true;
    try {
      const html = await buildWeeklyReport();
      kvSet('weekly_report_day', t.day);
      notify('weekly_report', html, { key: t.day, everyMs: 0 });
    } catch (e) {
      log.error('report', `weekly report: ${(e as Error).message}`);
    } finally {
      busy = false;
    }
  };
  setInterval(() => void tick(), config.reportCheckMs).unref();
  setTimeout(() => void tick(), 120_000).unref();
}
