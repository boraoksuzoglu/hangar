// Work a restart left half-done. Long operations (create, delete, restore,
// upgrade, start/stop, backups) run in the core's memory; when the core stops
// in the middle, their rows keep a transient status forever and the panel
// shows a spinner that never ends. At boot nothing is running yet, so every
// such row is stale: it becomes an error with a message that says what was
// interrupted. Deployments, restore drills and migrate jobs have their own
// recovery (apps.ts recoverDeployments, drill.ts, migrate.ts).

import type { DatabaseSync } from 'node:sqlite';

export const TRANSIENT_STATUSES = ['creating', 'deleting', 'restoring', 'upgrading', 'starting', 'stopping'] as const;

const ACTION: Record<(typeof TRANSIENT_STATUSES)[number], string> = {
  creating: 'creating it',
  deleting: 'deleting it',
  restoring: 'restoring it',
  upgrading: 'upgrading it',
  starting: 'starting it',
  stopping: 'stopping it',
};

const message = (status: string) =>
  `Interrupted by a restart of Hangar while ${ACTION[status as keyof typeof ACTION] ?? status}. Check its state and try again.`;

export type Recovered = { projects: string[]; services: string[]; backups: number };

export function reconcileOnBoot(db: DatabaseSync): Recovered {
  const out: Recovered = { projects: [], services: [], backups: 0 };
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
      db.prepare(`UPDATE ${table} SET status = 'error', status_message = ? WHERE id = ?`).run(message(r.status), r.id);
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
  return out;
}
