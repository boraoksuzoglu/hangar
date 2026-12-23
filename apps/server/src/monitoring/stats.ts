// Project and app statistics: requests per minute (nginx access logs of
// Hangar's vhosts, collected by the agent) and, hourly, database and
// Storage sizes. Kept 30 days.

import { agent } from '../lib/agent.ts';
import { db, type Project } from '../lib/db.ts';
import { config } from '../lib/config.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { every } from '../lib/schedule.ts';

type Bucket = {
  key: string;
  ts: number;
  n: number;
  e4: number;
  e5: number;
  bytes: number;
  api: Record<string, number>;
};

// HANGAR_STATS_FORCE: collect in other proxy modes too (development).
const collecting = () => config.proxyMode === 'nginx' || config.statsForce;

async function collect() {
  if (!collecting()) return;
  const all = await (
    await import('../servers/nodes.ts')
  ).onEveryServer<{ buckets: Bucket[] }>('POST', '/stats/requests', {}, 60_000);
  const buckets = all.flatMap((x) => x.r.buckets);
  const get = db.prepare('SELECT api FROM request_stats WHERE key = ? AND ts = ?');
  const up = db.prepare(
    `INSERT INTO request_stats (key, ts, n, e4, e5, bytes, api) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key, ts) DO UPDATE SET n = n + excluded.n, e4 = e4 + excluded.e4, e5 = e5 + excluded.e5, bytes = bytes + excluded.bytes, api = excluded.api`,
  );
  for (const b of buckets) {
    const prev = get.get(b.key, b.ts) as { api: string } | undefined;
    const api = prev ? JSON.parse(prev.api) : {};
    for (const [k, v] of Object.entries(b.api)) api[k] = (api[k] ?? 0) + v;
    up.run(b.key, b.ts, b.n, b.e4, b.e5, b.bytes, JSON.stringify(api));
  }
}

async function sizes() {
  const ts = Math.floor(Date.now() / 3600_000) * 3600;
  for (const { slug } of db.prepare(`SELECT slug FROM projects WHERE status = 'running'`).all() as { slug: string }[]) {
    try {
      const s = await agent<{ db: number; storage: number }>('GET', `/projects/${slug}/sizes`, undefined, 180_000);
      db.prepare('INSERT OR REPLACE INTO size_stats (key, ts, db, storage) VALUES (?, ?, ?, ?)').run(
        `project-${slug}`,
        ts,
        s.db,
        s.storage,
      );
    } catch {}
  }
}

export function startStats() {
  let lastSizes = 0;
  // Sizes may take minutes per project: a tick never overlaps the previous one.
  every('stats', config.statsIntervalMs, async () => {
    await collect().catch((e) => log.error('stats', `${(e as Error).message}`));
    if (Date.now() - lastSizes > 3600_000) {
      lastSizes = Date.now();
      await sizes();
    }
    const old = Math.floor(Date.now() / 1000) - 30 * 86400;
    db.prepare('DELETE FROM request_stats WHERE ts < ?').run(old);
    db.prepare('DELETE FROM size_stats WHERE ts < ?').run(old);
  });
  // First sizes soon after start.
  setTimeout(() => {
    lastSizes = Date.now();
    sizes().catch((e) => log.error('stats', `sizes: ${(e as Error).message}`));
  }, 30_000).unref();
}

const RANGES: Record<string, { secs: number; step: number }> = {
  '24h': { secs: 86400, step: 900 },
  '7d': { secs: 7 * 86400, step: 3 * 3600 },
  '30d': { secs: 30 * 86400, step: 12 * 3600 },
};

export function statsFor(key: string, range: string) {
  const r = RANGES[range] ?? RANGES['24h'];
  const now = Math.floor(Date.now() / 1000);
  const from = Math.floor((now - r.secs) / r.step) * r.step;
  const rows = db
    .prepare(
      `SELECT CAST(ts / ? AS INTEGER) * ? AS t, sum(n) AS n, sum(e4) AS e4, sum(e5) AS e5, sum(bytes) AS bytes FROM request_stats WHERE key = ? AND ts >= ? GROUP BY t ORDER BY t`,
    )
    .all(r.step, r.step, key, from) as { t: number; n: number; e4: number; e5: number; bytes: number }[];
  const byT = new Map(rows.map((x) => [x.t, x]));
  const series = [];
  for (let t = from; t <= now; t += r.step) {
    const x = byT.get(t);
    series.push({ t, n: x?.n ?? 0, e4: x?.e4 ?? 0, e5: x?.e5 ?? 0, bytes: x?.bytes ?? 0 });
  }
  const api: Record<string, number> = {};
  for (const row of db.prepare('SELECT api FROM request_stats WHERE key = ? AND ts >= ?').all(key, from) as {
    api: string;
  }[])
    for (const [k, v] of Object.entries(JSON.parse(row.api) as Record<string, number>)) api[k] = (api[k] ?? 0) + v;
  const total = series.reduce(
    (a, x) => ({ n: a.n + x.n, e4: a.e4 + x.e4, e5: a.e5 + x.e5, bytes: a.bytes + x.bytes }),
    { n: 0, e4: 0, e5: 0, bytes: 0 },
  );
  const sizes = db
    .prepare('SELECT ts, db, storage FROM size_stats WHERE key = ? AND ts >= ? ORDER BY ts')
    .all(key, from) as { ts: number; db: number; storage: number }[];
  return {
    range: range in RANGES ? range : '24h',
    step: r.step,
    series,
    total,
    api,
    sizes,
    latestSize: sizes.at(-1) ?? null,
    collecting: collecting(),
  };
}

export const projectStats = (p: Project, range: string) => statsFor(`project-${p.slug}`, range);
export const appStats = (slug: string, range: string) => statsFor(`app-${slug}`, range);
