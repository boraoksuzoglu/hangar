// Moving an app, a service or a Supabase project to another server.
//
// - App: its env (and, for upload apps, its source) is copied to the target,
//   it is built and started there, then the domain follows (proxy + DNS).
//   The old container keeps serving until the new one is live and the proxy
//   took the address; then it stops. If the build fails the app stays where
//   it was. An app with data in persistent folders stops first: a fresh
//   backup of them is restored on the target before it is built there (as a
//   service, this needs the backup's private key); if anything fails it
//   starts again where it was.
// - Service / Supabase project: writes stop first, then a fresh backup on the
//   old server is restored on the target (the backup is encrypted; restoring
//   needs the backup's private key, which Hangar never keeps), then the
//   address follows. So that nothing written after the backup is lost, a
//   project stops completely (its database runs alone for the backup); a
//   service's apps and its own web front (Umami…) stop before its backup and
//   the rest of it right after. A service open to the internet is refused
//   (clients outside Hangar cannot be stopped). Apps that use a moved service
//   move with it (they must share a server); the move is refused up front if
//   one of them could not follow. A project's restore is accepted strictly
//   (agent backup.ts `strict`: every counted row, its own rules on Auth,
//   Storage and Vault tables, Vault's secrets readable).
//
// A move never removes the original. It is marked with the move's id (agent
// receipts.ts) before anything stops, and stays on the old server, stopped,
// until an admin removes it (removeKept) once nothing depends on it any
// more, or starts it again (startOriginal) if the move turned out wrong.
//
// Every move is journalled (move-journal.ts): after a restart of the core a
// half-done move is reported with what to do; while a move runs, the journal
// fences the resource for every other operation (projects.ts, services.ts,
// apps.ts); and a copy a move left on a server is the only kind of existing
// copy a later move may remove (its own unfinished one, by its receipt).

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { audit, db, type Project, type User } from './db.ts';
import { config } from './config.ts';
import { HttpError, type ErrorCode, type ErrorParams } from './errors.ts';
import {
  allocatePort,
  isBusy as projectBusy,
  publicUrl,
  setStatus as setProjectStatus,
  syncProxy,
  getProject,
  type ProxySync,
} from './projects.ts';
import * as A from './apps.ts';
import * as S from './services.ts';
import { backupFolders, foldersFree, foldersOf, foldersWithData, MAX_FOLDERS } from './app-folders.ts';
import * as nodes from './nodes.ts';
import { notProtected, projectNotProtected } from './failover.ts';
import * as quota from './quotas.ts';
import * as J from './jobs.ts';
import { holdPorts, releasePorts } from './port-reservations.ts';
import {
  keptCopy,
  keptMoves,
  keptOn,
  leftoverGone,
  leftoverOf,
  noteAppMove,
  patchMove,
  readMoves,
  runningMove,
  writeMove,
  type KeptCopy,
  type MoveKind,
  type MoveRecord,
} from './move-journal.ts';
import { log } from '../../agent/src/log.ts';
import { parseEnv } from '../../agent/src/project-env.ts';

const label = (id: number | null) => nodes.serverName(id) ?? nodes.mainLabel();
const same = (a: number | null | undefined, b: number | null | undefined) => (a ?? null) === (b ?? null);
const moving = new Set<string>();

function target(input: unknown, current: number | null) {
  const t = nodes.resolveServer(input);
  if ((t ?? null) === (current ?? null)) throw new HttpError(400, 'MOVE_SAME_SERVER');
  if (current && !nodes.isOnline(current))
    throw new HttpError(409, 'MOVE_SOURCE_SERVER_OFFLINE', { server: label(current) });
  return t;
}

function once(key: string) {
  if (moving.has(key)) throw new HttpError(409, 'MOVE_IN_PROGRESS');
  moving.add(key);
  return () => moving.delete(key);
}

/**
 * One SQLite transaction: a resource's placement, the ports held for the
 * copy it leaves and the journal's step commit together, so a crash can
 * never leave the registry on one server and the journal on the other.
 */
function atomically(fn: () => void, ...records: MoveRecord[]) {
  // The records it changes are put back as they were if it rolls back.
  const before = records.map((r) => structuredClone(r));
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    records.forEach((r, i) => {
      for (const k of Object.keys(r)) delete (r as Record<string, unknown>)[k];
      Object.assign(r, before[i]);
    });
    throw e;
  }
}

// ---------------- journal ----------------

function begin(kind: MoveKind, slug: string, from: number | null, to: number | null, extra: Partial<MoveRecord> = {}) {
  const r: MoveRecord = {
    id: `${kind}-${slug}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
    kind,
    slug,
    from,
    to,
    fromName: label(from),
    toName: label(to),
    phase: 'checks',
    status: 'running',
    created: false,
    switched: false,
    sourceStopped: false,
    sourceDeleted: false,
    stoppedApps: [],
    receipts: true,
    startedAt: new Date().toISOString(),
    ...extra,
  };
  writeMove(db, r);
  return r;
}

function step(r: MoveRecord, phase: string, patch: Partial<MoveRecord> = {}) {
  Object.assign(r, { phase }, patch);
  writeMove(db, r);
}

function end(r: MoveRecord, status: 'done' | 'failed', message = '') {
  Object.assign(r, { status, message, finishedAt: new Date().toISOString() });
  if (status === 'done') r.phase = 'done';
  writeMove(db, r);
}

// ---------------- destination ----------------

/** A copy an earlier move keeps there is never replaced by a move: it is removed (or started again) first. */
function keptThere(kind: MoveKind, slug: string, to: number | null) {
  if (keptOn(db, kind, slug, to)) throw new HttpError(409, 'MOVE_DESTINATION_KEPT', { slug, server: label(to) });
}

/**
 * Nothing of this name may be on the target already, unless an earlier move
 * left its unfinished copy there (its journal record and receipt say so):
 * that copy is removed first. Anything else is refused before anything
 * changes; so is a copy whose record predates receipts (by hand).
 */
async function destination(kind: 'service' | 'project', slug: string, to: number | null) {
  keptThere(kind, slug, to);
  const st = await nodes.agentOn<{ exists?: boolean }>(to, 'GET', `/${kind}s/${slug}`, undefined, 60_000);
  if (st?.exists !== true) return null;
  const left = leftoverOf(db, kind, slug, to);
  if (left?.receipts) return left;
  throw new HttpError(409, 'MOVE_DESTINATION_EXISTS', { slug, server: label(to) });
}

// What proves a copy is a move's own: the agent marks a folder it creates
// for a move with the move's id (agent receipts.ts) and removes it with that
// id only. Records from before receipts (no `receipts`) go without one.
const receiptFor = (r: MoveRecord) => (r.receipts ? { receipt: r.id } : {});

async function removeLeftover(kind: MoveKind, slug: string, to: number | null, left: MoveRecord | null) {
  if (!left) return;
  if (!left.receipts) throw new HttpError(409, 'MOVE_DESTINATION_EXISTS', { slug, server: label(to) });
  await nodes.agentOn(to, 'DELETE', `/${kind}s/${slug}`, { confirm: slug, receipt: left.id }, 10 * 60_000);
  leftoverGone(db, left);
  log.info('move', `move ${slug}: removed the unfinished copy an earlier move left on ${label(to)}`);
}

// The copy this move makes on the target. r.created is set before the
// request (the agent may make it even if the answer is lost); the agent
// marks it with the move's id, so only that copy can be removed in its
// name. A 409 from the agent means something else got there first.
async function createOnTarget<T>(r: MoveRecord, call: (receipt: string) => Promise<T>): Promise<T> {
  step(r, r.phase, { created: true });
  try {
    return await call(r.id);
  } catch (e) {
    if ((e as { status?: number }).status === 409) step(r, r.phase, { created: false });
    throw e;
  }
}

async function dropCreated(r: MoveRecord, kind: MoveKind) {
  if (!r.created) return;
  await nodes
    .agentOn(r.to, 'DELETE', `/${kind}s/${r.slug}`, { confirm: r.slug, ...receiptFor(r) }, 10 * 60_000)
    .then(() => step(r, r.phase, { created: false }))
    .catch((e) => log.error('move', `move ${r.slug}: removing the copy on ${r.toName}: ${(e as Error).message}`));
}

/**
 * Marks the original on `from` with the move's id (agent receipts.ts)
 * before anything stops: later, only that folder can be removed in the
 * move's name. An agent that cannot mark it (an older Hangar there) ends
 * the move before anything changed.
 */
async function markOriginal(r: MoveRecord) {
  try {
    await nodes.agentOn(r.from, 'PUT', `/origins/${r.kind}s/${r.slug}`, { mark: r.id }, 60_000);
  } catch (e) {
    throw new HttpError(409, 'MOVE_ORIGIN_MARK_FAILED', { server: r.fromName, detail: (e as Error).message });
  }
  step(r, r.phase, { marked: true });
}

/** The source again after a move that gave up; false when it did not start. */
async function startAgain(r: MoveRecord, path: string, server: number | null = r.from) {
  return nodes
    .agentOn(server, 'POST', path, undefined, 10 * 60_000)
    .then(() => true)
    .catch((e) => {
      log.error('move', `move ${r.slug}: starting it on ${label(server)}: ${(e as Error).message}`);
      return false;
    });
}

// ---------------- apps ----------------

/** What the registry says against a move of the app to `to`. `withService`: a service it uses that moves along. */
function appMoveRules(a: A.App, to: number | null, withService?: string) {
  // Not started against a project or service disaster recovery did not bring
  // back (or one being restored): the move's deploy would start it there.
  const held = A.recoveryBlockers(a);
  // Nor without the data of its own folders: it would start with empty ones there.
  if (a.folders_hold && a.folders !== '[]') held.push('its persistent folders');
  if (held.length) throw new HttpError(409, 'APP_RECOVERY_INCOMPLETE', { what: held.join(', ') });
  foldersFree(a);
  // An original an earlier move keeps there, or an unfinished copy Hangar cannot prove is its own.
  keptThere('app', a.slug, to);
  const left = leftoverOf(db, 'app', a.slug, to);
  if (left && !left.receipts) throw new HttpError(409, 'MOVE_DESTINATION_EXISTS', { slug: a.slug, server: label(to) });
  // Linked services have to be there already (or move them: they take their apps along).
  for (const slug of JSON.parse(a.services || '[]') as string[]) {
    if (slug === withService) continue;
    const s = S.getService(slug);
    if (!s || (s.server_id ?? null) === to) continue;
    const server = label(s.server_id ?? null);
    if (withService) throw new HttpError(400, 'MOVE_APP_DEPENDENCY_ELSEWHERE', { app: a.slug, service: slug, server });
    throw new HttpError(400, 'MOVE_APP_SERVICE_ELSEWHERE', { service: slug, server });
  }
  if (to && a.supabase_project) {
    const p = getProject(a.supabase_project);
    if (p && !p.domain && (p.server_id ?? null) !== to) throw new HttpError(400, 'MOVE_APP_PROJECT_NO_DOMAIN');
  }
  // A catch-all app needs a target server without one.
  catchAllFree(a, to);
}

/** Refuses a move of the app to `to`. Returns whether data of persistent folders has to travel. */
async function checkAppMove(user: User, a: A.App, to: number | null, identity: unknown, withService?: string) {
  appMoveRules(a, to, withService);
  // Only to servers the owner may use (their quota).
  await quota.enforce(user, a.owner_id, { kind: 'app', slug: a.slug, server: to });
  if (!(await foldersWithData(a)).length) return false;
  identityOf({ identity });
  await backupsOn();
  await nodes.agentOn(to, 'GET', `/apps/${a.slug}/folders`, undefined, 60_000).catch((e) => {
    if ((e as { status?: number }).status !== 404) throw e;
    throw new HttpError(409, 'MOVE_TARGET_OUTDATED', { server: label(to) });
  });
  return true;
}

/** `deploymentId` null: its persistent folders move first, in the background; the deploy follows. */
export async function moveApp(user: User, a: A.App, input: { server?: unknown; identity?: unknown }) {
  notProtected(a.slug);
  const to = target(input.server, a.server_id ?? null);
  const from = a.server_id ?? null;
  if (moving.has(`app:${a.slug}`)) throw new HttpError(409, 'MOVE_IN_PROGRESS');
  const keeps = await checkAppMove(user, a, to, input.identity);
  // The checks above awaited: read it again. No await from here to the
  // journal record (startAppMove), so what is refused is told now.
  const now = A.getApp(a.slug);
  if (!now || !same(now.server_id, from)) throw new HttpError(409, 'MOVE_CHANGED_MEANWHILE');
  if (moving.has(`app:${a.slug}`)) throw new HttpError(409, 'MOVE_IN_PROGRESS');
  appMoveRules(now, to);
  if (!keeps) {
    const m = await startAppMove(user, now, to);
    return { deploymentId: m.deploymentId, from: label(from), to: label(to) };
  }
  if (A.heldForMove(now)) throw new HttpError(409, 'APP_MOVING');
  busyForMove(now);
  void startAppMove(user, now, to, { identity: identityOf(input) }).then(
    (m) => m.finished.catch((e) => log.error('move', `move ${a.slug}: ${(e as Error).message}`)),
    (e) => log.error('move', `move ${a.slug}: ${(e as Error).message}`),
  );
  return { deploymentId: null, from: label(from), to: label(to) };
}

/**
 * The data of the app's persistent folders to the target: the app stops, so
 * nothing written after the backup is lost, and a fresh backup is restored
 * there. Its deploy on the target then finds the folders in place.
 */
async function bringFolders(user: User, a: A.App, r: MoveRecord, identity: string | undefined) {
  if (!(await foldersWithData(a)).length) return;
  // Data that came into being after the checks.
  if (!identity) throw new HttpError(400, 'MOVE_BACKUP_KEY_REQUIRED');
  const running = a.status === 'live' && !A.liveSite(a).static;
  // Recorded first: a restart in between must not leave it reading as running.
  // (A static site goes on serving: nothing of it writes to the folders.)
  step(r, 'freeze', { sourceStopped: running || a.status === 'stopped', stoppedApps: running ? [a.slug] : [] });
  if (running) await A.appAction(user, a, 'stop', { move: true });
  if (a.live_deployment_id) await J.stopWorkers(a);
  const jobs = J.runningJobsOf(a);
  if (jobs.length) throw new Error(`a cron job is still running (${jobs.join(', ')})`);
  step(r, 'backup');
  // Read once nothing writes any more: all of it has to travel.
  const data = await foldersWithData(a);
  const b = await backupFolders(a, 'manual', user.id, { move: true });
  if (b?.status !== 'ok' || !b.prefix) throw new Error(`the backup of its persistent folders failed: ${b?.message}`);
  step(r, 'restore');
  // Folders taken off the list keep their data until it is deleted, so they
  // travel too, except one inside (or around) a folder in use: both cannot be
  // mounted. That one, and any past the limit, stays with the original and in
  // the backup.
  const listed = foldersOf(a);
  const rank = (f: { path: string; used: boolean }) => (listed.includes(f.path) ? 0 : f.used ? 1 : 2);
  const folders: string[] = [];
  for (const { path: p } of [...data].sort((x, y) => rank(x) - rank(y)))
    if (folders.length < MAX_FOLDERS && !folders.some((x) => x.startsWith(`${p}/`) || p.startsWith(`${x}/`)))
      folders.push(p);
  const res = await nodes.agentOn<{ left?: string[] }>(
    r.to,
    'POST',
    `/apps/${a.slug}/folders/restore`,
    { source: b.prefix, identity, folders },
    6 * 3600_000,
  );
  if (res.left?.length) throw new Error(`the backup lacks ${res.left.join(', ')}`);
}

/** After a move that gave up: the app runs again where it was, if the move stopped it. Returns what went wrong. */
async function startStopped(user: User, r: MoveRecord): Promise<string> {
  // A failed deploy leaves "live" (its last version), but it is stopped.
  if (r.sourceStopped)
    db.prepare(`UPDATE apps SET status = 'stopped' WHERE slug = ? AND live_deployment_id IS NOT NULL`).run(r.slug);
  if (!r.stoppedApps.includes(r.slug)) return '';
  try {
    await A.appAction(user, A.getApp(r.slug)!, 'start', { move: true });
    step(r, r.phase, { sourceStopped: false, stoppedApps: [] });
    return '';
  } catch (e) {
    log.error('move', `move ${r.slug}: starting it again: ${(e as Error).message}`);
    return ` It did not start again there (${(e as Error).message}): start it.`;
  }
}

const containerOf = (deployment: number | null | undefined) =>
  deployment
    ? ((
        db.prepare('SELECT container FROM deployments WHERE id = ?').get(deployment) as
          { container: string | null } | undefined
      )?.container ?? null)
    : null;

/** Stops an app's live container and its workers on that server (throws when it cannot). */
async function stopAppOn(server: number | null, slug: string, deployment: number | null | undefined) {
  const c = containerOf(deployment);
  if (c) await nodes.agentOn(server, 'POST', `/apps/${slug}/containers/${c}/stop`);
  await nodes.agentOn(server, 'PUT', `/apps/${slug}/workers`, { workers: [] }, 10 * 60_000);
}

/** The original of an app move stops on its old server once nothing is routed to it any more (it is kept). */
async function stopOriginalApp(r: MoveRecord) {
  try {
    await stopAppOn(r.from, r.slug, r.prev?.deployment);
    step(r, r.phase, { sourceStopped: true });
  } catch (e) {
    log.error('move', `move ${r.slug}: stopping the original on ${r.fromName}: ${(e as Error).message}`);
  }
}

// The move itself. `finished` resolves with the deploy's outcome once the
// app runs on the target (its original stopped and kept) or is back where it
// was. `parent`: the service move it is part of. `identity`: for the backup
// of its persistent folders.
async function startAppMove(
  user: User,
  a: A.App,
  to: number | null,
  { parent, identity }: { parent?: string; identity?: string } = {},
) {
  const from = a.server_id ?? null;
  const once_ = once(`app:${a.slug}`);
  // No other deploy of the app until the move is over (apps.ts holdForMove).
  const release = A.holdForMove(a.id);
  const done = () => {
    release();
    once_();
  };
  const oldPorts = [a.port_a, a.port_b];
  let r: MoveRecord | null = null;
  // Back on its server with its own ports (held for it while it was away).
  const back = (rec: MoveRecord) =>
    atomically(() => {
      db.prepare('UPDATE apps SET server_id = ?, port_a = ?, port_b = ? WHERE id = ?').run(
        from,
        a.port_a,
        a.port_b,
        a.id,
      );
      followRouteHosts(a.id, from);
      releasePorts(db, oldPorts);
      rec.switched = false;
      writeMove(db, rec);
    }, rec);
  try {
    r = begin('app', a.slug, from, to, {
      ports: { a: a.port_a, b: a.port_b },
      prev: { deployment: a.live_deployment_id, active: a.active_port },
      ...(parent ? { parent } : {}),
    });
    const rec = r;
    // An unfinished copy an earlier move left there goes first; anything
    // else of that name there is refused (the agent: the app's folder must be new).
    await removeLeftover('app', a.slug, to, leftoverOf(db, 'app', a.slug, to) ?? null);
    await markOriginal(rec);
    // Env and source to the target first (both servers are reachable now).
    const { values } = await nodes.agentOn<{ values: Record<string, string> }>(from, 'GET', `/apps/${a.slug}/env`);
    await createOnTarget(rec, (receipt) =>
      nodes.agentOn(to, 'PUT', `/apps/${a.slug}/env`, { values, receipt }).catch((e) => {
        if ((e as { status?: number }).status === 409)
          throw new HttpError(409, 'MOVE_DESTINATION_EXISTS', { slug: a.slug, server: label(to) });
        throw e;
      }),
    );
    if (!a.repo_url) await copySource(a.slug, from, to);
    await bringFolders(user, a, rec, identity);
    const portA = await allocatePort([], to);
    const portB = await allocatePort([portA], to);
    // The switch: the registry, the old ports held for the original, and the
    // journal, in one transaction (no other resource can take the old ports
    // while it is kept, and a rollback finds them free).
    atomically(() => {
      db.prepare('UPDATE apps SET server_id = ?, port_a = ?, port_b = ? WHERE id = ?').run(to, portA, portB, a.id);
      followRouteHosts(a.id, to);
      holdPorts(db, oldPorts);
      // An app with an address keeps its original serving until the old
      // server's proxy lets go of it: that wait is recorded with the switch
      // and cleared only once the original stopped, so a restart in between
      // leaves it to settleMoves (which stops it then).
      Object.assign(rec, { phase: 'deploy', switched: true, waitingProxy: !!a.domain });
      writeMove(db, rec);
    }, rec);
    audit(user.id, 'app.move', a.slug, `${label(from)} → ${label(to)}`);
    const d = A.enqueueDeploy(A.getApp(a.slug)!, 'manual', user.id, undefined, { skipQuota: true, move: true });
    step(rec, 'deploy', { deploymentId: d.id });
    // When the new copy is live, the old one stops (it is kept); if it fails, back.
    const finished = (async () => {
      let settle = false;
      try {
        const status = await waitDeploy(d.id);
        if (status === 'live') {
          step(rec, 'cleanup');
          // Its workers run on the target now: the old ones stop at once.
          await nodes
            .agentOn(from, 'PUT', `/apps/${a.slug}/workers`, { workers: [] }, 10 * 60_000)
            .catch((e) => log.error('move', `move ${a.slug}: old workers: ${(e as Error).message}`));
          // The deploy confirmed the address on the target; the old server's
          // proxy must have let go of it too before the old copy stops.
          const proxy = a.domain ? await addressFollowed(null, from, to) : null;
          if (proxy) {
            step(rec, 'cleanup', { waitingProxy: true });
            end(
              rec,
              'done',
              rec.sourceStopped
                ? `Moved ${label(from)} → ${label(to)}, but its address did not follow yet: ${proxy}. The original is kept on ${label(from)}, stopped, until you remove it.`
                : `Moved ${label(from)} → ${label(to)}. The original on ${label(from)} keeps serving until the proxy there takes the change (${proxy}), then it stops; it is kept until you remove it.`,
            );
          } else {
            await stopOriginalApp(rec);
            if (rec.sourceStopped) step(rec, 'cleanup', { waitingProxy: false });
            end(
              rec,
              'done',
              `Moved ${label(from)} → ${label(to)}. The original is kept on ${label(from)}, stopped, until you remove it.`,
            );
          }
          settle = true;
        } else {
          back(rec);
          // Only its own copy, and only once no build runs there (the agent
          // refuses otherwise; the next move removes it).
          await dropCreated(rec, 'app');
          const down = await startStopped(user, rec);
          if (down) noteAppMove(db, a.slug, `Moving to ${label(to)} failed; the app stays on ${label(from)}.${down}`);
          await syncProxy().catch((e) => log.error('move', `move ${a.slug}: proxy: ${(e as Error).message}`));
          end(rec, 'failed', `deploy ${status}${down}`);
        }
        return status;
      } finally {
        done();
        // Once its own hold is released (settleMoves may stop a kept original).
        if (settle) await settleMoves().catch((e) => log.error('move', `settle: ${(e as Error).message}`));
      }
    })();
    return { deploymentId: d.id, from, finished };
  } catch (e) {
    if (r) {
      if (r.switched) back(r);
      await dropCreated(r, 'app');
      const text = `${(e as Error).message}${await startStopped(user, r)}`;
      // Nobody waits for the answer of a move with folders (moveApp).
      if (identity && !parent)
        noteAppMove(db, a.slug, `Moving to ${label(to)} failed; the app stays on ${label(from)}: ${text}`);
      end(r, 'failed', text);
    }
    done();
    throw e;
  }
}

// Path-only hosts whose routes are all this app's move with it.
function followRouteHosts(appId: number, to: number | null) {
  db.prepare(
    'UPDATE route_hosts SET server_id = ? WHERE domain IN (SELECT domain FROM app_routes WHERE app_id = ?) AND domain NOT IN (SELECT domain FROM app_routes WHERE app_id != ?)',
  ).run(to, appId, appId);
}

function catchAllFree(a: A.App, to: number | null) {
  if (a.catch_all !== 1) return;
  const h = A.catchAllHolder(to, a.id);
  if (h) throw new HttpError(409, 'MOVE_APP_CATCH_ALL_TAKEN', { app: a.slug, holderName: h.name, holderSlug: h.slug });
}

export async function copySource(slug: string, from: number | null, to: number | null) {
  const r = await nodes.agentOn<{ file: string }>(from, 'POST', `/apps/${slug}/source/archive`, {}, 10 * 60_000);
  // The archive goes through the panel's data dir; a joined target downloads it from there.
  let name = r.file;
  if (!nodes.isHere(from)) {
    const { data } = await nodes.agentOn<{ data: string }>(from, 'POST', '/files/take', { name: r.file }, 10 * 60_000);
    name = `uploads/move-${randomBytes(6).toString('hex')}.tgz`;
    fs.mkdirSync(path.join(config.dataDir, 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(config.dataDir, name), Buffer.from(data, 'base64'), { mode: 0o644 });
  }
  try {
    await nodes.agentOn(to, 'PUT', `/apps/${slug}/source/archive`, { file: name }, 15 * 60_000);
  } finally {
    fs.rmSync(path.join(config.dataDir, name), { force: true });
  }
}

// The deploy's end, however long it takes (its own steps have time limits:
// the build 45 minutes, the proxy's confirmation 3). Giving up earlier would
// put the app back while the deploy could still switch it to the target.
async function waitDeploy(id: number) {
  for (;;) {
    const r = db.prepare('SELECT status FROM deployments WHERE id = ?').get(id) as { status: string } | undefined;
    if (!r || !['waiting', 'queued', 'building'].includes(r.status)) return r?.status ?? 'gone';
    await new Promise((ok) => setTimeout(ok, 1_000));
  }
}

// ---------------- services ----------------

// A service's .env holds its passwords and keys (the database password its
// apps use, Plausible's and Umami's keys that encrypt their data). The copy
// on the target starts with the same ones; only its port and address are
// the target's own.
async function serviceEnv(server: number | null, slug: string): Promise<string | null> {
  const r = await nodes.agentOn<{ services?: Record<string, string> }>(
    server,
    'POST',
    '/backup/env-files',
    { services: [slug] },
    60_000,
  );
  return r.services?.[slug] ?? null;
}

/** Names whose values must be the same on the target (its template's secrets, anything named like one). */
export function changedSecrets(before: string, after: string, templateSecrets: string[] = []): string[] {
  const a = parseEnv(before);
  const b = parseEnv(after);
  const names = new Set([
    ...templateSecrets,
    ...[...a.keys()].filter((k) => /PASSWORD|PASSWD|SECRET|TOKEN|_KEY(_|$)|VAULT/.test(k)),
  ]);
  return [...names].filter((k) => a.has(k) && b.get(k) !== a.get(k)).sort();
}

function identityOf(input: { identity?: unknown }) {
  if (typeof input.identity !== 'string' || !input.identity.includes('AGE-SECRET-KEY-1'))
    throw new HttpError(400, 'MOVE_BACKUP_KEY_REQUIRED');
  return input.identity;
}

async function backupsOn() {
  const { backupStatus } = await import('./backups.ts');
  if (!(await backupStatus()).configured) throw new HttpError(409, 'MOVE_BACKUPS_REQUIRED');
}

const appsUsing = (service: string) =>
  (db.prepare('SELECT * FROM apps').all() as A.App[]).filter((a) => A.linkedServices(a).includes(service));

export async function moveService(user: User, s: S.Service, input: { server?: unknown; identity?: unknown }) {
  S.notInFailover(s);
  const to = target(input.server, s.server_id ?? null);
  const from = s.server_id ?? null;
  await quota.enforce(user, s.owner_id, { kind: 'service', slug: s.slug, server: to });
  const identity = identityOf(input);
  await backupsOn();
  if (s.status !== 'running') throw new HttpError(409, 'MOVE_SERVICE_NOT_RUNNING');
  // Writers outside Hangar cannot be stopped for the backup.
  if (s.public) throw new HttpError(409, 'MOVE_SERVICE_PUBLIC');
  const t = (await S.templates()).find((x) => x.id === s.template);
  if (!t) throw new HttpError(400, 'UNKNOWN_SERVICE_TYPE');
  const apps = appsUsing(s.slug);
  // Every app that follows must be able to (its other services, its project,
  // the catch-all, its owner's servers): checked before anything changes.
  for (const a of apps) await checkAppMove(user, a, to, identity, s.slug);
  const env = await serviceEnv(from, s.slug);
  if (!env) throw new HttpError(409, 'MOVE_SERVICE_ENV_MISSING', { server: label(from) });
  const left = await destination('service', s.slug, to);
  // The checks above awaited: read it again, with no await from here to the
  // journal record (the fence), so the move starts from what is true now.
  admitService(s, apps);
  // Nothing of its apps may be writing outside the freeze: no deploy under
  // way, no cron job running. From here on (no await in between) their
  // deploys, jobs, starts and stops are held until the move is over.
  for (const a of apps) {
    busyForMove(a);
    foldersFree(a);
  }
  const once_ = once(`service:${s.slug}`);
  const holds = apps.map((a) => A.holdForMove(a.id));
  const done = () => {
    for (const release of holds) release();
    once_();
  };
  // The journal record is also the fence: from here on nothing else starts,
  // stops or changes the service (services.ts busy), in any process.
  const r = begin('service', s.slug, from, to, { ports: { a: s.port, b: null } });
  try {
    await markOriginal(r);
  } catch (e) {
    end(r, 'failed', (e as Error).message);
    done();
    throw e;
  }
  audit(user.id, 'service.move', s.slug, `${label(from)} → ${label(to)}`);
  S.setStatus(s.id, 'restoring', `Moving to ${label(to)}…`);
  void (async () => {
    try {
      await removeLeftover('service', s.slug, to, left);
      // Same size and settings on the target (services made before sizes:
      // the preset that fits their memory limit).
      const cur = await S.sizeOf(s).catch(() => ({ size: null, mode: null, memory: null }));
      // Write freeze: its apps stop (they start again on the target), then
      // the backup stops the service's own writers before its snapshot.
      step(r, 'freeze');
      for (const a of apps) {
        const fresh = A.getApp(a.slug);
        if (!fresh || A.liveSite(fresh).static) continue;
        if (fresh.status === 'live') {
          await A.appAction(user, fresh, 'stop', { move: true });
          step(r, 'freeze', { stoppedApps: [...r.stoppedApps, a.slug] });
        }
        // Its workers too, and no cron job may be running on its server: one
        // that does not stop ends the move (it might still write).
        if (fresh.live_deployment_id) await J.stopWorkers(fresh);
      }
      for (const a of apps) {
        const jobs = J.runningJobsOf(a);
        if (jobs.length) throw new Error(`a cron job of ${a.slug} is still running (${jobs.join(', ')})`);
      }
      step(r, 'backup', { sourceStopped: true });
      const b = await S.backupService(s.slug, 'manual', user.id, { freeze: true, move: r.id });
      if (b.status !== 'ok' || !b.prefix) throw new Error(`Backup failed: ${b.message}`);
      // The rest of it stops; a stop that fails ends the move (it might still take writes).
      step(r, 'stop-source');
      await nodes.agentOn(from, 'POST', `/services/${s.slug}/actions/stop`, undefined, 10 * 60_000);
      const port = await allocatePort([], to);
      const memory = cur.memory ?? t.memory;
      const size = cur.size ?? undefined;
      const mode = cur.mode ?? undefined;
      step(r, 'create');
      // Its .env goes to the target first; the agent creates the copy from it.
      const put = await nodes.agentOn<{ services?: Record<string, string> }>(
        to,
        'PUT',
        '/restore/env-files',
        { services: { [s.slug]: env } },
        60_000,
      );
      if (put.services?.[s.slug] !== 'staged') throw new Error(`its .env could not be put on ${label(to)}`);
      await createOnTarget(r, (receipt) =>
        nodes.agentOn(
          to,
          'POST',
          `/services/${s.slug}`,
          {
            template: t.id,
            port,
            memory,
            size,
            mode,
            ...(s.cpus ? { cpus: String(s.cpus) } : {}),
            url: s.domain ? `https://${s.domain}` : `http://127.0.0.1:${port}`,
            restoreEnv: true,
            receipt,
          },
          30 * 60_000,
        ),
      );
      // The same passwords and keys there, or the move stops (the original is kept).
      const changed = changedSecrets(env, (await serviceEnv(to, s.slug)) ?? '', Object.keys(t.secrets ?? {}));
      if (changed.length)
        throw new Error(
          `the copy on ${label(to)} did not keep its passwords and keys (${changed.join(', ')}); update Hangar on that server`,
        );
      step(r, 'restore');
      await nodes.agentOn(to, 'POST', `/services/${s.slug}/restore`, { source: b.prefix, identity }, 6 * 3600_000);
      // The switch: registry, the original's port held for it, journal.
      atomically(() => {
        db.prepare('UPDATE services SET server_id = ?, port = ? WHERE id = ?').run(to, port, s.id);
        holdPorts(db, [s.port]);
        // A web front's address must follow before the original can go:
        // recorded with the switch, cleared once confirmed (restart-safe).
        Object.assign(r, { phase: 'switch', switched: true, waitingProxy: !!s.domain });
        writeMove(db, r);
      }, r);
      S.setStatus(s.id, 'running', `Moved ${label(from)} → ${label(to)}.`);
      // Only a service with an address (a web front) depends on the proxy.
      const proxy = s.domain
        ? await addressFollowed(s.domain, from, to)
        : await syncProxy().then(
            () => null,
            (e) => {
              log.error('move', `move ${s.slug}: proxy: ${(e as Error).message}`);
              return null;
            },
          );
      // Its apps follow (they reach it over a Docker network on the same server).
      step(r, 'apps', proxy ? {} : { waitingProxy: false });
      const failed: string[] = [];
      const behind: string[] = [];
      for (const a of apps) {
        try {
          const m = await startAppMove(user, A.getApp(a.slug)!, to, { parent: r.id, identity });
          const status = await m.finished;
          if (status !== 'live') throw new Error(`its deploy on ${label(to)} ended ${status}`);
        } catch (e) {
          failed.push(`${a.slug}: ${(e as Error).message}`);
          behind.push(a.slug);
          // It stays on the old server without its service: stopped, as the freeze left it.
          if (r.stoppedApps.includes(a.slug))
            db.prepare(`UPDATE apps SET status = 'stopped' WHERE slug = ?`).run(a.slug);
          log.error('move', `move ${a.slug}: ${(e as Error).message}`);
        }
      }
      step(r, 'cleanup');
      // The original stays (stopped) in every case: an admin removes it once
      // nothing depends on it any more (removeKept), or starts it again.
      if (failed.length || proxy) {
        step(r, 'cleanup', { waitingApps: behind, waitingProxy: !!proxy });
        const apps = failed.length
          ? `these apps did not follow and are stopped on ${label(from)}: ${failed.join('; ')}. Move them to ${label(to)}.`
          : '';
        const address = proxy ? `its address did not follow yet: ${proxy}.` : '';
        const text =
          `Moved ${label(from)} → ${label(to)}, but ${apps || address}` +
          (apps && address ? ` Also, ${address}` : '') +
          ` The original of the service is kept on ${label(from)}, stopped; it can be removed once ${apps && address ? 'both are' : 'that is'} sorted out.`;
        S.setStatus(s.id, 'running', text);
        end(r, 'failed', text);
      } else {
        const text = `Moved ${label(from)} → ${label(to)}. The original is kept on ${label(from)}, stopped, until you remove it.`;
        S.setStatus(s.id, 'running', text);
        end(r, 'done', text);
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (r.switched) {
        // Only the steps after the switch get here: it runs on the target.
        end(r, 'failed', msg);
        return;
      }
      // The original is still there: start it and its apps again.
      const started = await startAgain(r, `/services/${s.slug}/actions/start`);
      const notStarted: string[] = [];
      for (const slug of r.stoppedApps) {
        const a = A.getApp(slug);
        if (!a) continue;
        await A.appAction(user, a, 'start', { move: true }).catch((err) => {
          notStarted.push(slug);
          log.error('move', `move ${s.slug}: starting ${slug} again: ${(err as Error).message}`);
        });
      }
      await dropCreated(r, 'service');
      const extra = notStarted.length ? ` Start these apps again: ${notStarted.join(', ')}.` : '';
      if (started) S.setStatus(s.id, 'running', `The move failed; the service stayed where it was: ${msg}${extra}`);
      else
        S.setStatus(
          s.id,
          'error',
          `The move failed and the service did not start again on ${label(from)}: start it there. ${msg}${extra}`,
        );
      // Left out of the proxy while it was "restoring" (projects.ts syncProxy).
      await syncProxy().catch(() => {});
      end(r, 'failed', msg);
    } finally {
      done();
    }
  })();
  return { from: label(from), to: label(to), apps: apps.map((a) => a.slug) };
}

/**
 * A service move's admission, read again right before its fence: still
 * where it was, running, private, no other operation on it, and the same
 * apps using it (the ones its checks approved and the freeze will stop).
 */
function admitService(s: S.Service, apps: A.App[]) {
  const now = S.getService(s.slug);
  if (!now || !same(now.server_id, s.server_id)) throw new HttpError(409, 'MOVE_CHANGED_MEANWHILE');
  if (S.serviceBusy(s.slug)) throw new HttpError(409, 'SERVICE_BUSY');
  if (now.status !== 'running') throw new HttpError(409, 'MOVE_SERVICE_NOT_RUNNING');
  if (now.public) throw new HttpError(409, 'MOVE_SERVICE_PUBLIC');
  const users = appsUsing(s.slug);
  const was = apps.map((a) => `${a.slug}@${a.server_id ?? ''}`).sort();
  const is = users.map((a) => `${a.slug}@${a.server_id ?? ''}`).sort();
  if (was.join() !== is.join()) throw new HttpError(409, 'MOVE_CHANGED_MEANWHILE');
}

/** Refuses a service move while one of its apps is deploying or running a cron job. */
function busyForMove(a: A.App) {
  if (db.prepare(`SELECT 1 FROM deployments WHERE app_id = ? AND status IN ('queued', 'building')`).get(a.id))
    throw new HttpError(409, 'MOVE_APP_DEPLOYING', { app: a.slug });
  const jobs = J.runningJobsOf(a);
  if (jobs.length) throw new HttpError(409, 'MOVE_APP_JOB_RUNNING', { app: a.slug, job: jobs[0] });
}

/**
 * After a switch, the address follows: every server's proxy took its list
 * and the target serves the domain (the revision this sync sent). Null when
 * it did, else why not: the caller then keeps the original.
 */
async function addressFollowed(domain: string | null, from: number | null, to: number | null): Promise<string | null> {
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

// ---------------- Supabase projects ----------------

/**
 * Whether point-in-time recovery is on for the project where it is now. A
 * status that cannot be read (or a damaged PITR marker) refuses the move:
 * "unknown" is never taken for "off", which would end the archive silently.
 */
async function pitrAtSource(slug: string, from: number | null): Promise<boolean> {
  let st: { state?: string; enabled?: boolean; issues?: string[]; markerError?: string | null };
  try {
    st = await nodes.agentOn(from, 'GET', `/projects/${slug}/pitr`, undefined, 120_000);
  } catch (e) {
    throw new HttpError(409, 'MOVE_PITR_UNKNOWN', { detail: (e as Error).message.slice(0, 300) });
  }
  if (st?.issues?.includes('marker'))
    throw new HttpError(409, 'MOVE_PITR_UNKNOWN', { detail: String(st.markerError ?? 'damaged marker').slice(0, 300) });
  return st?.enabled === true;
}

/** How many customized Auth e-mails the move has to bring along (an older Hangar there has none). */
async function mailsAtSource(slug: string, from: number | null): Promise<number> {
  try {
    const r = await nodes.agentOn<{ templates?: { customized: boolean; enabled?: boolean }[] }>(
      from,
      'GET',
      `/projects/${slug}/mail-templates`,
      undefined,
      120_000,
    );
    return (r?.templates ?? []).filter((t) => t.customized || t.enabled).length;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return 0;
    throw e;
  }
}

/** A move's original waits until PITR runs on the target: does it now (on, with a base of its own period)? */
async function pitrEstablished(r: MoveRecord): Promise<boolean> {
  const st = await nodes
    .agentOn<{ enabled?: boolean; windows?: { current?: boolean; bases?: number }[] }>(
      r.to,
      'GET',
      `/projects/${r.slug}/pitr`,
      undefined,
      120_000,
    )
    .catch(() => null);
  return !!st?.enabled && !!st.windows?.some((w) => w.current && (w.bases ?? 0) > 0);
}

export async function moveProject(user: User, p: Project, input: { server?: unknown; identity?: unknown }) {
  const to = target(input.server, p.server_id ?? null);
  const from = p.server_id ?? null;
  projectNotProtected(p);
  await quota.enforce(user, p.owner_id, { kind: 'project', slug: p.slug, server: to });
  const identity = identityOf(input);
  await backupsOn();
  if (p.status !== 'running') throw new HttpError(409, 'MOVE_PROJECT_NOT_RUNNING');
  if (!p.domain) throw new HttpError(400, 'MOVE_PROJECT_NO_DOMAIN');
  const left = await destination('project', p.slug, to);
  const pitrOn = await pitrAtSource(p.slug, from);
  const mails = await mailsAtSource(p.slug, from);
  // The checks above awaited: read it again, with no await from here to the
  // journal record (the fence).
  const now = getProject(p.slug);
  if (!now || !same(now.server_id, from) || now.domain !== p.domain) throw new HttpError(409, 'MOVE_CHANGED_MEANWHILE');
  if (projectBusy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  if (now.status !== 'running') throw new HttpError(409, 'MOVE_PROJECT_NOT_RUNNING');
  const done = once(`project:${p.slug}`);
  // The journal record is also the fence: from here on nothing else starts,
  // stops or changes the project (projects.ts busy), in any process.
  const r = begin('project', p.slug, from, to, { ports: { a: p.gw_port, b: null } });
  try {
    await markOriginal(r);
  } catch (e) {
    end(r, 'failed', (e as Error).message);
    done();
    throw e;
  }
  audit(user.id, 'project.move', p.slug, `${label(from)} → ${label(to)}`);
  setProjectStatus(p.id, 'restoring', `Moving to ${label(to)}…`);
  void (async () => {
    const { backupProject } = await import('./backups.ts');
    try {
      await removeLeftover('project', p.slug, to, left);
      // Write freeze: the whole project stops (no API, no clients); the
      // backup starts its database alone for the dump and stops it again.
      step(r, 'stop-source', { sourceStopped: true });
      await nodes.agentOn(from, 'POST', `/projects/${p.slug}/actions/stop`, undefined, 10 * 60_000);
      step(r, 'backup');
      const b = await backupProject(p.slug, 'manual', user.id, { move: r.id });
      if (b.status !== 'ok' || !b.prefix) throw new Error(`Backup failed: ${b.message}`);
      const gwPort = await allocatePort([], to);
      step(r, 'restore');
      // Strict acceptance (agent backup.ts): the backup's row counts are
      // required and every counted row must be back, failed rules on Auth,
      // Storage and Vault tables fail it, and Vault's secrets must decrypt.
      const res = await createOnTarget(r, (receipt) =>
        nodes.agentOn<{ report: string[]; strict?: boolean; mailTemplates?: number }>(
          to,
          'POST',
          `/projects/${p.slug}/restore`,
          { source: b.prefix, identity, gwPort, publicUrl: publicUrl(p), keepKeys: true, receipt, strict: true },
          6 * 3600_000,
        ),
      );
      if (res.strict !== true)
        throw new Error(`Hangar on ${label(to)} cannot check a move's restore strictly; update Hangar on that server`);
      if (mails && res.mailTemplates !== mails)
        throw new Error(
          `Hangar on ${label(to)} did not bring back the ${mails} customized Auth e-mail(s); update Hangar on that server`,
        );
      const extra = (
        db.prepare('SELECT domain FROM project_domains WHERE project_id = ?').all(p.id) as { domain: string }[]
      ).map((x) => x.domain);
      if (extra.length)
        await nodes.agentOn(to, 'PUT', `/projects/${p.slug}/domains`, { publicUrl: publicUrl(p), extraHosts: extra });
      // The switch: registry, the original's gateway port held for it, journal.
      // What the kept original waits for is recorded with it, before it is
      // known: the address following and, with PITR on, PITR running on the
      // target. Each is cleared only once confirmed below, so a restart in
      // between leaves the original unremovable until settleMoves sees both.
      atomically(() => {
        db.prepare('UPDATE projects SET server_id = ?, gw_port = ? WHERE id = ?').run(to, gwPort, p.id);
        holdPorts(db, [p.gw_port]);
        Object.assign(r, { phase: 'switch', switched: true, waitingProxy: true, waitingPitr: pitrOn });
        writeMove(db, r);
      }, r);
      const kept = `The original is kept on ${label(from)}, stopped, until you remove it.`;
      setProjectStatus(
        p.id,
        'running',
        `Moved ${label(from)} → ${label(to)}. ${(res.report ?? []).join('; ')}. ${kept}`,
      );
      const proxy = await addressFollowed(p.domain, from, to);
      if (!proxy) step(r, r.phase, { waitingProxy: false });
      // Point-in-time recovery: the copy on the target is a new database, so
      // it gets its own archive there (a new archive period with a new base);
      // the old period stays in the bucket, and the original's waiting WAL is
      // uploaded when it is removed (or the removal is refused). Until the new
      // base is there, the original cannot be removed (removeKept):
      // continuity is not given up without a word.
      let pitrNote = '';
      let pitrFailed: string | null = null;
      if (pitrOn) {
        const on = await nodes
          .agentOn<{ base?: { finishedAt?: string } }>(
            to,
            'PUT',
            `/projects/${p.slug}/pitr`,
            { enabled: true },
            60 * 60_000,
          )
          .then(
            (x) => ({ ok: true as const, at: x?.base?.finishedAt ?? null }),
            (e: Error) => ({ ok: false as const, error: e.message }),
          );
        if (on.ok) {
          // On there, with its first base backup: confirmed.
          step(r, r.phase, { waitingPitr: false });
          pitrNote = ` Point-in-time recovery: moments up to the stop on ${label(from)} come from the earlier archive period, moments from ${on.at ?? 'the new base backup'} on from the new one on ${label(to)} (the project was stopped in between).`;
        } else {
          log.error('move', `move ${p.slug}: point-in-time recovery: ${on.error}`);
          pitrFailed = `${proxy ? 'Point-in-time recovery' : 'point-in-time recovery'} could not be turned on on ${label(to)}: ${on.error}. Moments up to the stop on ${label(from)} can still be restored from the earlier archive period; nothing after the move is archived until it is on. Turn it on for the project.`;
        }
      }
      step(r, 'cleanup');
      if (proxy || pitrFailed) {
        // Kept (stopped) in any case; it can be removed once the address is
        // served on the target and PITR runs there (settleMoves, removeKept).
        step(r, 'cleanup', { waitingProxy: !!proxy, waitingPitr: !!pitrFailed });
        const waits = [proxy ? 'the address follows' : '', pitrFailed ? 'point-in-time recovery runs there' : '']
          .filter(Boolean)
          .join(' and ');
        const text = [
          proxy
            ? `Moved ${label(from)} → ${label(to)}, but its address did not follow yet: ${proxy}.`
            : `Moved ${label(from)} → ${label(to)}, but`,
          pitrFailed ?? pitrNote.trim(),
          `The original is kept on ${label(from)}, stopped; it can be removed once ${waits}.`,
        ]
          .filter(Boolean)
          .join(' ');
        setProjectStatus(p.id, 'running', text);
        end(r, 'failed', text);
        return;
      }
      if (pitrNote)
        setProjectStatus(
          p.id,
          'running',
          `Moved ${label(from)} → ${label(to)}. ${(res.report ?? []).join('; ')}.${pitrNote} ${kept}`,
        );
      end(r, 'done', `Moved ${label(from)} → ${label(to)}.${pitrNote} ${kept}`);
    } catch (e) {
      const msg = (e as Error).message;
      if (r.switched) {
        end(r, 'failed', msg);
        return;
      }
      const started = await startAgain(r, `/projects/${p.slug}/actions/start`);
      await dropCreated(r, 'project');
      if (started) setProjectStatus(p.id, 'running', `The move failed; the project stayed where it was: ${msg}`);
      else
        setProjectStatus(
          p.id,
          'error',
          `The move failed and the project did not start again on ${label(from)}: start it there. ${msg}`,
        );
      // Left out of the proxy while it was "restoring" (projects.ts syncProxy).
      await syncProxy().catch(() => {});
      end(r, 'failed', msg);
    } finally {
      done();
    }
  })();
  return { from: label(from), to: label(to) };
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
