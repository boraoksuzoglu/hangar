// A durable record of every move between servers (move.ts), kept in kv
// "moves". A move runs in the core's memory; the record says how far it got,
// so that after a restart of the core the half-done move is not forgotten
// (reconcileMoves, at boot) and a copy it left on a server is known to be
// Hangar's own (leftoverOf): only such a copy may be removed by a later move.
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
  // cleanup, deploy (app moves), done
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
  // Apps stopped for the write freeze of a service move.
  stoppedApps: string[];
  // A service move whose apps did not all follow: the ones still on `from`.
  // Its original there is kept until this is empty (move.ts settleMoves).
  waitingApps?: string[];
  // Switched, but the proxy had not taken its address over: the original on
  // `from` is kept until a later sync confirms it (move.ts settleMoves).
  waitingProxy?: boolean;
  // Switched, but point-in-time recovery (on at `from`) could not be turned
  // on at `to`: the original is kept until it runs there (move.ts settleMoves).
  waitingPitr?: boolean;
  // App moves: the app's ports on `from`, and the deployment that builds it on `to`.
  ports?: { a: number | null; b: number | null };
  deploymentId?: number;
  startedAt: string;
  finishedAt?: string;
  message?: string;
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

function writeAll(db: DatabaseSync, all: MoveRecord[]) {
  const running = all.filter((r) => r.status === 'running');
  const finished = all.filter((r) => r.status !== 'running').slice(0, KEEP_FINISHED);
  // Newest first; records with a leftover copy stay as long as they matter.
  const keep = [...running, ...finished].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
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

/** Saves (inserts or replaces) one record. */
export function writeMove(db: DatabaseSync, r: MoveRecord) {
  writeAll(db, [r, ...readMoves(db).filter((x) => x.id !== r.id)]);
}

/**
 * The finished move whose copy of this resource is on `server`, if Hangar
 * left one there: a destination it created and never switched to, or an
 * original it switched away from and could not delete. Anything else on
 * that server with this name is not Hangar's to remove.
 */
export function leftoverOf(db: DatabaseSync, kind: MoveKind, slug: string, server: number | null) {
  return readMoves(db).find(
    (r) =>
      r.kind === kind &&
      r.slug === slug &&
      r.status !== 'running' &&
      ((same(r.to, server) && r.created && !r.switched) || (same(r.from, server) && r.switched && !r.sourceDeleted)),
  );
}

/** A leftover copy was removed: the record no longer vouches for one. */
export function leftoverGone(db: DatabaseSync, r: MoveRecord, server: number | null) {
  if (same(r.to, server) && !r.switched) r.created = false;
  else r.sourceDeleted = true;
  writeMove(db, r);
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

function interruptedText(r: MoveRecord): string {
  const step = `step: ${r.phase}`;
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
  if (!r.sourceDeleted) parts.push(`The old copy on ${r.fromName} may still be there (stopped).`);
  if (r.phase === 'apps' && r.stoppedApps.length)
    parts.push(`Its apps may not have followed: move them to ${r.toName} (${r.stoppedApps.join(', ')}).`);
  return parts.join(' ');
}

/**
 * At boot nothing runs, so every move still marked running was cut off by
 * the restart. Resources that had not switched are where they were (their
 * transient status is already an error, recover.ts); the message says what
 * to do. An app move cut off during its deploy goes back to its old server
 * in the registry (its old container never stopped).
 */
export function reconcileMoves(db: DatabaseSync): MoveRecord[] {
  const out: MoveRecord[] = [];
  for (const r of readMoves(db).filter((x) => x.status === 'running')) {
    r.status = 'interrupted';
    r.finishedAt = new Date().toISOString();
    if (r.kind === 'app') {
      // Its deploy on `to` went live before the restart: it is there now.
      if (r.phase === 'deploy' && deploymentStatus(db, r.deploymentId) === 'live') r.phase = 'cleanup';
      if (r.phase !== 'cleanup' && r.ports) {
        db.prepare('UPDATE apps SET server_id = ?, port_a = ?, port_b = ? WHERE slug = ?').run(
          r.from,
          r.ports.a,
          r.ports.b,
          r.slug,
        );
        // Its path-only hosts follow it back (as move.ts followRouteHosts).
        db.prepare(
          `UPDATE route_hosts SET server_id = ? WHERE domain IN (SELECT r.domain FROM app_routes r JOIN apps a ON a.id = r.app_id WHERE a.slug = ?)
             AND domain NOT IN (SELECT r.domain FROM app_routes r JOIN apps a ON a.id = r.app_id WHERE a.slug != ?)`,
        ).run(r.from, r.slug, r.slug);
        r.switched = false;
        r.message = `Moving to ${r.toName} was interrupted by a restart of Hangar; the app stays on ${r.fromName}. A copy on ${r.toName} may be left: the next move there replaces it.`;
      } else
        r.message = `Moved to ${r.toName}; a restart of Hangar interrupted removing the old copy on ${r.fromName}.`;
    } else {
      r.message = interruptedText(r);
      db.prepare(`UPDATE ${TABLE[r.kind]} SET status_message = ? WHERE slug = ?`).run(r.message, r.slug);
    }
    writeMove(db, r);
    out.push(r);
  }
  return out;
}
