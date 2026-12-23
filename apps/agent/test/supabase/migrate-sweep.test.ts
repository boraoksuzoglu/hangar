// Migration work dirs (plain-text dumps) left by a job that died with the
// core or the agent are swept; recent ones and ones in use stay.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-migrate-'));
process.env.HANGAR_HOME = home;
const { sweepMigrations } = await import('../../src/supabase/migrate.ts');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const work = (id: string, ageMs: number) => {
  const dir = path.join(home, 'migrations', id);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data.sql'), 'COPY secret_rows FROM stdin;\n');
  fs.writeFileSync(path.join(dir, 'scripts', 'dump_data.sh'), '#!/bin/sh\n');
  const t = new Date(Date.now() - ageMs);
  for (const p of [
    path.join(dir, 'scripts', 'dump_data.sh'),
    path.join(dir, 'scripts'),
    path.join(dir, 'data.sql'),
    dir,
  ])
    fs.utimesSync(p, t, t);
  return dir;
};

test('sweepMigrations removes abandoned work dirs only', async () => {
  const old = work('in-abandoned-1', 7 * 3600_000);
  const recent = work('out-recent-1', 10 * 60_000);
  // Not a migration id: never touched.
  fs.mkdirSync(path.join(home, 'migrations', 'Not_An_Id'), { recursive: true });
  const removed = await sweepMigrations();
  assert.deepEqual(removed, ['in-abandoned-1']);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(recent), true);
  assert.equal(fs.existsSync(path.join(home, 'migrations', 'Not_An_Id')), true);
  // Later, the recent one is abandoned too.
  assert.deepEqual(await sweepMigrations(Date.now() + 7 * 3600_000), ['out-recent-1']);
});

test('sweepMigrations without a migrations dir does nothing', async () => {
  fs.rmSync(path.join(home, 'migrations'), { recursive: true, force: true });
  assert.deepEqual(await sweepMigrations(), []);
});
