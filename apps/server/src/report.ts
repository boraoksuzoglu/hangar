// Weekly health report: one short message every Monday morning (servers,
// what runs where, backups, pending updates, problems, last week's deploys
// and 5xx). Local time: HANGAR_REPORT_TZ (default UTC) at
// HANGAR_REPORT_HOUR (default 9); checked every 15 minutes, sent once a day.

import { allSavings } from './savings.ts';
import { config } from './config.ts';
import { db, kvGet, kvSet } from './db.ts';
import { esc, notify, sendNow, wants } from './notify.ts';
import { backupSettings, backupStatus } from './backups.ts';
import { upgradesAvailable } from './upgrades.ts';
import { lastCheck } from './maintenance.ts';
import { appUpdates } from './appupdates.ts';
import { currentProblems, type Host } from './monitor.ts';
import { listMonitors } from './uptime.ts';
import { openIncidents } from './alerts.ts';

function validTz(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const envTz = process.env.HANGAR_REPORT_TZ ?? 'UTC';
if (!validTz(envTz)) console.error(`HANGAR_REPORT_TZ: unknown time zone "${envTz}", using UTC`);
export const REPORT_TZ = validTz(envTz) ? envTz : 'UTC';
const hourEnv = Number(process.env.HANGAR_REPORT_HOUR ?? 9);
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

const n = (x: number) => x.toLocaleString('tr-TR');
const pct = (x: number) => `%${Math.round(x)}`;
const gb = (b: number) => `${(b / 1024 ** 3).toFixed(0)} GB`;
const date = (d: Date, withTime = false) =>
  new Intl.DateTimeFormat('tr-TR', {
    timeZone: REPORT_TZ,
    day: 'numeric',
    month: 'short',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  }).format(d);
const sqlDate = (s: string) => new Date(`${s.replace(' ', 'T')}Z`);

export async function buildWeeklyReport(): Promise<string> {
  const nodes = await import('./nodes.ts');
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 86400_000);
  const out: string[] = [`📋 <b>Haftalık rapor</b> · ${date(weekAgo)} – ${date(now)}`];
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
  out.push('', `🖥 <b>Sunucular</b>`);
  for (const [id, name] of serverNames) {
    const h = hosts.get(id);
    const online = id === 0 || joined.find((s) => s.id === id)?.online;
    if (!h) {
      out.push(`• ${esc(name)}: 🔴 ${online ? 'yanıt vermedi' : 'bağlı değil'}`);
      warn.push(`${esc(name)} ${online ? 'yanıt vermedi' : 'panele bağlı değil'}`);
      continue;
    }
    const mem = (100 * h.memUsed) / h.memTotal;
    const disk = (100 * h.diskUsed) / h.diskTotal;
    const flag = disk >= 85 || mem >= 90 ? ' ⚠️' : '';
    out.push(
      `• ${esc(name)}: CPU ${pct(h.cpuPercent)} · RAM ${pct(mem)} · disk ${pct(disk)} (${gb(h.diskFree)} boş)${flag}`,
    );
    if (disk >= 85) warn.push(`${esc(name)}: disk ${pct(disk)} dolu`);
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
    return total ? `${label}: ${ok}/${total} ${state}${split}` : `${label}: yok`;
  };
  out.push(
    '',
    `📦 <b>Çalışanlar</b>`,
    line('Supabase', projects, 'çalışıyor'),
    line('Uygulama', apps, 'yayında'),
    line('Servis', svcs, 'çalışıyor'),
  );

  // Backups.
  out.push('', `💾 <b>Yedekler</b>`);
  const bs = await backupStatus();
  if (!bs.configured) {
    out.push(`⚠️ Yedek deposu ayarlı değil, yedek alınmıyor.`);
  } else {
    const w = one(
      `SELECT sum(status = 'ok') AS n, sum(status = 'error') AS r FROM backups WHERE started_at >= datetime('now', '-7 days')`,
    );
    out.push(`Son 7 gün: ${w.n ?? 0} başarılı${w.r ? `, <b>${w.r} hatalı</b>` : ''}`);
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
        `Son zamanlanmış yedek: ${date(sqlDate(last.at), true)} · ${run.r ? `❌ ${run.r} hata, ${run.n ?? 0} başarılı` : `✅ ${run.n ?? 0} başarılı`}`,
      );
      if (backupSettings().frequency !== 'off' && Date.now() - sqlDate(last.at).getTime() > 2 * 86400_000)
        warn.push('Son 2 günde zamanlanmış yedek alınmadı');
    } else out.push('Henüz zamanlanmış yedek yok.');
    const failed = db
      .prepare(
        `SELECT DISTINCT project_slug AS s FROM backups WHERE status = 'error' AND started_at >= datetime('now', '-7 days') LIMIT 4`,
      )
      .all() as { s: string }[];
    if (failed.length)
      out.push(
        `Hata veren: ${failed.map((f) => esc(f.s === '_hangar' ? 'Hangar kaydı' : f.s.replace(/^svc:/, 'servis '))).join(', ')}`,
      );
  }

  // Updates.
  const upd: string[] = [];
  const hangar = lastCheck();
  if (hangar?.available?.tag)
    upd.push(`Hangar: ${esc(hangar.available.version ?? '')} sürümü çıktı (şu an ${esc(hangar.current.version)})`);
  else if (hangar?.available) upd.push(`Hangar: ${hangar.totalCommits || hangar.behind.length} yeni değişiklik`);
  const sb = Object.entries(await upgradesAvailable()).filter(([, v]) => !v.upToDate && !v.blocked);
  if (sb.length)
    upd.push(
      `Supabase sürümü: ${sb.length} proje (${sb
        .slice(0, 4)
        .map(([s]) => esc(s))
        .join(', ')}${sb.length > 4 ? '…' : ''})`,
    );
  const base = Object.keys(appUpdates().apps);
  if (base.length)
    upd.push(
      `Temel imaj: ${base.length} uygulama (${base.slice(0, 4).map(esc).join(', ')}${base.length > 4 ? '…' : ''})`,
    );
  out.push('', `⬆️ <b>Güncellemeler</b>`, ...(upd.length ? upd : ['Bekleyen güncelleme yok.']));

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
  out.push('', `📈 <b>Geçen hafta</b>`, `Deploy: ${d.n}${d.r ? ` (${d.r} başarısız)` : ''}`);
  if (req.n)
    out.push(`İstek: ${n(req.n)} · 5xx: ${n(req.e5)} (%${((100 * req.e5) / req.n).toFixed(2).replace('.', ',')})`);
  if (top.length)
    out.push(
      `En çok 5xx: ${top.map((t) => `${esc(names.get(t.key) ?? t.key.replace(/^(app|project)-/, ''))} ${n(t.e5)}`).join(', ')}`,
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
      .map((m) => `Uptime: ${esc(m.name)} kapalı`),
    ...openIncidents().map(esc),
  ];
  out.push('', all.length ? `⚠️ <b>Dikkat</b>` : `✅ Açık sorun yok.`, ...all.slice(0, 8).map((x) => `• ${x}`));
  if (all.length > 8) out.push(`• … ve ${all.length - 8} tane daha`);

  // Components that run but were not used lately (suggestions only).
  const sv = allSavings();
  if (sv.projects.length)
    out.push(
      '',
      `💡 <b>Tasarruf önerisi</b> (~${sv.mb} MB)`,
      ...sv.projects
        .slice(0, 5)
        .map((x) => `• ${esc(x.name)}: ${x.savings.map((s) => s.label).join(', ')} kullanılmıyor`),
    );

  out.push('', esc(config.panelUrl));
  const html = out.join('\n');
  return html.length > 4000 ? `${html.slice(0, 3990)}…` : html;
}

/** "Şimdi gönder" in the panel: to every enabled channel that takes the weekly report. */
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
      console.error(`weekly report: ${(e as Error).message}`);
    } finally {
      busy = false;
    }
  };
  setInterval(() => void tick(), Number(process.env.HANGAR_REPORT_CHECK_MS ?? 15 * 60_000)).unref();
  setTimeout(() => void tick(), 120_000).unref();
}
