// A durable record of every move between servers (move.ts), kept in kv
// "moves". A move runs in the core's memory; the record says how far it got,
// so that after a restart of the core the half-done move is not forgotten
// (reconcileMoves, at boot), a running move fences its resource for every
// other operation (runningMove), and a copy it left on a server is known to
// be Hangar's own:
// - leftoverOf: the unfinished copy of a move that never switched to it
//   (it never served anything); the next move there removes it.
// - keptCopy: the original a move switched away from (kept, stopped, until
//   an admin removes it or starts it again), or the moved copy a "start the
//   original again" left on the target. Nothing removes these by itself.
//
// No imports of the live database: the functions take it, so recover.ts and
// the tests can use them on any database.

import type { DatabaseSync } from 'node:sqlite';

export type MoveKind = 'app' | 'service' | 'project';

export type MoveRecord = {
  id: string;
  kind: MoveKind;
  slug: string;
  from: number | null;
  to: number | null;
  fromName: string;
  toName: string;
  // checks, freeze, backup, stop-source, create, restore, switch, apps,
  // cleanup, deploy (app moves; freeze, backup and restore only with
  // persistent folders), done
  phase: string;
  status: 'running' | 'done' | 'failed' | 'interrupted';
  // The copy on `to` was made by this move (asked for: it may exist).
  created: boolean;
  // Its copies carry the move's id as the agent's receipt (agent
  // receipts.ts); records from before receipts do not.
  receipts?: boolean;
  // The registry points at `to`.
  switched: boolean;
  // The original on `from` was stopped by this move / removed after it.
  sourceStopped: boolean;
  sourceDeleted: boolean;
  // Apps stopped for the write freeze of a service move; of an app move: the
  // app itself, stopped for the backup of its persistent folders.
  stoppedApps: string[];
  // A service move whose apps did not all follow: the ones still on `from`.
  // Its original there cannot be removed until this is empty (move.ts
  // settleMoves, removeKept).
  waitingApps?: string[];
  // Switched, but the proxy had not taken its address over: the original on
  // `from` cannot be removed until a later sync confirms it (move.ts
  // settleMoves; an app's original keeps serving until then).
  waitingProxy?: boolean;
  // Switched, but point-in-time recovery (on at `from`) could not be turned
  // on at `to`: the original cannot be removed until it runs there (move.ts
  // settleMoves, removeKept).
  waitingPitr?: boolean;
  // The original's ports on `from` (an app's two; a service's port and a
  // project's gateway port as `a`), held for it while it is kept.
  ports?: { a: number | null; b: number | null };
  // The copy's ports on `to`, held for it while it is kept there after a
  // "start the original again".
  targetPorts?: { a: number | null; b: number | null };
  // App moves: the deployment that builds it on `to`, and what ran on `from`.
  deploymentId?: number;
  prev?: { deployment: number | null; active: number | null };
  // The original on `from` carries the move's id as its mark (agent
  // receipts.ts markOrigin): only that folder can be removed in its name.
  marked?: boolean;
  // An app move made by a service move (that move's id): it goes back with it.
  parent?: string;
  // "Start the original again": the registry points at `from` again; the
  // copy on `to` is kept, stopped.
  reverted?: boolean;
  startedAt: string;
  finishedAt?: string;
  message?: string;
  // Bumped on every write (writeMove): a writer that read the record before
  // an await saves its change only if nobody wrote it since (patchMove).
  rev?: number;
};

const KEY = 'moves';
const KEEP_FINISHED = 50;
const same = (a: number | null | undefined, b: number | null | undefined) => (a ?? null) === (b ?? null);

export function readMoves(db: DatabaseSync): MoveRecord[] {
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as MoveRecord[]) : [];
  } catch {
    return []; // no kv table (a bare test database) or a damaged value
  }
}

// A record that still vouches for a copy on a server is never dropped.
const matters = (r: MoveRecord) => r.status === 'running' || !!keptCopy(r) || (r.created && !r.switched);

function writeAll(db: DatabaseSync, all: MoveRecord[]) {
  const kept = all.filter(matters);
  const finished = all.filter((r) => !matters(r)).slice(0, KEEP_FINISHED);
  // Newest first.
  const keep = [...kept, ...finished].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    KEY,
    JSON.stringify(keep),
  );
}

/**
 * The move of this resource that is running, if any: the operation fence.
 * The journal is in the registry, so a `./hangar` CLI process sees it too
 * (the move's own in-memory holds are only the core's). While it runs,
 * nothing else may start, stop, change or delete the resource.
 */
export function runningMove(db: DatabaseSync, kind: MoveKind, slug: string): MoveRecord | undefined {
  return readMoves(db).find((r) => r.status === 'running' && r.kind === kind && r.slug === slug);
}

/** An app is held by its own running move or by that of a service it uses. */
export function appInRunningMove(db: DatabaseSync, slug: string, services: string[]): boolean {
  return readMoves(db).some(
    (r) =>
      r.status === 'running' &&
      ((r.kind === 'app' && r.slug === slug) || (r.kind === 'service' && services.includes(r.slug))),
  );
}

/** Saves (inserts or replaces) one record; its `rev` goes past the stored one's. */
export function writeMove(db: DatabaseSync, r: MoveRecord) {
  const all = readMoves(db);
  r.rev = (all.find((x) => x.id === r.id)?.rev ?? 0) + 1;
  writeAll(db, [r, ...all.filter((x) => x.id !== r.id)]);
}

/**
 * Compare-and-set: applies `patch` to the stored record only if it is still
 * at `rev` (nobody wrote it since the caller read it). Returns the saved
 * record, or null when it changed or is gone; the caller then reads it again
 * rather than writing back what it saw before its await (a "start the
 * original again" may have finished meanwhile). Synchronous: nothing else in
 * the core runs between the read and the write.
 */
export function patchMove(db: DatabaseSync, id: string, rev: number | undefined, patch: Partial<MoveRecord>) {
  const cur = readMoves(db).find((x) => x.id === id);
  if (!cur || (cur.rev ?? 0) !== (rev ?? 0)) return null;
  const next = { ...cur, ...patch };
  writeMove(db, next);
  return next;
}

/**
 * The finished move whose unfinished copy of this resource is on `server`:
 * a destination it created (marked with its receipt) and never switched to,
 * so it never served anything. A later move there may remove it. Anything
 * else on that server with this name is not Hangar's to remove.
 */
export function leftoverOf(db: DatabaseSync, kind: MoveKind, slug: string, server: number | null) {
  return readMoves(db).find(
    (r) =>
      r.kind === kind &&
      r.slug === slug &&
      r.status !== 'running' &&
      same(r.to, server) &&
      r.created &&
      !r.switched &&
      !r.reverted,
  );
}

/** The unfinished copy was removed: the record no longer vouches for one. */
export function leftoverGone(db: DatabaseSync, r: MoveRecord) {
  r.created = false;
  writeMove(db, r);
}

export type KeptCopy = { server: number | null; serverName: string; role: 'original' | 'copy' };

/**
 * The copy a finished move keeps on a server: the original it switched away
 * from (until an admin removes it, or starts it again), or, after "start the
 * original again", the moved copy on the target. Null when it keeps none.
 */
export function keptCopy(r: MoveRecord): KeptCopy | null {
  if (r.status === 'running') return null;
  if (r.switched && !r.sourceDeleted) return { server: r.from, serverName: r.fromName, role: 'original' };
  if (r.reverted && r.created) return { server: r.to, serverName: r.toName, role: 'copy' };
  return null;
}

/** Moves that keep a copy (of one resource, or all), newest first. */
export function keptMoves(db: DatabaseSync, kind?: MoveKind, slug?: string): MoveRecord[] {
  return readMoves(db).filter(
    (r) => (!kind || r.kind === kind) && (slug === undefined || r.slug === slug) && !!keptCopy(r),
  );
}

/** The move that keeps a copy of this resource on `server`, if one does. */
export function keptOn(db: DatabaseSync, kind: MoveKind, slug: string, server: number | null) {
  return keptMoves(db, kind, slug).find((r) => same(keptCopy(r)!.server, server));
}

/** An app has no status message: a move that gave up is told on its page as a failed deployment. */
export function noteAppMove(db: DatabaseSync, slug: string, text: string) {
  db.prepare(
    `INSERT INTO deployments (app_id, status, trigger, error, finished_at)
       SELECT id, 'failed', 'manual', ?, datetime('now') FROM apps WHERE slug = ?`,
  ).run(text.slice(0, 2000), slug);
}

function deploymentStatus(db: DatabaseSync, id: number | undefined): string | null {
  if (!id) return null;
  try {
    return (
      (db.prepare('SELECT status FROM deployments WHERE id = ?').get(id) as { status: string } | undefined)?.status ??
      null
    );
  } catch {
    return null; // no deployments table (a bare test database)
  }
}

const TABLE: Record<Exclude<MoveKind, 'app'>, 'services' | 'projects'> = {
  service: 'services',
  project: 'projects',
};

// "Start the original again" (move/kept.ts startOriginal) cut off by a restart.
function revertText(r: MoveRecord): string {
  const where = r.switched ? r.toName : r.fromName;
  return `Starting the original on ${r.fromName} again was interrupted by a restart of Hangar (step: ${r.phase}). Hangar points at the copy on ${where}: check that it runs there and start it if needed.`;
}

function interruptedText(r: MoveRecord): string {
  const step = `step: ${r.phase}`;
  if (r.phase.startsWith('revert')) return revertText(r);
  if (!r.switched) {
    const parts = [
      `Moving to ${r.toName} was interrupted by a restart of Hangar (${step}). It is still on ${r.fromName}.`,
    ];
    if (r.sourceStopped || r.phase === 'freeze' || r.phase === 'backup')
      parts.push(`It may be stopped there: start it.`);
    if (r.stoppedApps.length) parts.push(`Start these apps again: ${r.stoppedApps.join(', ')}.`);
    if (r.created) parts.push(`Its unfinished copy on ${r.toName} is removed by the next move there.`);
    return parts.join(' ');
  }
  const parts = [
    `Moved to ${r.toName}, but a restart of Hangar interrupted the end of the move (${step}). Check that it runs there.`,
  ];
  if (!r.sourceDeleted) parts.push(`The original is kept on ${r.fromName}, stopped, until you remove it.`);
  // Recorded with the switch, cleared only once confirmed (move.ts).
  if (r.waitingPitr)
    parts.push(
      `Point-in-time recovery may not be on there yet: turn it on for the project; the original can be removed once it runs there.`,
    );
  if (r.phase === 'apps' && r.stoppedApps.length)
    parts.push(`Its apps may not have followed: move them to ${r.toName} (${r.stoppedApps.join(', ')}).`);
  return parts.join(' ');
}

/**
 * At boot nothing runs, so every move still marked running was cut off by
 * the restart. Resources that had not switched are where they were (their
 * transient status is already an error, recover.ts); the message says what
 * to do. An app move cut off during its deploy goes back to its old server
 * in the registry (its old container never stopped, unless its persistent
 * folders moved: then it is left stopped, and says so).
 */
/** Where the registry has a service or project now (undefined: not there, or no such table). */
function placement(db: DatabaseSync, kind: Exclude<MoveKind, 'app'>, slug: string): number | null | undefined {
  try {
    const row = db.prepare(`SELECT server_id FROM ${TABLE[kind]} WHERE slug = ?`).get(slug) as
      { server_id: number | null } | undefined;
    return row ? (row.server_id ?? null) : undefined;
  } catch {
    return undefined; // a bare test database
  }
}

export function reconcileMoves(db: DatabaseSync): MoveRecord[] {
  const out: MoveRecord[] = [];
  for (const r of readMoves(db).filter((x) => x.status === 'running')) {
    r.status = 'interrupted';
    r.finishedAt = new Date().toISOString();
    if (r.kind !== 'app') {
      // The registry's placement is the truth (the switch and its journal
      // step are one transaction; records from before that may disagree).
      const at = placement(db, r.kind, r.slug);
      if (at !== undefined && !same(r.from, r.to)) {
        if (same(at, r.to)) r.switched = true;
        else if (same(at, r.from)) r.switched = false;
      }
    }
    if (r.kind === 'app' && r.phase.startsWith('revert')) {
      // Its switch back is one transaction: the registry is either way whole.
      r.message = revertText(r);
    } else if (r.kind === 'app') {
      // Its deploy on `to` went live before the restart: it is there now.
      if (r.phase === 'deploy' && deploymentStatus(db, r.deploymentId) === 'live') r.phase = 'cleanup';
      if (r.phase !== 'cleanup' && r.ports) {
        db.prepare('UPDATE apps SET server_id = ?, port_a = ?, port_b = ? WHERE slug = ?').run(
          r.from,
          r.ports.a,
          r.ports.b,
          r.slug,
        );
        // Its path-only hosts follow it back (as move/app.ts followRouteHosts).
        db.prepare(
          `UPDATE route_hosts SET server_id = ? WHERE domain IN (SELECT r.domain FROM app_routes r JOIN apps a ON a.id = r.app_id WHERE a.slug = ?)
             AND domain NOT IN (SELECT r.domain FROM app_routes r JOIN apps a ON a.id = r.app_id WHERE a.slug != ?)`,
        ).run(r.from, r.slug, r.slug);
        r.switched = false;
        r.message = `Moving to ${r.toName} was interrupted by a restart of Hangar; the app stays on ${r.fromName}. A copy on ${r.toName} may be left: the next move there replaces it.`;
        if (r.sourceStopped && r.prev?.deployment)
          db.prepare(`UPDATE apps SET status = 'stopped' WHERE slug = ?`).run(r.slug);
        // Not one that was stopped before (by its user, or by the move of a service it uses).
        if (r.stoppedApps.includes(r.slug)) {
          r.message += ' It was stopped for the move: start it.';
          noteAppMove(db, r.slug, r.message);
        }
      } else
        r.message = `Moved to ${r.toName}; a restart of Hangar interrupted the end of the move. The original is kept on ${r.fromName}${r.sourceStopped ? ', stopped,' : ' (it may still be running there)'} until you remove it.`;
    } else {
      r.message = interruptedText(r);
      // "Start the original again" cut off: whichever copy the registry has,
      // nothing confirmed that it runs (the moved copy may have been stopped,
      // the original not started yet). Never left reading as running: the
      // other copy could then be removed as if this one ran (removeBlockers).
      const status = r.phase.startsWith('revert') ? `status = 'error', ` : '';
      db.prepare(`UPDATE ${TABLE[r.kind]} SET ${status}status_message = ? WHERE slug = ?`).run(r.message, r.slug);
    }
    writeMove(db, r);
    out.push(r);
  }
  return out;
}
