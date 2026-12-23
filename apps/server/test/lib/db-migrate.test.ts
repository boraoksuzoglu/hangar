// Migration guards: a newer schema is refused, an existing database is
// snapshotted before pending migrations, only the newest snapshots are kept.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KEEP_SNAPSHOTS, SchemaTooNewError, migrate, snapshotsOf } from '../../src/lib/db-migrate.ts';

const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-migrate-'));
  const file = path.join(dir, 'hangar.db');
  return { dir, file, db: new DatabaseSync(file) };
};
const version = (db: DatabaseSync) =>
  (db.prepare('SELECT version FROM schema_version').get() as { version: number }).version;

const M = [
  'CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT)',
  'ALTER TABLE a ADD COLUMN w TEXT',
  'CREATE TABLE b (id INTEGER PRIMARY KEY)',
  'CREATE TABLE c (id INTEGER PRIMARY KEY)',
  'CREATE TABLE d (id INTEGER PRIMARY KEY)',
  'CREATE TABLE e (id INTEGER PRIMARY KEY)',
];

test('a fresh database gets every migration and no snapshot', () => {
  const { file, db } = tmp();
  assert.deepEqual(migrate(db, file, M.slice(0, 2)), { from: 0, to: 2, snapshot: null });
  assert.equal(version(db), 2);
  assert.deepEqual(snapshotsOf(file), []);
  // Nothing pending: nothing happens.
  assert.deepEqual(migrate(db, file, M.slice(0, 2)), { from: 2, to: 2, snapshot: null });
});

test('pending migrations on an existing database: snapshot first, data kept', () => {
  const { file, db } = tmp();
  migrate(db, file, M.slice(0, 1));
  db.prepare('INSERT INTO a (v) VALUES (?)').run('kept');
  const r = migrate(db, file, M.slice(0, 3));
  assert.equal(r.from, 1);
  assert.equal(r.to, 3);
  assert.equal(r.snapshot, `${file}.pre-v3`);
  assert.equal(fs.statSync(r.snapshot!).mode & 0o777, 0o600);
  const snap = new DatabaseSync(r.snapshot!);
  assert.equal(version(snap), 1);
  assert.deepEqual(
    snap
      .prepare('SELECT v FROM a')
      .all()
      .map((x) => ({ ...x })),
    [{ v: 'kept' }],
  );
  assert.deepEqual(
    db
      .prepare('SELECT v, w FROM a')
      .all()
      .map((x) => ({ ...x })),
    [{ v: 'kept', w: null }],
  );
});

test(`only the newest ${KEEP_SNAPSHOTS} snapshots are kept`, () => {
  const { file, db } = tmp();
  migrate(db, file, M.slice(0, 1));
  for (let n = 2; n <= M.length; n++) {
    migrate(db, file, M.slice(0, n));
    // Distinct, increasing mtimes (in the past) on coarse file systems.
    const t = new Date(Date.now() - (100 - n) * 1000);
    for (const s of snapshotsOf(file)) if (s.endsWith(`.pre-v${n}`)) fs.utimesSync(s, t, t);
  }
  assert.deepEqual(
    snapshotsOf(file).map((f) => path.basename(f)),
    ['hangar.db.pre-v6', 'hangar.db.pre-v5', 'hangar.db.pre-v4'],
  );
});

test('a database newer than the code is refused and left untouched', () => {
  const { file, db } = tmp();
  migrate(db, file, M.slice(0, 3));
  assert.throws(
    () => migrate(db, file, M.slice(0, 2)),
    (e: unknown) => {
      assert.ok(e instanceof SchemaTooNewError);
      assert.match((e as Error).message, /schema version 3.*up to 2.*Refusing to start/s);
      return true;
    },
  );
  assert.equal(version(db), 3);
});

test('a failing migration is rolled back and names its number', () => {
  const { file, db } = tmp();
  migrate(db, file, M.slice(0, 1));
  assert.throws(() => migrate(db, file, [M[0], 'CREATE TABLE a (id INTEGER)']), /migration 2 failed/);
  assert.equal(version(db), 1);
});
