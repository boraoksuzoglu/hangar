// Boot reconciliation: rows a restart left in a transient state become errors.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TRANSIENT_STATUSES, reconcileOnBoot } from './recover.ts';

test('transient projects, services and running backups become errors with a message', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE services (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE backups (id INTEGER PRIMARY KEY, status TEXT, message TEXT NOT NULL DEFAULT '', finished_at TEXT);
  `);
  const p = db.prepare('INSERT INTO projects (slug, status, status_message) VALUES (?, ?, ?)');
  TRANSIENT_STATUSES.forEach((st, i) => p.run(`p${i}`, st, 'working…'));
  p.run('ok-running', 'running', '');
  p.run('ok-stopped', 'stopped', '');
  p.run('ok-error', 'error', 'old error');
  db.prepare(`INSERT INTO services (slug, status) VALUES ('s-creating', 'creating'), ('s-running', 'running')`).run();
  db.prepare(`INSERT INTO backups (status) VALUES ('running'), ('ok'), ('error')`).run();

  const r = reconcileOnBoot(db);
  assert.deepEqual(
    r.projects,
    TRANSIENT_STATUSES.map((_, i) => `p${i}`),
  );
  assert.deepEqual(r.services, ['s-creating']);
  assert.equal(r.backups, 1);

  const rows = db.prepare('SELECT slug, status, status_message FROM projects ORDER BY id').all() as {
    slug: string;
    status: string;
    status_message: string;
  }[];
  for (const row of rows.slice(0, TRANSIENT_STATUSES.length)) {
    assert.equal(row.status, 'error');
    assert.match(row.status_message, /^Interrupted by a restart of Hangar while \w+ing it\./);
  }
  assert.deepEqual(
    rows.slice(TRANSIENT_STATUSES.length).map((x) => [x.slug, x.status, x.status_message]),
    [
      ['ok-running', 'running', ''],
      ['ok-stopped', 'stopped', ''],
      ['ok-error', 'error', 'old error'],
    ],
  );
  const b = db.prepare('SELECT status, message, finished_at FROM backups ORDER BY id').all() as {
    status: string;
    message: string;
    finished_at: string | null;
  }[];
  assert.equal(b[0].status, 'error');
  assert.match(b[0].message, /restart/);
  assert.ok(b[0].finished_at);
  assert.deepEqual(
    b.slice(1).map((x) => x.status),
    ['ok', 'error'],
  );
  // Running it again changes nothing.
  assert.deepEqual(reconcileOnBoot(db), { projects: [], services: [], backups: 0 });
});
