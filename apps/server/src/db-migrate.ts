// Applies the schema migrations of db.ts (an append-only list of SQL strings;
// list index + 1 = schema_version). Kept apart from db.ts so it can be tested
// against a throwaway database.
//
// Guards:
// - A database whose schema_version is newer than the code (an older image
//   started on data a newer one already migrated) is refused: running on it
//   could corrupt data the old code does not know about.
// - Before pending migrations run on an existing database, a consistent copy
//   is written with VACUUM INTO next to it (<db>.pre-v<N>, mode 600); the
//   newest KEEP_SNAPSHOTS copies are kept.

import type { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const KEEP_SNAPSHOTS = 3;

export class SchemaTooNewError extends Error {
  constructor(dbVersion: number, codeVersion: number, dbFile: string) {
    super(
      `The database ${dbFile} has schema version ${dbVersion}, but this Hangar build only knows versions up to ${codeVersion}. ` +
        `It was migrated by a newer Hangar. Start that version again, or restore a snapshot taken before the upgrade ` +
        `(${path.basename(dbFile)}.pre-v<N> in the same directory). Refusing to start.`,
    );
    this.name = 'SchemaTooNewError';
  }
}

export type MigrateResult = { from: number; to: number; snapshot: string | null };

/** Snapshot files of dbFile, newest first. */
export function snapshotsOf(dbFile: string): string[] {
  const dir = path.dirname(dbFile);
  const prefix = `${path.basename(dbFile)}.pre-v`;
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && /^\d+$/.test(f.slice(prefix.length)))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs || b.localeCompare(a));
}

export function migrate(db: DatabaseSync, dbFile: string, migrations: readonly string[]): MigrateResult {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined;
  const from = row?.version ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
  if (from > migrations.length) throw new SchemaTooNewError(from, migrations.length, dbFile);
  if (from === migrations.length) return { from, to: from, snapshot: null };

  // A fresh database (version 0) has nothing to protect.
  let snapshot: string | null = null;
  if (from > 0) {
    snapshot = `${dbFile}.pre-v${migrations.length}`;
    fs.rmSync(snapshot, { force: true });
    db.prepare('VACUUM INTO ?').run(snapshot);
    fs.chmodSync(snapshot, 0o600);
    for (const old of snapshotsOf(dbFile).slice(KEEP_SNAPSHOTS)) fs.rmSync(old, { force: true });
  }

  for (let version = from; version < migrations.length; version++) {
    db.exec('BEGIN');
    try {
      db.exec(migrations[version]);
      db.prepare('UPDATE schema_version SET version = ?').run(version + 1);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw new Error(`Database migration ${version + 1} failed: ${(e as Error).message}`, { cause: e });
    }
  }
  return { from, to: migrations.length, snapshot };
}
