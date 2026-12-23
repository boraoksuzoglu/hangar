// Worker inventory: a failed `docker ps` is an error, never "no workers"
// (a move's write fence trusts this list). docker is a stand-in.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-workers-'));
const bin = path.join(home, 'bin');
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
fs.writeFileSync(
  path.join(bin, 'docker'),
  `#!/bin/sh
if [ -f "${home}/docker-down" ]; then echo 'Cannot connect to the Docker daemon' >&2; exit 1; fi
exit 0
`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;
const { workerStatus, syncWorkers } = await import('../../src/apps/jobs.ts');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('a docker ps that fails is an error, not an empty list of workers', async () => {
  assert.deepEqual(await workerStatus('web'), { workers: [], jobs: [] });
  fs.writeFileSync(path.join(home, 'docker-down'), '');
  await assert.rejects(workerStatus('web'), (e: Error & { status?: number }) => {
    assert.equal(e.status, 500);
    assert.match(e.message, /docker ps failed: Cannot connect to the Docker daemon/);
    return true;
  });
  // Stopping all workers cannot report success either.
  await assert.rejects(syncWorkers('web', { image: 'hangar-app/web:1', workers: [] } as never), /docker ps failed/);
});
