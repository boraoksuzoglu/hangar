// The originals a move keeps: started again, or removed once the address followed.

import { audit, db, type User } from '../../lib/db.ts';
import { HttpError, type ErrorCode, type ErrorParams } from '../../lib/errors.ts';
import {
  isBusy as projectBusy,
  setStatus as setProjectStatus,
  syncProxy,
  getProject,
  type ProxySync,
} from '../../supabase/projects.ts';
import * as A from '../../apps/apps.ts';
import * as S from '../../services/services.ts';
import * as nodes from '../nodes.ts';
import { holdPorts, releasePorts } from '../port-reservations.ts';
import {
  keptCopy,
  keptMoves,
  patchMove,
  readMoves,
  runningMove,
  writeMove,
  type KeptCopy,
  type MoveKind,
  type MoveRecord,
} from '../move-journal.ts';
import { log } from '../../../../agent/src/lib/log.ts';
import { pitrEstablished } from './project.ts';
import { moving, once, same, label, atomically, end, startAgain } from './common.ts';
import { stopAppOn, followRouteHosts } from './app.ts';
import { appsUsing } from './service.ts';

/**
 * After a switch, the address follows: every server's proxy took its list
 * and the target serves the domain (the revision this sync sent). Null when
 * it did, else why not: the caller then keeps the original.
 */
export async function addressFollowed(
  domain: string | null,
  from: number | null,
  to: number | null,
): Promise<string | null> {
  const since = Date.now();
  let sync: ProxySync;
  try {
    sync = await syncProxy();
  } catch (e) {
    return `the proxy sync failed (${(e as Error).message})`;
  }
  const down = sync.failed.find((f) => f.server === (from ?? null) || f.server === (to ?? null));
  if (down) return `the proxy on ${down.name} did not take the change (${down.message})`;
  if (!domain) return null;
  return A.confirmProxy(domain, since, sync, to).then(
    () => null,
    (e) => (e as Error).message,
  );
}

const DELETE_PATH: Record<MoveKind, (slug: string) => [string, Record<string, string>]> = {
  app: (slug) => [`/apps/${slug}`, {}],
  service: (slug) => [`/services/${slug}`, { confirm: slug }],
  project: (slug) => [`/projects/${slug}`, { confirm: slug }],
};

function domainOf(r: MoveRecord): string | null {
  if (r.kind === 'service') return S.getService(r.slug)?.domain ?? null;
  if (r.kind === 'project') return getProject(r.slug)?.domain ?? null;
  return null;
}

function placeOf(r: Pick<MoveRecord, 'kind' | 'slug'>): number | null | undefined {
  if (r.kind === 'service') {
    const s = S.getService(r.slug);
    return s ? (s.server_id ?? null) : undefined;
  }
  if (r.kind === 'project') {
    const p = getProject(r.slug);
    return p ? (p.server_id ?? null) : undefined;
  }
  const a = A.getApp(r.slug);
  return a ? (a.server_id ?? null) : undefined;
}

/**
 * What kept originals still wait for (nothing here removes anything): the
 * apps of a service that have not followed yet (until each has moved to the
 * service's server, been deleted or stopped using it), and an address the
 * proxy had not taken over (until a sync confirms it; an app's original
 * stops then), and point-in-time recovery a project's move could not turn
 * on at the target (until it runs there with a base of its own). Called
 * after an app move or deletion, with the proxy retries, and before a
 * removal.
 */
export async function settleMoves() {
  for (const seen of keptMoves(db)) {
    if (keptCopy(seen)?.role !== 'original') continue;
    if (!seen.waitingApps?.length && !seen.waitingProxy && !seen.waitingPitr) continue;
    // What it learns after an await is saved only onto the record as it read
    // it (patchMove): a "start the original again" or a removal that ran
    // meanwhile is never overwritten with the older state. A record that
    // changed is left for the next settling.
    let r = seen;
    const save = (patch: Partial<MoveRecord>) => {
      const next = patchMove(db, r.id, r.rev, patch);
      if (next) r = next;
      return !!next;
    };
    if (r.waitingPitr && (await pitrEstablished(r)) && !save({ waitingPitr: false })) continue;
    if (r.waitingApps?.length) {
      const still = r.waitingApps.filter((slug) => {
        const a = A.getApp(slug);
        return !!a && A.linkedServices(a).includes(r.slug) && (a.server_id ?? null) !== (r.to ?? null);
      });
      if (still.length !== r.waitingApps.length && !save({ waitingApps: still })) continue;
    }
    if (r.waitingProxy && !(await addressFollowed(domainOf(r), r.from, r.to))) {
      if (!save({ waitingProxy: false })) continue;
      if (r.kind === 'app' && !r.sourceStopped) await stopKeptApp(r.id);
    }
  }
}

/**
 * An app's original that kept serving until the proxy let go of its address
 * stops now: under the app's lock (no move or "start again" of it runs), and
 * only while the journal still keeps it as the original and the app is not
 * placed on that server (the copy in use is never stopped).
 */
async function stopKeptApp(id: string) {
  const seen = readMoves(db).find((x) => x.id === id);
  if (!seen || moving.has(`app:${seen.slug}`)) return;
  const release = once(`app:${seen.slug}`);
  try {
    const r = readMoves(db).find((x) => x.id === id);
    if (!r || keptCopy(r)?.role !== 'original' || r.sourceStopped || same(placeOf(r), r.from)) return;
    await stopAppOn(r.from, r.slug, r.prev?.deployment);
    // Read again: another settling may have saved a wait meanwhile.
    const now = readMoves(db).find((x) => x.id === id);
    if (now && keptCopy(now)?.role === 'original') patchMove(db, id, now.rev, { sourceStopped: true });
  } catch (e) {
    log.error('move', `move ${seen.slug}: stopping the original on ${seen.fromName}: ${(e as Error).message}`);
  } finally {
    release();
  }
}

// ---------------- what moves keep ----------------

type Blocker = { code: ErrorCode; params?: ErrorParams };

export type KeptView = {
  id: string;
  kind: MoveKind;
  slug: string;
  // original: what the move moved away from; copy: the moved copy after "start the original again".
  role: 'original' | 'copy';
  server: string;
  serverId: number | null;
  // The server was removed from Hangar: removing only forgets the record.
  serverGone: boolean;
  stopped: boolean;
  from: string;
  to: string;
  movedAt: string;
  // An app that moved with a service: that service's slug.
  withService: string | null;
  // Why it cannot be removed / started again now (empty: it can).
  removeBlockers: Blocker[];
  // null: it cannot be started again (a copy).
  startBlockers: Blocker[] | null;
};

// The moved copy must run before its original can go.
const RUNS: Record<MoveKind, string[]> = { app: ['live', 'stopped'], service: ['running'], project: ['running'] };

// After "start the original again", the original must really run (an app
// too: a stopped one may be the start that failed) before the moved copy can go.
const STARTED: Record<MoveKind, string[]> = { app: ['live'], service: ['running'], project: ['running'] };

function statusOf(kind: MoveKind, slug: string): string | undefined {
  if (kind === 'service') return S.getService(slug)?.status;
  if (kind === 'project') return getProject(slug)?.status;
  return A.getApp(slug)?.status;
}

/** Something runs on the resource now (a move, another operation). `locked`: the caller holds its lock. */
function busyNow(r: MoveRecord, locked = false): boolean {
  if ((!locked && moving.has(`${r.kind}:${r.slug}`)) || runningMove(db, r.kind, r.slug)) return true;
  if (r.kind === 'service') return S.serviceBusy(r.slug);
  if (r.kind === 'project') return projectBusy(r.slug);
  const a = A.getApp(r.slug);
  return !!a && A.heldForMove(a);
}

const childrenOf = (r: MoveRecord) => readMoves(db).filter((c) => c.kind === 'app' && c.parent === r.id);

const serverLabel = (k: KeptCopy) =>
  k.server === null ? nodes.mainLabel() : (nodes.serverName(k.server) ?? k.serverName);

function removeBlockers(r: MoveRecord, k: KeptCopy, locked = false): Blocker[] {
  const out: Blocker[] = [];
  if (busyNow(r, locked)) out.push({ code: 'MOVE_KEPT_MOVING' });
  if (k.role === 'original' && !r.marked)
    out.push({ code: 'MOVE_KEPT_UNVERIFIED', params: { server: serverLabel(k) } });
  const at = placeOf(r);
  // Gone from Hangar (deleted): nothing depends on the kept copy any more.
  if (at === undefined) return out;
  // Never the copy Hangar points at, whatever the record says.
  if (same(at, k.server)) return [...out, { code: 'MOVE_KEPT_ACTIVE', params: { server: serverLabel(k) } }];
  // The other copy, where the registry has it, must run.
  const status = statusOf(r.kind, r.slug) ?? '';
  if (k.role === 'copy') {
    if (!STARTED[r.kind].includes(status))
      out.push({ code: 'MOVE_KEPT_ORIGINAL_NOT_RUNNING', params: { server: label(at) } });
    return out;
  }
  if (!RUNS[r.kind].includes(status)) out.push({ code: 'MOVE_KEPT_TARGET_NOT_RUNNING', params: { server: label(at) } });
  if (r.kind === 'service') {
    const users = appsUsing(r.slug);
    const behind = users.filter((a) => same(a.server_id, r.from));
    if (behind.length)
      out.push({
        code: 'MOVE_KEPT_APPS_BEHIND',
        params: { apps: behind.map((a) => a.slug).join(', '), server: r.fromName },
      });
    const deploying = users.filter(
      (a) =>
        !!db
          .prepare(`SELECT 1 FROM deployments WHERE app_id = ? AND status IN ('waiting', 'queued', 'building')`)
          .get(a.id),
    );
    if (deploying.length)
      out.push({ code: 'MOVE_KEPT_APPS_DEPLOYING', params: { apps: deploying.map((a) => a.slug).join(', ') } });
  }
  if (r.waitingProxy) out.push({ code: 'MOVE_KEPT_PROXY', params: { server: r.toName } });
  if (r.waitingPitr) out.push({ code: 'MOVE_KEPT_PITR', params: { server: r.toName } });
  return out;
}

function startBlockers(r: MoveRecord, k: KeptCopy, locked = false): Blocker[] | null {
  if (k.role !== 'original') return null;
  const out: Blocker[] = [];
  if (busyNow(r, locked)) out.push({ code: 'MOVE_KEPT_MOVING' });
  if (!r.marked) out.push({ code: 'MOVE_KEPT_UNVERIFIED', params: { server: serverLabel(k) } });
  const at = placeOf(r);
  if (at === undefined) return [...out, { code: 'MOVE_ORIGINAL_GONE' }];
  const later = readMoves(db).some(
    (x) => x.kind === r.kind && x.slug === r.slug && x.startedAt > r.startedAt && x.switched,
  );
  if (!same(at, r.to) || later) out.push({ code: 'MOVE_ORIGINAL_NOT_LATEST' });
  if (r.parent) {
    const p = readMoves(db).find((x) => x.id === r.parent);
    out.push({ code: 'MOVE_ORIGINAL_PART_OF_SERVICE', params: { service: p?.slug ?? r.parent } });
  }
  if (r.kind === 'app') {
    const a = A.getApp(r.slug);
    const elsewhere = (a ? A.linkedServices(a) : []).filter((slug) => {
      const s = S.getService(slug);
      return !!s && !same(s.server_id, r.from);
    });
    if (elsewhere.length)
      out.push({
        code: 'MOVE_ORIGINAL_SERVICES_ELSEWHERE',
        params: { services: elsewhere.join(', '), server: r.fromName },
      });
  }
  if (r.kind === 'service') {
    const back = new Set(returning(r).map((c) => c.slug));
    const stuck = appsUsing(r.slug).filter((a) => same(a.server_id, r.to) && !back.has(a.slug));
    if (stuck.length)
      out.push({ code: 'MOVE_ORIGINAL_APPS_CANNOT_RETURN', params: { apps: stuck.map((a) => a.slug).join(', ') } });
  }
  for (const server of [r.from, r.to])
    if (server && !nodes.isOnline(server))
      out.push({ code: 'MOVE_SOURCE_SERVER_OFFLINE', params: { server: label(server) } });
  return out;
}

/** The app moves of a service move whose originals go back with the service's. */
function returning(r: MoveRecord): MoveRecord[] {
  return childrenOf(r).filter(
    (c) => keptCopy(c)?.role === 'original' && c.marked && same(A.getApp(c.slug)?.server_id, r.to),
  );
}

/** Copies moves keep on a server (of one resource, or all), with what they wait for. */
export function keptCopies(filter: { kind?: MoveKind; slug?: string } = {}): KeptView[] {
  const all = readMoves(db);
  return keptMoves(db, filter.kind, filter.slug).map((r) => {
    const k = keptCopy(r)!;
    return {
      id: r.id,
      kind: r.kind,
      slug: r.slug,
      role: k.role,
      server: serverLabel(k),
      serverId: k.server,
      serverGone: k.server !== null && !nodes.serverName(k.server),
      stopped: k.role === 'copy' || r.sourceStopped,
      from: r.fromName,
      to: r.toName,
      movedAt: r.finishedAt ?? r.startedAt,
      withService: r.parent ? (all.find((x) => x.id === r.parent)?.slug ?? null) : null,
      removeBlockers: removeBlockers(r, k),
      startBlockers: startBlockers(r, k),
    };
  });
}

/** Which kept copy a confirmation is for: its role and its server's id (null: the main server), as keptCopies lists them. */
export type KeptTarget = { role?: unknown; server?: unknown };

function keptRecord(id: string, confirm: unknown, target?: KeptTarget) {
  const r = readMoves(db).find((x) => x.id === id);
  const k = r && keptCopy(r);
  if (!r || !k) throw new HttpError(404, 'MOVE_KEPT_NOT_FOUND');
  if (confirm !== r.slug) throw new HttpError(400, 'MOVE_KEPT_CONFIRM_MISMATCH', { slug: r.slug });
  // A removal names the copy it was confirmed for. The same move keeps the
  // other copy after "start the original again": a confirmation given for
  // the original never removes the moved copy, or the other way round.
  const server = target?.server;
  if (target && (target.role !== k.role || (server !== null && typeof server !== 'number') || !same(server, k.server)))
    throw new HttpError(409, 'MOVE_KEPT_CHANGED', { server: serverLabel(k) });
  return { r, k };
}

/** Removes the kept copy on its server (by the move's mark or receipt), then forgets it. */
async function dropKept(r: MoveRecord, k: KeptCopy) {
  // A server removed from Hangar cannot be asked; there is nothing left to do here.
  if (k.server === null || nodes.serverName(k.server)) {
    if (k.server && !nodes.isOnline(k.server))
      throw new HttpError(409, 'MOVE_SOURCE_SERVER_OFFLINE', { server: serverLabel(k) });
    const [p, body] = DELETE_PATH[r.kind](r.slug);
    await nodes.agentOn(
      k.server,
      'DELETE',
      p,
      { ...body, ...(k.role === 'original' ? { origin: r.id } : { receipt: r.id }) },
      10 * 60_000,
    );
  }
  atomically(() => {
    if (k.role === 'original') {
      r.sourceDeleted = true;
      releasePorts(db, [r.ports?.a, r.ports?.b]);
    } else {
      r.created = false;
      releasePorts(db, [r.targetPorts?.a, r.targetPorts?.b]);
    }
    writeMove(db, r);
  }, r);
}

/**
 * "Remove original" (admin): the copy a move keeps goes, once nothing
 * depends on it any more (removeBlockers). The agent removes only the folder
 * that carries this move's mark (an original) or receipt (a copy). A
 * service's goes with the kept copies of the apps that moved with it.
 */
export async function removeKept(user: User, id: string, confirm: unknown, target: KeptTarget) {
  const first = keptRecord(id, confirm, target).r;
  // Waiting for the proxy or for PITR on the target: ask once more now.
  if (first.waitingProxy || first.waitingPitr)
    await settleMoves().catch((e) => log.error('move', `settle: ${(e as Error).message}`));
  // Under the resource's lock (no move, "start again" or settling of it runs
  // meanwhile), the record and the registry are read again and checked with
  // no await before the removal is asked for: what was true before an await
  // (the copy was not the one in use) is never taken on trust.
  const release = once(`${first.kind}:${first.slug}`);
  try {
    const { r, k } = keptRecord(id, confirm, target);
    const blocked = removeBlockers(r, k, true);
    if (blocked.length) throw new HttpError(409, blocked[0].code, blocked[0].params);
    await dropKept(r, k);
    audit(user.id, `${r.kind}.move.remove_kept`, r.slug, `${k.role} on ${serverLabel(k)}`);
    log.info('move', `move ${r.slug}: the ${k.role} kept on ${serverLabel(k)} was removed`);
    if (r.kind === 'service')
      for (const c of childrenOf(r)) {
        const ck = keptCopy(c);
        if (!ck || ck.role !== k.role) continue;
        // Each app's kept copy by its own checks (it may be the one in use now).
        const why = removeBlockers(c, ck);
        if (why.length) {
          log.info('move', `move ${c.slug}: its ${ck.role} stays kept (${why[0].code})`);
          continue;
        }
        await dropKept(c, ck)
          .then(() => audit(user.id, 'app.move.remove_kept', c.slug, `${ck.role} on ${serverLabel(ck)}`))
          .catch((e) => log.error('move', `move ${c.slug}: removing its ${ck.role}: ${(e as Error).message}`));
      }
  } finally {
    release();
  }
  return { removed: true };
}

/**
 * "Start original again" (admin), when a move turned out wrong: the moved
 * copy stops (kept on the target), Hangar points at the original again
 * (placement, ports and journal in one transaction), and it starts. What
 * was written to the moved copy since the move stays only in that copy. A
 * service takes back the apps that moved with it.
 */
export async function startOriginal(user: User, id: string, confirm: unknown) {
  const first = keptRecord(id, confirm).r;
  const releases: (() => void)[] = [];
  try {
    // Under the resource's lock, the record is read again and checked (no
    // settling or removal of it runs meanwhile).
    releases.push(once(`${first.kind}:${first.slug}`));
    const { r, k } = keptRecord(id, confirm);
    const blocked = startBlockers(r, k, true);
    if (!blocked) throw new HttpError(404, 'MOVE_KEPT_NOT_FOUND');
    if (blocked.length) throw new HttpError(409, blocked[0].code, blocked[0].params);
    const kids = r.kind === 'service' ? returning(r) : [];
    for (const c of kids) releases.push(once(`app:${c.slug}`));
    // Each original must be the very folder its move kept (its mark), before
    // anything stops: not a rebuilt server's, a missing one, or a same-named
    // copy put there since.
    for (const x of [r, ...kids]) await verifyOriginal(x);
    for (const slug of r.kind === 'app' ? [r.slug] : kids.map((c) => c.slug))
      releases.push(A.holdForMove(A.getApp(slug)!.id));
    // Running again in the journal while it switches back: the fence for
    // every other operation, in any process.
    const before = { status: r.status, phase: r.phase };
    Object.assign(r, { status: 'running', phase: 'revert' });
    writeMove(db, r);
    try {
      await stopMovedCopy(user, r, kids);
    } catch (e) {
      Object.assign(r, before);
      writeMove(db, r);
      throw e;
    }
    let back: { started: boolean; text: string };
    try {
      back = await switchBack(user, r, kids);
    } catch (e) {
      // Never left "running" (the fence): the record as the registry has it.
      end(r, 'failed', `Starting the original again failed: ${(e as Error).message}`);
      throw e;
    }
    // Hangar points at the original either way; one that did not start is a
    // failure (and the moved copy cannot be removed until it runs: removeBlockers).
    const { started, text } = back;
    end(r, started ? 'done' : 'failed', text);
    audit(user.id, `${r.kind}.move.start_original`, r.slug, `on ${r.fromName}${started ? '' : ' (did not start)'}`);
    return { started, message: text };
  } finally {
    for (const f of releases) f();
  }
}

/** Refuses (409) unless the agent there confirms the original still carries its move's mark (agent receipts.ts). */
async function verifyOriginal(r: MoveRecord) {
  try {
    await nodes.agentOn(r.from, 'POST', `/origins/${r.kind}s/${r.slug}/verify`, { mark: r.id }, 60_000);
  } catch (e) {
    throw new HttpError(409, 'MOVE_ORIGINAL_UNVERIFIED', {
      server: r.fromName,
      detail: (e as Error).message.slice(0, 300),
    });
  }
}

/** The moved copy (and a service's apps there) stops on the target; on a failure what stopped starts again. */
async function stopMovedCopy(user: User, r: MoveRecord, kids: MoveRecord[]) {
  const stopped: A.App[] = [];
  try {
    for (const slug of r.kind === 'app' ? [r.slug] : kids.map((c) => c.slug)) {
      const a = A.getApp(slug)!;
      await stopAppOn(r.to, a.slug, a.live_deployment_id);
      stopped.push(a);
    }
    if (r.kind !== 'app')
      await nodes.agentOn(r.to, 'POST', `/${r.kind}s/${r.slug}/actions/stop`, undefined, 10 * 60_000);
  } catch (e) {
    for (const a of stopped)
      if (a.status === 'live')
        await A.appAction(user, a, 'start', { move: true }).catch((err) =>
          log.error('move', `move ${a.slug}: starting it again: ${(err as Error).message}`),
        );
    throw e;
  }
}

/** An app's registry row back to its original (stopped: started after the switch). */
function appBack(c: MoveRecord, a: A.App) {
  db.prepare(
    `UPDATE apps SET server_id = ?, port_a = ?, port_b = ?, live_deployment_id = ?, active_port = ?, status = 'stopped' WHERE id = ?`,
  ).run(
    c.from,
    c.ports?.a ?? a.port_a,
    c.ports?.b ?? a.port_b,
    c.prev?.deployment ?? null,
    c.prev?.active ?? null,
    a.id,
  );
  followRouteHosts(a.id, c.from);
  releasePorts(db, [c.ports?.a, c.ports?.b]);
  holdPorts(db, [a.port_a, a.port_b]);
  Object.assign(c, { switched: false, reverted: true, targetPorts: { a: a.port_a, b: a.port_b } });
  writeMove(db, c);
}

async function switchBack(user: User, r: MoveRecord, kids: MoveRecord[]): Promise<{ started: boolean; text: string }> {
  const from = r.fromName;
  const kidApps = kids.map((c) => ({ c, a: A.getApp(c.slug)! }));
  const id = r.kind === 'service' ? S.getService(r.slug)!.id : r.kind === 'project' ? getProject(r.slug)!.id : 0;
  const setStatus = r.kind === 'service' ? S.setStatus : setProjectStatus;
  atomically(
    () => {
      if (r.kind === 'app') appBack(r, A.getApp(r.slug)!);
      else {
        const table = r.kind === 'service' ? 'services' : 'projects';
        const col = r.kind === 'service' ? 'port' : 'gw_port';
        const cur = (db.prepare(`SELECT ${col} AS port FROM ${table} WHERE slug = ?`).get(r.slug) as { port: number })
          .port;
        db.prepare(`UPDATE ${table} SET server_id = ?, ${col} = ? WHERE slug = ?`).run(
          r.from,
          r.ports?.a ?? cur,
          r.slug,
        );
        releasePorts(db, [r.ports?.a]);
        holdPorts(db, [cur]);
        Object.assign(r, { switched: false, reverted: true, targetPorts: { a: cur, b: null } });
        writeMove(db, r);
        for (const { c, a } of kidApps) appBack(c, a);
        // Not "running" (the moved copy's status) from the moment Hangar
        // points at the original: it is stopped until it starts. A restart
        // in between leaves "starting" (an error at boot, recover.ts), never
        // a stopped original that reads as running and lets the moved copy,
        // the only one that runs, be removed (removeBlockers).
        setStatus(id, 'starting', `Starting the original again on ${from}…`);
      }
      r.phase = 'revert-start';
      writeMove(db, r);
    },
    r,
    ...kids,
  );
  const copy = `The moved copy is kept on ${r.toName}, stopped (anything written to it since the move is only there), until you remove it.`;
  if (r.kind === 'app') {
    const a = A.getApp(r.slug)!;
    let failed = a.live_deployment_id ? '' : 'it has no version to start (deploy it)';
    if (a.live_deployment_id)
      await A.appAction(user, a, 'start', { move: true }).catch((e) => {
        failed = `it did not start there (${(e as Error).message}); start it`;
      });
    await syncProxy().catch((e) => log.error('move', `move ${r.slug}: proxy: ${(e as Error).message}`));
    return failed
      ? { started: false, text: `Hangar points at the original on ${from} again, but ${failed}. ${copy}` }
      : { started: true, text: `Started again on ${from}. ${copy}` };
  }
  const started = await startAgain(r, `/${r.kind}s/${r.slug}/actions/start`);
  // A service's apps start again: those that came back with it, and those
  // that had stayed behind, stopped.
  const notStarted: string[] = [];
  if (r.kind === 'service') {
    const back = new Set([...kids.map((c) => c.slug), ...r.stoppedApps]);
    for (const a of appsUsing(r.slug))
      if (back.has(a.slug) && same(a.server_id, r.from) && a.live_deployment_id && a.status === 'stopped')
        await A.appAction(user, a, 'start', { move: true }).catch((e) => {
          notStarted.push(a.slug);
          log.error('move', `move ${a.slug}: starting it again: ${(e as Error).message}`);
        });
  }
  await syncProxy().catch((e) => log.error('move', `move ${r.slug}: proxy: ${(e as Error).message}`));
  const extra = notStarted.length ? ` Start these apps: ${notStarted.join(', ')}.` : '';
  const text = started
    ? `Started again on ${from}.${extra} ${copy}`
    : `Hangar points at the original on ${from} again, but it did not start there: start it.${extra} ${copy}`;
  setStatus(id, started ? 'running' : 'error', text);
  return { started, text };
}
