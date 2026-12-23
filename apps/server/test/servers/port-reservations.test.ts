// Port reservations: one holder per port, across processes sharing the registry.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  RESERVE_MS,
  holdPorts,
  pruneReservations,
  releasePort,
  releasePorts,
  reservePort,
} from '../../src/servers/port-reservations.ts';

const schema = `
  CREATE TABLE projects (gw_port INTEGER);
  CREATE TABLE apps (port_a INTEGER, port_b INTEGER);
  CREATE TABLE services (port INTEGER);
  CREATE TABLE port_reservations (port INTEGER PRIMARY KEY, until INTEGER NOT NULL);
`;

test('two processes on the same registry never hold the same port', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-ports-'));
  try {
    const file = path.join(dir, 'hangar.db');
    const core = new DatabaseSync(file);
    core.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; ${schema}`);
    const cli = new DatabaseSync(file);
    cli.exec('PRAGMA busy_timeout = 5000;');
    assert.equal(reservePort(core, 54400), true);
    assert.equal(reservePort(cli, 54400), false);
    assert.equal(reservePort(cli, 54401), true);
    // Given back (the agent said it is in use): the other may take it.
    releasePort(core, 54400);
    assert.equal(reservePort(cli, 54400), true);
    core.close();
    cli.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lapsed reservation is free again; a port saved in a row is not', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  const t = 1_000_000;
  assert.equal(reservePort(db, 54400, t), true);
  assert.equal(reservePort(db, 54400, t + RESERVE_MS - 1), false);
  assert.equal(reservePort(db, 54400, t + RESERVE_MS), true);
  // Saved by an app whose reservation was pruned: still not free.
  db.prepare('INSERT INTO apps (port_a, port_b) VALUES (54402, 54403)').run();
  assert.equal(reservePort(db, 54403, t), false);
  assert.equal(
    (db.prepare('SELECT count(*) AS n FROM port_reservations WHERE port = 54403').get() as { n: number }).n,
    0,
  );
});

test('pruning drops lapsed reservations and ports a row now holds', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  const t = 5_000_000;
  reservePort(db, 54400, t);
  reservePort(db, 54401, t + RESERVE_MS);
  reservePort(db, 54402, t + RESERVE_MS);
  db.prepare('INSERT INTO services (port) VALUES (54402)').run();
  pruneReservations(db, t + RESERVE_MS);
  assert.deepEqual(
    (db.prepare('SELECT port FROM port_reservations ORDER BY port').all() as { port: number }[]).map((r) => r.port),
    [54401],
  );
});

test("a moved app's old ports stay held until the move lets them go (no one else can claim them)", () => {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO apps (port_a, port_b) VALUES (54500, 54501)').run();
  // The switch: the row gets the target's ports and the old pair is held, in
  // one transaction.
  db.exec('BEGIN IMMEDIATE');
  db.prepare('UPDATE apps SET port_a = 54510, port_b = 54511').run();
  holdPorts(db, [54500, 54501]);
  db.exec('COMMIT');
  // Another resource asks for the original's (now inactive) port: refused,
  // also after a prune and after the ordinary reservation time.
  pruneReservations(db, Date.now() + 10 * RESERVE_MS);
  assert.equal(reservePort(db, 54500, Date.now() + 10 * RESERVE_MS), false);
  assert.equal(reservePort(db, 54501), false);
  // The move fails: the old pair goes back into the row; the holds go.
  db.exec('BEGIN IMMEDIATE');
  db.prepare('UPDATE apps SET port_a = 54500, port_b = 54501').run();
  releasePorts(db, [54500, 54501]);
  db.exec('COMMIT');
  assert.equal(
    (db.prepare('SELECT count(*) AS n FROM apps WHERE port_a = 54500').get() as { n: number }).n,
    1,
    'nobody else has it',
  );
  assert.equal(reservePort(db, 54500), false, 'in its row again');
  // The target pair is free once no row has it.
  assert.equal(reservePort(db, 54510), true);
  // Reserving inside an outer transaction (no nested BEGIN).
  db.exec('BEGIN');
  assert.equal(reservePort(db, 54520), true);
  db.exec('COMMIT');
});
