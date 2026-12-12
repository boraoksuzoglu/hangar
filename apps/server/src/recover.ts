// Work a restart left half-done. Long operations (create, delete, restore,
// upgrade, start/stop, backups) run in the core's memory; when the core stops
// in the middle, their rows keep a transient status forever and the panel
// shows a spinner that never ends. At boot nothing is running yet, so every
// such row is stale: it becomes an error with a message that says what was
// interrupted. Deployments, restore drills and migrate jobs have their own
// recovery (apps.ts recoverDeployments, drill.ts, migrate.ts). Moves between
// servers are journalled (move-journal.ts): their resources get a message
// that says where they are and what to do.
//
// One restart is planned: `./hangar restore-all`. Its install step (agent
// dr.ts) puts the old registry in place with every project and service of
// this server "restoring" and the kv marker "restore_all", then starts the
// core; `cli.ts dr apply` restores exactly the "restoring" rows and removes
// the marker (dr.ts restoreAll). The first boot after install leaves those
// rows alone and notes in the marker that it did. A later boot that still
// finds the marker means the core restarted before dr apply finished: the
// rows are reset like any other interrupted work, and the marker goes.

import type { DatabaseSync } from 'node:sqlite';
import { reconcileMoves } from './move-journal.ts';

export const TRANSIENT_STATUSES = ['creating', 'deleting', 'restoring', 'upgrading', 'starting', 'stopping'] as const;

const ACTION: Record<(typeof TRANSIENT_STATUSES)[number], string> = {
  creating: 'creating it',
  deleting: 'deleting it',
  restoring: 'restoring it',
  upgrading: 'upgrading it',
  starting: 'starting it',
  stopping: 'stopping it',
};

// An upgrade may have stopped before, during or after the agent swapped the
// files: a retry (upgrades.ts) puts every file of the new version in place
// again, keeping the copy of the old ones taken by the first attempt.
const NEXT: Partial<Record<string, string>> = {
  upgrading:
    'Run the upgrade again: it finishes putting the new files in place and starts it. If it does not start, restore the backup taken before the upgrade into a new project.',
};

const message = (status: string) =>
  `Interrupted by a restart of Hangar while ${ACTION[status as keyof typeof ACTION] ?? status}. ${NEXT[status] ?? 'Check its state and try again.'}`;

// A service restore replaces the live volumes after copying them (agent
// services.ts restoreService); one cut off half-way leaves that copy, which
// no later restore removes.
const serviceMessage = (slug: string, status: string) =>
  status === 'restoring'
    ? `Interrupted by a restart of Hangar while restoring it. Its data may be half restored: the data from before the restore is kept in the Docker volume(s) labelled hangar.prerestore=${slug} (docker volume ls --filter label=hangar.prerestore=${slug}). Check the service, restore it again, and remove those volumes once the data is right.`
    : message(status);

export const RESTORE_ALL_KEY = 'restore_all';
const DR_INTERRUPTED =
  'Disaster recovery was interrupted by a restart of Hangar before this was restored. Restore it from its newest backup.';

type RestoreAllMarker = { since?: string; booted?: string };

function readMarker(db: DatabaseSync): RestoreAllMarker | null {
  let row: { value: string } | undefined;
  try {
    row = db.prepare('SELECT value FROM kv WHERE key = ?').get(RESTORE_ALL_KEY) as { value: string } | undefined;
  } catch {
    return null; // no kv table (a bare test database)
  }
  if (!row) return null;
  try {
    return JSON.parse(row.value) as RestoreAllMarker;
  } catch {
    return {}; // damaged: treated as not yet booted (keeps the staged restore)
  }
}

export type Recovered = {
  projects: string[];
  services: string[];
  backups: number;
  moves: string[];
  /** restore-all: "waiting" (rows kept for dr apply), "interrupted" (reset), or null. */
  restoreAll: { state: 'waiting' | 'interrupted'; projects: string[]; services: string[] } | null;
};

export function reconcileOnBoot(db: DatabaseSync): Recovered {
  const out: Recovered = { projects: [], services: [], backups: 0, moves: [], restoreAll: null };
  const marker = readMarker(db);
  const waiting = marker !== null && !marker.booted;
  if (marker) {
    out.restoreAll = { state: waiting ? 'waiting' : 'interrupted', projects: [], services: [] };
    if (waiting)
      db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(
        JSON.stringify({ ...marker, booted: new Date().toISOString() }),
        RESTORE_ALL_KEY,
      );
    else db.prepare('DELETE FROM kv WHERE key = ?').run(RESTORE_ALL_KEY);
  }
  const marks = TRANSIENT_STATUSES.map(() => '?').join(', ');
  for (const table of ['projects', 'services'] as const) {
    const rows = db
      .prepare(`SELECT id, slug, status FROM ${table} WHERE status IN (${marks})`)
      .all(...TRANSIENT_STATUSES) as {
      id: number;
      slug: string;
      status: string;
    }[];
    for (const r of rows) {
      const dr = r.status === 'restoring' ? out.restoreAll : null;
      if (dr) {
        dr[table].push(r.slug);
        if (waiting) continue; // dr apply restores it next
      }
      db.prepare(`UPDATE ${table} SET status = 'error', status_message = ? WHERE id = ?`).run(
        dr ? DR_INTERRUPTED : table === 'services' ? serviceMessage(r.slug, r.status) : message(r.status),
        r.id,
      );
      out[table].push(r.slug);
    }
  }
  out.backups = Number(
    db
      .prepare(
        `UPDATE backups SET status = 'error', message = 'Interrupted by a restart of Hangar.', finished_at = datetime('now')
         WHERE status = 'running'`,
      )
      .run().changes,
  );
  // After the generic pass: a move's own message replaces "restoring it".
  out.moves = reconcileMoves(db).map((r) => `${r.kind} ${r.slug}`);
  return out;
}
