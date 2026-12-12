// Savings suggestions: Supabase components a project runs but does not use.
//
// From the request stats the proxy logs collect (per minute, per API: auth,
// rest, storage, render, realtime...). Careful not to nag:
//   - only after the project has existed, and Hangar has been counting, for
//     GRACE_DAYS (a new project is not "unused", it is new);
//   - only for projects with real traffic in the window (MIN_REQUESTS): an
//     idle project is not a reason to turn things off;
//   - a component counts as unused only with zero requests in the window;
//   - "Don't suggest" hides a suggestion for good.
// Nothing is ever turned off automatically.

import { db, kvGet, kvSet, type Project, type User, audit } from './db.ts';
import { config } from './config.ts';
import { HttpError } from './errors.ts';
import { componentsOf, getProject, type Components } from './projects.ts';

export const GRACE_DAYS = Number(process.env.HANGAR_SAVINGS_GRACE_DAYS) || 14;
const WINDOW_DAYS = 30;
const MIN_REQUESTS = Number(process.env.HANGAR_SAVINGS_MIN_REQUESTS) || 100;

// Measured on a running project (MB, idle); same numbers the panel shows.
export const COMPONENT_MB: Record<keyof Components, number> = {
  auth: 15,
  rest: 130,
  storage: 85,
  imgproxy: 60,
  realtime: 245,
};
const API_OF: Record<keyof Components, string> = {
  auth: 'auth',
  rest: 'rest',
  storage: 'storage',
  imgproxy: 'render',
  realtime: 'realtime',
};

// English labels and message for the API; the panel translates them by
// component id (locales/<lng>/projects.json: savings.components.<id>,
// savings.message).
const LABEL: Record<keyof Components, string> = {
  auth: 'Auth',
  rest: 'Data API',
  storage: 'Storage',
  imgproxy: 'Image transformation',
  realtime: 'Realtime',
};

export type Saving = {
  component: keyof Components;
  label: string;
  mb: number;
  days: number;
  requests: number;
  message: string;
};

type Dismissed = Record<string, string>; // "<slug>:<component>" -> when
const dismissed = (): Dismissed => {
  try {
    return JSON.parse(kvGet('savings.dismissed') ?? '{}') as Dismissed;
  } catch {
    return {};
  }
};

const daysSince = (sqliteOrIso: string) =>
  (Date.now() - Date.parse(sqliteOrIso.includes('T') ? sqliteOrIso : `${sqliteOrIso.replace(' ', 'T')}Z`)) / 86400_000;

/** Suggestions for one project (empty while it is too new or has no traffic). */
export function savingsFor(p: Project): Saving[] {
  if (config.proxyMode !== 'nginx' && process.env.HANGAR_STATS_FORCE !== '1') return []; // no request stats to go by
  if (p.status !== 'running') return [];
  const firstStat = (db.prepare('SELECT min(ts) AS t FROM request_stats').get() as { t: number | null }).t;
  if (!firstStat) return [];
  const counting = (Date.now() / 1000 - firstStat) / 86400;
  const age = daysSince(p.created_at);
  const days = Math.floor(Math.min(WINDOW_DAYS, age, counting));
  if (days < GRACE_DAYS) return [];
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const rows = db
    .prepare('SELECT n, api FROM request_stats WHERE key = ? AND ts >= ?')
    .all(`project-${p.slug}`, since) as { n: number; api: string }[];
  const total = rows.reduce((a, r) => a + r.n, 0);
  if (total < MIN_REQUESTS) return [];
  const per: Record<string, number> = {};
  for (const r of rows)
    for (const [k, v] of Object.entries(JSON.parse(r.api || '{}') as Record<string, number>))
      per[k] = (per[k] ?? 0) + v;
  const on = componentsOf(p);
  const hidden = dismissed();
  const out: Saving[] = [];
  for (const k of Object.keys(COMPONENT_MB) as (keyof Components)[]) {
    if (!on[k] || hidden[`${p.slug}:${k}`]) continue;
    if (k === 'imgproxy' && !on.storage) continue;
    if ((per[API_OF[k]] ?? 0) > 0) continue;
    out.push({
      component: k,
      label: LABEL[k],
      mb: COMPONENT_MB[k],
      days,
      requests: total,
      message: `${total.toLocaleString('en')} requests in the last ${days} days, none of them used ${LABEL[k]}. Turning it off frees ~${COMPONENT_MB[k]} MB of memory; no data is deleted.`,
    });
  }
  return out;
}

/** Every project's suggestions (for the overview and the weekly report). */
export function allSavings() {
  const list = (db.prepare(`SELECT * FROM projects WHERE status = 'running'`).all() as Project[])
    .map((p) => ({ slug: p.slug, name: p.name, savings: savingsFor(p) }))
    .filter((x) => x.savings.length);
  return { projects: list, mb: list.reduce((a, x) => a + x.savings.reduce((b, s) => b + s.mb, 0), 0) };
}

export function dismissSaving(user: User, slug: string, component: unknown) {
  if (typeof component !== 'string' || !(component in COMPONENT_MB))
    throw new HttpError(400, 'SAVINGS_COMPONENT_UNKNOWN');
  if (!getProject(slug)) throw new HttpError(404, 'PROJECT_NOT_FOUND');
  const d = dismissed();
  d[`${slug}:${component}`] = new Date().toISOString();
  kvSet('savings.dismissed', JSON.stringify(d));
  audit(user.id, 'savings.dismiss', slug, component);
}
