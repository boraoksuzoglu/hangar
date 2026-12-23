// Tells people when something has not been protected for a while, and when it
// is again. What the guards themselves do is told as it happens (follow.ts).

import { audit, kvGet, kvSet } from '../../lib/db.ts';
import { config } from '../../lib/config.ts';
import { notifyT } from '../../lib/locale.ts';
import { notify } from '../../monitoring/notify.ts';
import { groupsOf, isPanel, membersOf, projectsOf, servicesOf, type Group, type Pair } from './model.ts';
import { groupView } from './view.ts';

const AFTER_MS = 10 * 60_000;
// A copy of a new version that is still being made is no failure yet.
const PREPARING_MS = 45 * 60_000;

/**
 * Of one group. `was`: it has been ready before. `since`: each problem it has
 * now. `told`: those people know of, until all is well again.
 */
export type Trouble = { was?: true; since?: Record<string, number>; told?: string[] };
type View = Pick<ReturnType<typeof groupView>, 'state' | 'problems'>;

/** What to remember, and what to say now: the problems that are news, or that all is well again. */
export function judge(before: Trouble, v: View, now: number): { next: Trouble; say: string[] | 'back' | null } {
  if (v.state === 'switching') return { next: before, say: null };
  const told = before.told ?? [];
  const problems = v.problems.filter((p) => p !== 'dns-by-hand');
  if (!problems.length && v.state === 'ready')
    // The guard tells of the end of `data-behind` itself (`protected`).
    return { next: { was: true }, say: told.some((p) => p !== 'data-behind') ? 'back' : null };
  // The first copy may take hours; it is on its way.
  if (!problems.length && before.was) problems.push('copying');
  const since = Object.fromEntries(problems.map((p) => [p, before.since?.[p] ?? now]));
  const news = problems.filter(
    (p) => !told.includes(p) && now - since[p]! >= (p === 'copying' ? PREPARING_MS : AFTER_MS),
  );
  const next: Trouble = { ...(before.was ? { was: true } : {}), since, told: [...told, ...news] };
  return { next, say: news.length ? news : null };
}

const namesOf = (g: Group) =>
  (isPanel(g)
    ? [notifyT('failover:panel')]
    : [...projectsOf(g), ...membersOf(g), ...servicesOf(g)].map((x) => x.name)
  ).join(', ');

export function warn(p: Pair, now = Date.now()) {
  const key = `failover_trouble:${p.tag}`;
  const raw = kvGet(key) ?? '{}';
  const all = JSON.parse(raw) as Record<string, Trouble>;
  const next: Record<string, Trouble> = {};
  const say = { lost: [] as { name: string; value: string }[], back: [] as { name: string; value: string }[] };
  for (const g of groupsOf(p)) {
    const v = groupView(p, g);
    const r = judge(all[g.tag] ?? {}, v, now);
    next[g.tag] = r.next;
    if (!r.say) continue;
    const names = { server: v.server, standby: v.standby };
    if (r.say === 'back') {
      say.back.push({ name: namesOf(g), value: notifyT('failover:back.each', names) });
      continue;
    }
    const why = r.say.map((x) => `${notifyT(`failover:why.${x}`, names)}${v.details[x] ? ` (${v.details[x]})` : ''}`);
    say.lost.push({ name: namesOf(g), value: why.join(' ') });
  }
  // On record first: said twice is worse than said late.
  if (JSON.stringify(next) !== raw) kvSet(key, JSON.stringify(next));
  for (const what of ['lost', 'back'] as const) {
    const fields = say[what];
    if (!fields.length) continue;
    const apps = fields.map((f) => f.name).join(', ');
    notify(
      'failover',
      {
        title: notifyT(`failover:${what}.title`, { apps }),
        text: notifyT(`failover:${what}.text`),
        severity: what === 'lost' ? 'warn' : 'info',
        icon: what === 'lost' ? '⚠️' : '🟢',
        link: `${config.panelUrl}/settings/servers`,
        fields,
      },
      { key: `failover:${p.tag}:${what}:${now}`, everyMs: 0 },
    );
    audit(null, `failover.${what}`, apps, fields.map((f) => f.value).join(' '));
  }
}
