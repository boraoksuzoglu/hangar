// Moves: the journal, the destination and what every kind of move does.

import { randomBytes } from 'node:crypto';
import { db } from '../../lib/db.ts';
import { HttpError } from '../../lib/errors.ts';
import * as A from '../../apps/apps.ts';
import * as nodes from '../nodes.ts';
import * as J from '../../apps/jobs.ts';
import { keptOn, leftoverGone, leftoverOf, writeMove, type MoveKind, type MoveRecord } from '../move-journal.ts';
import { log } from '../../../../agent/src/lib/log.ts';

export const label = (id: number | null) => nodes.serverName(id) ?? nodes.mainLabel();

export const same = (a: number | null | undefined, b: number | null | undefined) => (a ?? null) === (b ?? null);

export const moving = new Set<string>();

export function target(input: unknown, current: number | null) {
  const t = nodes.resolveServer(input);
  if ((t ?? null) === (current ?? null)) throw new HttpError(400, 'MOVE_SAME_SERVER');
  if (current && !nodes.isOnline(current))
    throw new HttpError(409, 'MOVE_SOURCE_SERVER_OFFLINE', { server: label(current) });
  return t;
}

export function once(key: string) {
  if (moving.has(key)) throw new HttpError(409, 'MOVE_IN_PROGRESS');
  moving.add(key);
  return () => moving.delete(key);
}

/**
 * One SQLite transaction: a resource's placement, the ports held for the
 * copy it leaves and the journal's step commit together, so a crash can
 * never leave the registry on one server and the journal on the other.
 */
export function atomically(fn: () => void, ...records: MoveRecord[]) {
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

export function begin(
  kind: MoveKind,
  slug: string,
  from: number | null,
  to: number | null,
  extra: Partial<MoveRecord> = {},
) {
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

export function step(r: MoveRecord, phase: string, patch: Partial<MoveRecord> = {}) {
  Object.assign(r, { phase }, patch);
  writeMove(db, r);
}

export function end(r: MoveRecord, status: 'done' | 'failed', message = '') {
  Object.assign(r, { status, message, finishedAt: new Date().toISOString() });
  if (status === 'done') r.phase = 'done';
  writeMove(db, r);
}

// ---------------- destination ----------------

/** A copy an earlier move keeps there is never replaced by a move: it is removed (or started again) first. */
export function keptThere(kind: MoveKind, slug: string, to: number | null) {
  if (keptOn(db, kind, slug, to)) throw new HttpError(409, 'MOVE_DESTINATION_KEPT', { slug, server: label(to) });
}

/**
 * Nothing of this name may be on the target already, unless an earlier move
 * left its unfinished copy there (its journal record and receipt say so):
 * that copy is removed first. Anything else is refused before anything
 * changes; so is a copy whose record predates receipts (by hand).
 */
export async function destination(kind: 'service' | 'project', slug: string, to: number | null) {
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

export async function removeLeftover(kind: MoveKind, slug: string, to: number | null, left: MoveRecord | null) {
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
export async function createOnTarget<T>(r: MoveRecord, call: (receipt: string) => Promise<T>): Promise<T> {
  step(r, r.phase, { created: true });
  try {
    return await call(r.id);
  } catch (e) {
    if ((e as { status?: number }).status === 409) step(r, r.phase, { created: false });
    throw e;
  }
}

export async function dropCreated(r: MoveRecord, kind: MoveKind) {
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
export async function markOriginal(r: MoveRecord) {
  try {
    await nodes.agentOn(r.from, 'PUT', `/origins/${r.kind}s/${r.slug}`, { mark: r.id }, 60_000);
  } catch (e) {
    throw new HttpError(409, 'MOVE_ORIGIN_MARK_FAILED', { server: r.fromName, detail: (e as Error).message });
  }
  step(r, r.phase, { marked: true });
}

/** The source again after a move that gave up; false when it did not start. */
export async function startAgain(r: MoveRecord, path: string, server: number | null = r.from) {
  return nodes
    .agentOn(server, 'POST', path, undefined, 10 * 60_000)
    .then(() => true)
    .catch((e) => {
      log.error('move', `move ${r.slug}: starting it on ${label(server)}: ${(e as Error).message}`);
      return false;
    });
}

/** Refuses a service move while one of its apps is deploying or running a cron job. */
export function busyForMove(a: A.App) {
  if (db.prepare(`SELECT 1 FROM deployments WHERE app_id = ? AND status IN ('queued', 'building')`).get(a.id))
    throw new HttpError(409, 'MOVE_APP_DEPLOYING', { app: a.slug });
  const jobs = J.runningJobsOf(a);
  if (jobs.length) throw new HttpError(409, 'MOVE_APP_JOB_RUNNING', { app: a.slug, job: jobs[0] });
}
