// Point-in-time recovery: base selection and WAL continuity (pure), and the
// WAL shipper with stand-in docker, gzip-compatible age and rclone: a file
// still being written is not shipped, and switching PITR off during a
// storage outage keeps the unsent WAL until it is uploaded.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickBase, walGaps } from './pitr-plan.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-pitr-'));
const bin = path.join(home, 'bin');
const bucket = path.join(home, 'bucket');
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
fs.mkdirSync(path.join(bucket, 'b'), { recursive: true });
fs.writeFileSync(path.join(bin, 'age'), `#!/bin/sh\n[ "$1" = "-r" ] && { printf 'FAKEAGE\\n'; exec cat; }\nexit 2\n`, {
  mode: 0o755,
});
fs.writeFileSync(
  path.join(bin, 'rclone'),
  `#!/bin/sh
[ -f ${JSON.stringify(path.join(home, 'fail-upload'))} ] && { cat >/dev/null; echo 'connection refused' >&2; exit 1; }
[ "$1" = rcat ] || exit 2
f=${JSON.stringify(path.join(bucket))}/$(echo "$2" | sed 's/^hb://'); mkdir -p "$(dirname "$f")"; cat > "$f"
`,
  { mode: 0o755 },
);
// docker compose: psql answers nothing, restart/up succeed.
fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\ncat >/dev/null 2>&1 &\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
fs.mkdirSync(path.join(home, 'config'));
fs.writeFileSync(
  path.join(home, 'config', 'backup.env'),
  [
    'BACKUP_S3_ENDPOINT=https://s3.example.com',
    'BACKUP_S3_BUCKET=b',
    'BACKUP_S3_ACCESS_KEY_ID=k',
    'BACKUP_S3_SECRET_ACCESS_KEY=s',
    `BACKUP_AGE_RECIPIENT=age1${'q'.repeat(58)}`,
    '',
  ].join('\n'),
);
const proj = path.join(home, 'projects', 'demo');
const wal = path.join(proj, 'volumes', 'db', 'data', 'hangar_wal');
const markerFile = path.join(proj, '.hangar', 'pitr.json');
fs.mkdirSync(wal, { recursive: true });
fs.mkdirSync(path.dirname(markerFile), { recursive: true });
fs.writeFileSync(path.join(proj, '.env'), 'HANGAR_SLUG=demo\n');

const P = await import('./pitr.ts');
const SEG1 = '000000010000000000000001';
const SEG2 = '000000010000000000000002';
const old = (f: string) => fs.utimesSync(f, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
const shipped = (seg: string) => fs.existsSync(path.join(bucket, 'b', 'demo', 'pitr', 'wal', `${seg}.gz.age`));

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('the base must have finished before the moment', async () => {
  const bases = [
    { prefix: 'demo/pitr/base/2026-12-09/100000Z', startedAt: '2026-12-09T10:00:00Z' },
    { prefix: 'demo/pitr/base/2026-12-10/100000Z', startedAt: '2026-12-10T10:00:00Z' },
  ];
  const finished: Record<string, string | null> = {
    'demo/pitr/base/2026-12-09/100000Z': '2026-12-09T10:20:00Z',
    'demo/pitr/base/2026-12-10/100000Z': '2026-12-10T10:20:00Z',
  };
  const fin = async (b: { prefix: string }) => finished[b.prefix];
  // 10:05 on the 10th: the base of that day was still running; the one before.
  assert.equal((await pickBase(bases, new Date('2026-12-10T10:05:00Z'), fin))?.prefix, bases[0].prefix);
  assert.equal((await pickBase(bases, new Date('2026-12-10T10:30:00Z'), fin))?.prefix, bases[1].prefix);
  // A base whose end cannot be read is not used.
  finished[bases[1].prefix] = null;
  assert.equal((await pickBase(bases, new Date('2026-12-10T10:30:00Z'), fin))?.prefix, bases[0].prefix);
  assert.equal(await pickBase(bases, new Date('2026-12-09T10:10:00Z'), fin), null);
});

test('holes in the WAL archive are found', () => {
  assert.deepEqual(walGaps(['000000010000000000000001', '000000010000000000000002', '00000002.history']), []);
  assert.deepEqual(walGaps(['0000000100000000000000FF', '000000010000000100000000']), []);
  assert.deepEqual(walGaps(['000000010000000000000001', '000000010000000000000003']), [
    '000000010000000000000001 -> 000000010000000000000003',
  ]);
  // A new timeline starts its own run.
  assert.deepEqual(walGaps(['000000010000000000000005', '000000020000000000000007', '000000020000000000000008']), []);
});

test('a WAL file still being written is left for the next run', async () => {
  fs.writeFileSync(
    markerFile,
    JSON.stringify({ enabledAt: '2026-12-01T00:00:00Z', lastBase: new Date().toISOString() }),
  );
  fs.writeFileSync(path.join(wal, SEG1), 'segment one');
  fs.writeFileSync(path.join(wal, `${SEG2}.tmp`), 'being copied');
  await P.pitrTick();
  assert.equal(shipped(SEG1), false, 'too fresh');
  old(path.join(wal, SEG1));
  await P.pitrTick();
  assert.equal(shipped(SEG1), true);
  assert.ok(!fs.existsSync(path.join(wal, SEG1)), 'removed after its upload');
  assert.ok(fs.existsSync(path.join(wal, `${SEG2}.tmp`)), 'a temporary name is never shipped');
  fs.rmSync(path.join(wal, `${SEG2}.tmp`));
  assert.match(P.ARCHIVE_COMMAND, /cp %p \S+\/%f\.tmp && mv \S+\/%f\.tmp \S+\/%f$/);
});

test('switching off during a storage outage keeps the unsent WAL and finishes later', async () => {
  fs.writeFileSync(
    markerFile,
    JSON.stringify({ enabledAt: '2026-12-01T00:00:00Z', lastBase: new Date().toISOString() }),
  );
  fs.writeFileSync(path.join(wal, SEG2), 'segment two');
  fs.writeFileSync(path.join(home, 'fail-upload'), '');
  await assert.rejects(P.disablePitr('demo'), /1 archived WAL file\(s\) could not be uploaded yet/);
  assert.ok(fs.existsSync(path.join(wal, SEG2)), 'kept');
  const st = await P.pitrStatus('demo');
  assert.equal(st.enabled, false);
  assert.equal(st.disabling, true);
  await P.pitrTick();
  assert.ok(fs.existsSync(path.join(wal, SEG2)), 'still kept while the storage is down');
  fs.rmSync(path.join(home, 'fail-upload'));
  await P.pitrTick();
  assert.equal(shipped(SEG2), true);
  assert.ok(!fs.existsSync(wal), 'the archive folder goes once everything is uploaded');
  assert.ok(!fs.existsSync(markerFile));
});
