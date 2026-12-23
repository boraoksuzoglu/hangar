// Follows what the guards decide: who runs what, switching, telling people.

import { audit, db, kvDelete, kvGet, kvSet, type User } from '../../lib/db.ts';
import { config } from '../../lib/config.ts';
import { HttpError } from '../../lib/errors.ts';
import { esc, notify } from '../../monitoring/notify.ts';
import { notifyT } from '../../lib/locale.ts';
import * as nodes from '../nodes.ts';
import { inRehearsal } from '../../backups/rehearsal.ts';
import { every } from '../../lib/schedule.ts';
import { localParts } from '../../monitoring/report.ts';
import { log } from '../../../../agent/src/lib/log.ts';
import { warn } from './alerts.ts';
import {
  type Group,
  panelOf,
  projectsOf,
  servicesOf,
  partsOf,
  membersOf,
  type Server,
  isPanel,
  type Move,
  placeOf,
  type Pair,
  type Status,
  groupsOf,
  inGuard,
  nameOn,
  same,
  label,
  other,
  pairById,
  ask,
  type Protectable,
  groupFor,
  seenOf,
  online,
  pairs,
  push,
  pairOf,
} from './model.ts';
import { busy, alone } from './protect.ts';
import { runsVersion, keepCopies } from './copies.ts';
import { certsOn, addressesOf, proxyChanged, settleProxy } from './addresses.ts';
import { groupView } from './view.ts';
import { cleanUp } from './cleanup.ts';
import { pairOn } from './pairs.ts';

/** What people know the group by: a database only when there is nothing else. */
const namesOf = (g: Group) => {
  const main = [...panelOf(g), ...projectsOf(g), ...servicesOf(g).filter((s) => partsOf(s).web), ...membersOf(g)];
  return (main.length ? main : servicesOf(g)).map((x) => x.name);
};

/** The panel was moved on purpose: known only by what was written before it stopped. */
const PLANNED = 'failover_panel_switch';

const placeOnRecord = (g: Group): Server =>
  isPanel(g) ? ((JSON.parse(g.moves) as Move[]).at(-1)?.to ?? g.home) : placeOf(g);

export function follow(p: Pair, all: (Status | null)[]): boolean {
  let moved = false;
  for (const g of groupsOf(p)) {
    const best = all
      .map((s) => inGuard(s, g))
      .filter((x) => !!x?.owner)
      .sort((x, y) => y!.epoch - x!.epoch)[0];
    if (!best || best.epoch <= g.epoch) continue;
    const at = [p.server_a, p.server_b].find((s) => nameOn(p, s) === best.owner);
    if (at === undefined) continue; // nobody's: it is being released
    const from = placeOnRecord(g);
    const runs = inGuard(all[same(at, p.server_a) ? 0 : 1], g)?.versions ?? {};
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE failover_groups SET epoch = ? WHERE id = ?').run(best.epoch, g.id);
      if (!same(at, from)) {
        const moves = JSON.parse(g.moves) as Move[];
        const planned = isPanel(g) ? kvGet(PLANNED) === String(g.epoch) : busy.has(g.tag);
        moves.push({ at: new Date().toISOString(), to: at, planned });
        db.prepare('UPDATE failover_groups SET moves = ? WHERE id = ?').run(JSON.stringify(moves.slice(-20)), g.id);
        for (const a of membersOf(g)) {
          db.prepare('UPDATE apps SET server_id = ? WHERE id = ?').run(at, a.id);
          db.prepare(
            'UPDATE route_hosts SET server_id = ? WHERE domain IN (SELECT domain FROM app_routes WHERE app_id = ?)',
          ).run(at, a.id);
          audit(null, 'failover.moved', a.slug, `${label(from)} → ${label(at)}`);
          runsVersion(a, runs[a.slug]);
        }
        for (const x of panelOf(g)) audit(null, 'failover.moved', x.slug, `${label(from)} → ${label(at)}`);
        for (const x of servicesOf(g)) {
          db.prepare('UPDATE services SET server_id = ? WHERE id = ?').run(at, x.id);
          audit(null, 'failover.moved', x.slug, `${label(from)} → ${label(at)}`);
        }
        for (const x of projectsOf(g)) {
          db.prepare('UPDATE projects SET server_id = ? WHERE id = ?').run(at, x.id);
          audit(null, 'failover.moved', x.slug, `${label(from)} → ${label(at)}`);
        }
        // It served them until now, so it has their certificates: its proxy
        // keeps the addresses and passes visitors on, without a gap.
        const have = certsOn();
        const old = String(from ?? 0);
        have[old] = [...new Set([...(have[old] ?? []), ...addressesOf(g)])];
        kvSet('failover_certs', JSON.stringify(have));
        moved = true;
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return moved;
}

const TOLD: Record<string, 'critical' | 'warn' | 'info'> = {
  'took-over': 'critical',
  unhealthy: 'critical',
  'not-taken': 'warn',
  'files-until': 'warn',
  'files-rescued': 'info',
  'folders-until': 'warn',
  'files-kept': 'warn',
  fenced: 'warn',
  'gave-back': 'warn',
  alone: 'warn',
  protected: 'info',
};

/** What happened on a server since the last time, as notifications. */
function tell(p: Pair, s: Server, status: Status | null) {
  const events = status?.guard?.events ?? [];
  if (!events.length) return;
  const key = `failover_told:${p.tag}:${s ?? 0}`;
  const last = Number(kvGet(key) ?? 0);
  const groups = groupsOf(p);
  for (const e of events.filter((x) => x.id > last)) {
    const names = groups.filter((g) => e.groups.includes(g.tag)).flatMap(namesOf);
    if (!(e.type in TOLD) || !names.length) continue;
    notify(
      'failover',
      {
        title: notifyT(`failover:events.${e.type}.title`, { apps: names.join(', '), server: label(s) }),
        text: notifyT(`failover:events.${e.type}.text`, {
          server: label(s),
          other: label(other(p, s)),
          detail: e.detail ?? '',
        }),
        severity: TOLD[e.type],
        icon: e.type === 'took-over' ? '🔁' : TOLD[e.type] === 'info' ? '🟢' : '⚠️',
        link: `${config.panelUrl}/settings/servers`,
        fields: [{ name: notifyT('failover:at'), value: e.at }],
      },
      { key: `failover:${p.tag}:${s ?? 0}:${e.id}`, everyMs: 0 },
    );
    audit(null, `failover.${e.type}`, names.join(', '), `${label(s)}${e.detail ? `: ${esc(e.detail)}` : ''}`);
  }
  if (events.at(-1)!.id > last) kvSet(key, String(events.at(-1)!.id));
}

// ---------------- switching and the way back ----------------

/** Moves a group to the other server on purpose: nothing is lost, visitors wait a few seconds. */
async function switchGroup(g: Group, by: number | null) {
  const p = pairById(g.pair_id)!;
  const from = placeOf(g);
  const to = other(p, from);
  await alone(g.tag, async () => {
    if (isPanel(g)) {
      // This process is stopped by it: on record first, and nothing after it is certain to run.
      audit(by, 'failover.switch', namesOf(g).join(', '), `${label(from)} → ${label(to)}`);
      kvSet(PLANNED, String(g.epoch));
      try {
        await nodes.agentOn(from, 'POST', '/failover/switch', { group: g.tag, wait: false }, 60_000);
      } catch (e) {
        kvDelete(PLANNED);
        throw e;
      }
      return;
    }
    await nodes.agentOn(from, 'POST', '/failover/switch', { group: g.tag }, 6 * 60_000);
    audit(by, 'failover.switch', namesOf(g).join(', '), `${label(from)} → ${label(to)}`);
    if (follow(p, await Promise.all([ask(p.server_a), ask(p.server_b)]))) proxyChanged();
    await settleProxy();
  });
  return to;
}

export async function switchOver(user: User, t: Protectable) {
  const g = groupFor(t);
  if (!g) throw new HttpError(404, 'FAILOVER_NOT_PROTECTED');
  if (membersOf(g).some((a) => a.status === 'building')) throw new HttpError(409, 'APP_DEPLOY_RUNNING');
  return { server: label(await switchGroup(g, user.id)) };
}

/**
 * Back home by itself, at night, if the admin chose that: only to a server
 * that has been well for an hour, and not when the group was thrown back and
 * forth lately (then someone has to look at the server first).
 */
export function mayReturn(
  g: Pick<Group, 'way_back' | 'moves'>,
  now: Date,
  homeGoodSince: number | null,
  hour = localParts(now).hour,
): boolean {
  if (g.way_back !== 'night' || hour < 3 || hour >= 5) return false;
  if (homeGoodSince === null || now.getTime() - homeGoodSince < 3600_000) return false;
  const lost = (JSON.parse(g.moves) as Move[]).filter(
    (m) => !m.planned && now.getTime() - Date.parse(m.at) < 7 * 86400_000,
  );
  return lost.length < 3;
}

const triedBack = new Map<string, string>();
// group -> day
async function wayBack(p: Pair) {
  const now = new Date();
  const day = localParts(now).day;
  for (const g of groupsOf(p)) {
    if (same(placeOf(g), g.home) || triedBack.get(g.tag) === day || busy.has(g.tag)) continue;
    const home = seenOf(g.home);
    if (!mayReturn(g, now, home?.goodSince ?? null)) continue;
    const v = groupView(p, g);
    if (v.state !== 'ready' || v.problems.some((x) => x !== 'dns-by-hand')) continue;
    if (membersOf(g).some((a) => a.status === 'building')) continue;
    triedBack.set(g.tag, day);
    await switchGroup(g, null).catch((e) => log.error('failover', `way back: ${(e as Error).message}`));
  }
}

// ---------------- the clockwork ----------------

async function watch() {
  if (inRehearsal()) return;
  await cleanUp();
  for (const s of toForget)
    if (online(s)) await forgotten(s).catch((e) => log.warn('failover', `${label(s)}: ${(e as Error).message}`));
  for (const p of pairs()) {
    const servers = [p.server_a, p.server_b];
    const all = await Promise.all(servers.map(ask));
    try {
      if (follow(p, all)) proxyChanged();
    } finally {
      servers.forEach((s, i) => tell(p, s, all[i]));
    }
    warn(p);
    for (const [i, s] of servers.entries()) {
      try {
        // A server set up anew knows nothing of the pair.
        if (all[i] && !all[i].paired) await pairOn(p, s);
        else if (all[i]?.guard && !all[i].guard.error) await push(p, s);
      } catch (e) {
        log.warn('failover', `${label(s)}: ${(e as Error).message}`);
      }
    }
    await settleProxy().catch((e) => log.error('failover', `proxy: ${(e as Error).message}`));
    await wayBack(p);
  }
}

export const toForget = new Set<Server>();
// tried again until it worked
/** A server that was away while its pair ended still believes in it. */
async function forgotten(s: Server) {
  if (inRehearsal() || busy.has('pairing')) return;
  if (!pairOf(s)) {
    const status = await ask(s);
    if (!status) return;
    if (status.paired) await nodes.agentOn(s, 'DELETE', '/failover', undefined, 60_000);
  }
  toForget.delete(s);
}

export let tick = { stop: () => {}, runNow: async () => {} };

export let copies = { stop: () => {}, runNow: async () => {} };

export function startFailover() {
  tick = every('failover', 10_000, watch);
  copies = every('failover copies', 15_000, keepCopies);
  const check = (s: Server) => void forgotten(s).catch((e) => log.warn('failover', `${label(s)}: ${e.message}`));
  check(null);
  nodes.onNodeHello(async (id) => check(id));
}
