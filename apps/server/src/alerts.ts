// Error alarms for apps and Supabase projects:
// - 5xx spike: from the per-minute request statistics (every server's proxy
//   log), the last 5 minutes against the hour before.
// - Error flood: error-looking lines in the last 5 minutes of a live app's
//   container log.
// One message per incident and one when it calms down (no repeats while it
// lasts). Everything runs on the main server; joined servers are only asked
// for logs, and a disconnected one is skipped.

import { agent } from './agent.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { esc, notify, wants } from './notify.ts';
import { notifyLocale, notifyT } from './locale.ts';

// 5xx spike. A spike needs all three: enough errors (no alarm for 3 failed
// requests on a quiet site), a real share of the traffic, and well above the
// app's own usual rate (an app that always answers some 5xx stays quiet
// until it gets clearly worse). It is over when errors or the rate drop
// below the "calm" line (lower than the alarm line, so it does not flap).
export const SPIKE = {
  windowMin: 5, // last 5 minutes, the current (partial) minute included
  baselineMin: 60, // the hour before the window
  minErrors: 10,
  minRate: 0.1, // 10 % of requests
  baselineFactor: 3, // and at least 3x the rate of the hour before
  baselineMinRequests: 50, // fewer requests than this before: no usable baseline (rate 0)
  calmErrors: 5,
  calmRate: 0.05,
  cooldownMs: 30 * 60_000, // a new incident on the same key within 30 min is not told again
};

// Error flood in logs.
export const LOGS = {
  lines: 500, // tail read per app per check (lower bound if it logs more)
  windowMin: 5,
  minLines: 20,
  calmLines: 5,
  samples: 3,
};

// "error" / "exception" also at the end of a word (TypeError, NullPointerException), not "errors".
const ERROR_LINE = /(error|exception)\b|\b(fatal|unhandled|panic|traceback)\b|\bERR!/i;
// Lines that mention errors without being one ("0 errors", info-level JSON logs).
const NOISE =
  /\b(no|0|zero|without) errors?\b|\berrors?\s*[=:]\s*0\b|"level"\s*:\s*"(info|debug|trace)"|\blevel=(info|debug|trace)\b|^\s*\[?(info|debug)\]?\s/i;

type Incident = { since: number; told: boolean };
const spikes = new Map<string, Incident>();
const floods = new Map<string, Incident>();
const lastTold = new Map<string, number>();

const pct = (x: number) =>
  new Intl.NumberFormat(notifyLocale(), { style: 'percent', maximumFractionDigits: x < 0.1 ? 1 : 0 }).format(x);

async function serverLabel(id: number | null | undefined) {
  if (!id) return '';
  const name = (await import('./nodes.ts')).serverName(id);
  return name ? notifyT('monitor:onServer', { name: esc(name) }) : '';
}

/** Opens or closes an incident; returns 'open' / 'close' when a message should go out. */
function step(map: Map<string, Incident>, key: string, bad: boolean, calm: boolean): 'open' | 'close' | null {
  const cur = map.get(key);
  if (!cur && bad) {
    const now = Date.now();
    const told = now - (lastTold.get(key) ?? 0) >= SPIKE.cooldownMs;
    if (told) lastTold.set(key, now);
    map.set(key, { since: now, told });
    return told ? 'open' : null;
  }
  if (cur && calm) {
    map.delete(key);
    return cur.told ? 'close' : null;
  }
  return null;
}

type Target = { key: string; name: string; kind: 'app' | 'project'; slug: string; server: number | null };

function targets(): Target[] {
  const apps = db.prepare(`SELECT slug, name, server_id FROM apps`).all() as {
    slug: string;
    name: string;
    server_id: number | null;
  }[];
  const projects = db.prepare(`SELECT slug, name FROM projects WHERE status = 'running'`).all() as {
    slug: string;
    name: string;
  }[];
  return [
    ...apps.map((a) => ({
      key: `app-${a.slug}`,
      name: a.name,
      kind: 'app' as const,
      slug: a.slug,
      server: a.server_id,
    })),
    ...projects.map((p) => ({
      key: `project-${p.slug}`,
      name: p.name,
      kind: 'project' as const,
      slug: p.slug,
      server: null,
    })),
  ];
}

export async function checkSpikes() {
  if (!wants('app_errors')) {
    spikes.clear();
    return;
  }
  const minute = Math.floor(Date.now() / 60_000) * 60;
  const from = minute - (SPIKE.windowMin - 1) * 60;
  const base = from - SPIKE.baselineMin * 60;
  const q = db.prepare(
    `SELECT coalesce(sum(CASE WHEN ts >= ?1 THEN n END), 0) AS wn, coalesce(sum(CASE WHEN ts >= ?1 THEN e5 END), 0) AS we,
            coalesce(sum(CASE WHEN ts < ?1 THEN n END), 0) AS bn, coalesce(sum(CASE WHEN ts < ?1 THEN e5 END), 0) AS be
     FROM request_stats WHERE key = ?2 AND ts >= ?3`,
  );
  const seen = new Set<string>();
  for (const t of targets()) {
    seen.add(t.key);
    const r = q.get(from, t.key, base) as { wn: number; we: number; bn: number; be: number };
    const rate = r.wn ? r.we / r.wn : 0;
    const baseRate = r.bn >= SPIKE.baselineMinRequests ? r.be / r.bn : 0;
    const bad = r.we >= SPIKE.minErrors && rate >= SPIKE.minRate && rate >= SPIKE.baselineFactor * baseRate;
    const calm = r.we < SPIKE.calmErrors || rate < SPIKE.calmRate;
    const what = step(spikes, t.key, bad, calm);
    if (!what) continue;
    const link = `${config.panelUrl}/${t.kind === 'app' ? 'apps' : 'projects'}/${t.slug}/stats`;
    if (what === 'open') {
      const before = r.bn ? notifyT('monitor:spikeBefore', { rate: pct(r.be / r.bn) }) : '';
      const head = notifyT(t.kind === 'app' ? 'monitor:spikeApp' : 'monitor:spikeProject', {
        name: esc(t.name),
        server: await serverLabel(t.server),
      });
      const window = notifyT('monitor:spikeWindow', {
        minutes: SPIKE.windowMin,
        errors: r.we,
        requests: r.wn,
        rate: pct(rate),
      });
      notify('app_errors', `🔥 ${head}\n${window}${before}\n${esc(link)}`, { key: `5xx:${t.key}`, everyMs: 0 });
    } else
      notify(
        'app_errors',
        `🟢 ${notifyT('monitor:spikeOver', { name: esc(t.name), minutes: SPIKE.windowMin, rate: pct(rate) })}`,
        { key: `5xx-ok:${t.key}`, everyMs: 0 },
      );
  }
  for (const k of spikes.keys()) if (!seen.has(k)) spikes.delete(k);
}

/** Error-looking lines of the last `windowMin` minutes in a `docker logs --timestamps` text. */
export function errorLines(text: string, now = Date.now()) {
  const since = now - LOGS.windowMin * 60_000;
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const sp = raw.indexOf(' ');
    if (sp < 0) continue;
    const t = Date.parse(raw.slice(0, sp));
    if (!(t >= since)) continue;
    // eslint-disable-next-line no-control-regex -- strips ANSI colour codes
    const msg = raw.slice(sp + 1).replace(/\x1b\[[0-9;]*m/g, '');
    if (ERROR_LINE.test(msg) && !NOISE.test(msg)) out.push(msg.trim());
  }
  return out;
}

let checkingLogs = false;
export async function checkLogs() {
  if (!wants('app_errors')) {
    floods.clear();
    return;
  }
  if (checkingLogs) return;
  checkingLogs = true;
  try {
    const { isOnline } = await import('./nodes.ts');
    const apps = db
      .prepare(
        `SELECT a.slug, a.name, a.server_id, d.container FROM apps a JOIN deployments d ON d.id = a.live_deployment_id
         WHERE a.status = 'live' AND d.container IS NOT NULL ORDER BY a.slug`,
      )
      .all() as { slug: string; name: string; server_id: number | null; container: string }[];
    // One app after the other: a few hundred lines each, cheap for the agents.
    for (const a of apps) {
      if (a.server_id && !isOnline(a.server_id)) continue;
      let text: string;
      try {
        text =
          (
            await agent<{ text: string }>(
              'GET',
              `/apps/${a.slug}/containers/${a.container}/logs?lines=${LOGS.lines}`,
              undefined,
              30_000,
            )
          ).text ?? '';
      } catch {
        continue;
      }
      const lines = errorLines(text);
      const what = step(floods, `log:${a.slug}`, lines.length >= LOGS.minLines, lines.length < LOGS.calmLines);
      if (!what) continue;
      if (what === 'close') {
        notify('app_errors', `🟢 ${notifyT('monitor:logsCalm', { name: esc(a.name) })}`, {
          key: `log-ok:${a.slug}`,
          everyMs: 0,
        });
        continue;
      }
      // A few different lines from the end (digits ignored, so the same error with another id counts once).
      const samples: string[] = [];
      const shapes = new Set<string>();
      for (const l of [...lines].reverse()) {
        const shape = l.replace(/\d+/g, '#');
        if (shapes.has(shape)) continue;
        shapes.add(shape);
        samples.push(l.length > 200 ? `${l.slice(0, 200)}…` : l);
        if (samples.length >= LOGS.samples) break;
      }
      notify(
        'app_errors',
        `📛 ${notifyT('monitor:logsFlood', { name: esc(a.name), server: await serverLabel(a.server_id), minutes: LOGS.windowMin, count: lines.length })}\n${samples
          .map((s) => `<code>${esc(s)}</code>`)
          .join('\n')}\n${esc(`${config.panelUrl}/apps/${a.slug}/logs`)}`,
        { key: `log:${a.slug}`, everyMs: 0 },
      );
    }
    // Deleted or stopped apps: forget their incidents (and do not say "calmed down").
    const live = new Set(apps.map((a) => `log:${a.slug}`));
    for (const k of floods.keys()) if (!live.has(k)) floods.delete(k);
  } finally {
    checkingLogs = false;
  }
}

/** Incidents going on now (weekly report). */
export function openIncidents() {
  const names = new Map(targets().map((t) => [t.key, t.name]));
  return [
    ...[...spikes.keys()].map((k) => notifyT('monitor:incidentSpike', { name: names.get(k) ?? k })),
    ...[...floods.keys()].map((k) =>
      notifyT('monitor:incidentLogs', { name: names.get(`app-${k.slice(4)}`) ?? k.slice(4) }),
    ),
  ];
}

export function startAlerts() {
  let spiking = false;
  setInterval(
    async () => {
      if (spiking) return;
      spiking = true;
      await checkSpikes()
        .catch((e) => console.error(`5xx alerts: ${(e as Error).message}`))
        .finally(() => (spiking = false));
    },
    Number(process.env.HANGAR_ERROR_ALERT_INTERVAL_MS ?? 60_000),
  ).unref();
  setInterval(
    () => void checkLogs().catch((e) => console.error(`log alerts: ${(e as Error).message}`)),
    Number(process.env.HANGAR_LOG_ALERT_INTERVAL_MS ?? 3 * 60_000),
  ).unref();
}
