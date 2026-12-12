// Point-in-time recovery: archive naming and generations, base selection,
// WAL planning and continuity (pure), and the agent side with stand-in
// docker (psql answers like Postgres), tar, gzip-compatible age and rclone
// (a folder as the bucket): a file still being written is not shipped,
// switching PITR off during a storage outage keeps the unsent WAL, a local
// archive that cannot be read is never taken for an empty one, WAL of
// another database is refused, a base is published only once its WAL is in
// the bucket, and a moment the archive cannot reach is refused.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  newGeneration,
  parsePitrListing,
  pickBase,
  planWal,
  walGaps,
  walHeader,
  walRange,
  walRun,
  windowOf,
} from './pitr-plan.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-pitr-'));
const bin = path.join(home, 'bin');
const bucket = path.join(home, 'bucket');
const flag = (name: string) => path.join(home, name);
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
fs.mkdirSync(path.join(bucket, 'b'), { recursive: true });
fs.writeFileSync(path.join(bin, 'age'), `#!/bin/sh\n[ "$1" = "-r" ] && { printf 'FAKEAGE\\n'; exec cat; }\nexit 2\n`, {
  mode: 0o755,
});
fs.writeFileSync(path.join(bin, 'tar'), '#!/bin/sh\nprintf TAR\n', { mode: 0o755 });
// rclone: rcat / lsjson / cat on a folder. Flags: fail-upload (every upload
// fails), drop-wal (WAL uploads "succeed" but are lost), fail-list.
fs.writeFileSync(
  path.join(bin, 'rclone'),
  `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const home = ${JSON.stringify(home)}, bucket = path.join(home, 'bucket');
const args = process.argv.slice(2), cmd = args[0], key = (a) => path.join(bucket, a.replace(/^hb:/, ''));
const drain = (cb) => { process.stdin.on('data', () => {}); process.stdin.on('end', cb); };
if (cmd === 'rcat') {
  const f = key(args[1]);
  if (fs.existsSync(path.join(home, 'fail-upload'))) return drain(() => { process.stderr.write('connection refused'); process.exit(1); });
  if (fs.existsSync(path.join(home, 'drop-wal')) && f.includes('/wal/')) return drain(() => process.exit(0));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => fs.writeFileSync(f, Buffer.concat(chunks)));
} else if (cmd === 'lsjson') {
  if (fs.existsSync(path.join(home, 'fail-list'))) { process.stderr.write('403 forbidden'); process.exit(1); }
  const dir = key(args.at(-1));
  if (!fs.existsSync(dir)) { process.stderr.write('directory not found'); process.exit(3); }
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else out.push(JSON.stringify({ Path: path.relative(dir, p), Size: fs.statSync(p).size, ModTime: fs.statSync(p).mtime.toISOString() }));
  } };
  walk(dir);
  process.stdout.write('[\\n' + out.join(',\\n') + '\\n]\\n');
} else if (cmd === 'cat') {
  const f = key(args[1]);
  if (!fs.existsSync(f)) process.exit(3);
  process.stdout.write(fs.readFileSync(f));
} else process.exit(2);
`,
  { mode: 0o755 },
);
// docker compose: psql -tAc answers like Postgres (identity from the "sysid"
// file); the backup session answers pg_backup_start, and pg_backup_stop
// "archives" segments 3 and 4 into the project's hangar_wal. Anything else
// succeeds.
fs.writeFileSync(
  path.join(bin, 'docker'),
  `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const home = ${JSON.stringify(home)};
const args = process.argv.slice(2);
if (!args.includes('psql')) process.exit(0);
const sysid = fs.readFileSync(path.join(home, 'sysid'), 'utf8').trim();
const i = args.indexOf('-tAc');
if (i >= 0) {
  const sql = args[i + 1];
  if (/pg_control_system/.test(sql)) console.log(sysid + ' 1 16MB');
  else if (/show archive_mode/.test(sql)) console.log('on');
  process.exit(0);
}
const seg = (n) => { const b = Buffer.alloc(64); b.writeUInt16LE(0xd116, 0); b.writeUInt16LE(2, 2); b.writeUInt32LE(1, 4);
  b.writeBigUInt64LE(BigInt(sysid), 24); b.writeUInt32LE(16777216, 32); return b; };
const wal = path.join(process.cwd(), 'volumes/db/data/hangar_wal');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let j;
  while ((j = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, j); buf = buf.slice(j + 1);
    if (/pg_backup_start/.test(line)) console.log('0/3000028');
    else if (/pg_backup_stop/.test(line)) {
      fs.mkdirSync(wal, { recursive: true });
      for (const n of ['000000010000000000000003', '000000010000000000000004']) fs.writeFileSync(path.join(wal, n), seg(n));
      const label = 'START WAL LOCATION: 0/3000028 (file 000000010000000000000003)\\nSTART TIMELINE: 1\\n';
      console.log('000000010000000000000004 ' + Buffer.from(label).toString('base64'));
    } else if (/\\\\q/.test(line)) process.exit(0);
  }
});
process.stdin.on('end', () => process.exit(0));
`,
  { mode: 0o755 },
);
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
const SYSID = '7451234567890123456';
const OTHER = '7000000000000000001';
fs.writeFileSync(flag('sysid'), SYSID);
const proj = path.join(home, 'projects', 'demo');
const wal = path.join(proj, 'volumes', 'db', 'data', 'hangar_wal');
const markerFile = path.join(proj, '.hangar', 'pitr.json');
fs.mkdirSync(wal, { recursive: true });
fs.mkdirSync(path.dirname(markerFile), { recursive: true });
fs.writeFileSync(path.join(proj, '.env'), 'HANGAR_SLUG=demo\nJWT_SECRET=one-secret-for-the-tests-only\n');

const P = await import('./pitr.ts');
const SEG1 = '000000010000000000000001';
const SEG2 = '000000010000000000000002';
const GEN = `${SYSID}-20261201T000000Z`;
const old = (f: string) => fs.utimesSync(f, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
const genDir = (g = GEN) => path.join(bucket, 'b', 'demo', 'pitr', g);
const shipped = (seg: string, g = GEN) => fs.existsSync(path.join(genDir(g), 'wal', `${seg}.gz.age`));
const marker = () => JSON.parse(fs.readFileSync(markerFile, 'utf8'));
const setMarker = (m: Record<string, unknown>) =>
  fs.writeFileSync(
    markerFile,
    JSON.stringify({
      enabledAt: '2026-12-01T00:00:00Z',
      generation: GEN,
      systemId: SYSID,
      lastBase: new Date().toISOString(),
      ...m,
    }),
  );
// A WAL segment's first bytes: long page header with the system identifier.
const segment = (sysid = SYSID) => {
  const b = Buffer.alloc(64);
  b.writeUInt16LE(0xd116, 0);
  b.writeUInt16LE(2, 2);
  b.writeUInt32LE(1, 4);
  b.writeBigUInt64LE(BigInt(sysid), 24);
  b.writeUInt32LE(16 * 1024 * 1024, 32);
  return b;
};
const reset = () => {
  for (const f of ['fail-upload', 'drop-wal', 'fail-list']) fs.rmSync(flag(f), { force: true });
  fs.rmSync(wal, { recursive: true, force: true });
  fs.mkdirSync(wal, { recursive: true });
};

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

// ---------------- pure ----------------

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

test('holes in the WAL archive are found, also across a log file rollover', () => {
  assert.deepEqual(walGaps(['000000010000000000000001', '000000010000000000000002', '00000002.history']), []);
  assert.deepEqual(walGaps(['0000000100000000000000FF', '000000010000000100000000']), []);
  assert.deepEqual(walGaps(['000000010000000000000001', '000000010000000000000003']), [
    '000000010000000000000001 -> 000000010000000000000003',
  ]);
  // The next log file starts at 0 only after the last segment (0xFF for 16 MB).
  assert.deepEqual(walGaps(['000000010000000000000010', '000000010000000100000000']), [
    '000000010000000000000010 -> 000000010000000100000000',
  ]);
  assert.deepEqual(walGaps(['0000000100000000000000FF', '000000010000000100000001']), [
    '0000000100000000000000FF -> 000000010000000100000001',
  ]);
  // 64 MB segments: 64 per log file, the last is 0x3F.
  assert.deepEqual(walGaps(['00000001000000000000003F', '000000010000000100000000'], 64 * 1024 * 1024), []);
  assert.equal(walGaps(['0000000100000000000000FF', '000000010000000100000000'], 64 * 1024 * 1024).length, 1);
  // A new timeline starts its own run.
  assert.deepEqual(walGaps(['000000010000000000000005', '000000020000000000000007', '000000020000000000000008']), []);
});

test('the WAL a base backup needs, from start to stop', () => {
  assert.deepEqual(walRange('000000010000000000000003', '000000010000000000000003'), ['000000010000000000000003']);
  assert.deepEqual(walRange('0000000100000000000000FE', '000000010000000100000001'), [
    '0000000100000000000000FE',
    '0000000100000000000000FF',
    '000000010000000100000000',
    '000000010000000100000001',
  ]);
  assert.throws(() => walRange('000000010000000000000004', '000000010000000000000003'));
  assert.throws(() => walRange('000000010000000000000003', '000000020000000000000004'));
  assert.throws(() => walRange('000000010000000000000003', ''));
});

test('archive generations: naming and listing', () => {
  assert.equal(newGeneration(SYSID, new Date('2026-12-12T10:15:00.123Z')), `${SYSID}-20261212T101500Z`);
  assert.throws(() => newGeneration('12;rm'));
  assert.throws(() => newGeneration(''));
  const o = (Path: string, ModTime = '2026-12-12T10:00:00Z') => ({ Path, Size: 1, ModTime });
  const base = (g: string, at: string) =>
    ['manifest.json', 'label.age', 'base.tar.gz.age'].map((f) => o(`${g}base/${at}/${f}`));
  const l = parsePitrListing('demo', [
    // From before generations: read as "legacy".
    ...base('', '2026-12-01/030000Z'),
    o(`wal/${SEG1}.gz.age`),
    // Two generations; the same segment name in both is no collision.
    ...base(`${GEN}/`, '2026-12-02/030000Z'),
    o(`${GEN}/wal/${SEG1}.gz.age`),
    o(`${OTHER}-20261205T000000Z/wal/${SEG1}.gz.age`),
    // A base without its manifest is not a base.
    o(`${OTHER}-20261205T000000Z/base/2026-12-05/030000Z/base.tar.gz.age`),
    // Not WAL names under wal/: someone else wrote to the bucket.
    o(`${GEN}/wal/notes.txt`),
    o('wal/../../x.gz.age'),
    // Unknown folders are ignored.
    o('other/thing'),
  ]);
  assert.deepEqual(
    l.generations.map((g) => [g.id, g.prefix, g.bases.map((b) => b.prefix), g.wal.map((w) => w.name)]),
    [
      [`${OTHER}-20261205T000000Z`, `demo/pitr/${OTHER}-20261205T000000Z`, [], [SEG1]],
      [GEN, `demo/pitr/${GEN}`, [`demo/pitr/${GEN}/base/2026-12-02/030000Z`], [SEG1]],
      ['legacy', 'demo/pitr', ['demo/pitr/base/2026-12-01/030000Z'], [SEG1]],
    ],
  );
  assert.deepEqual(l.unexpected, [`${GEN}/wal/notes.txt`, 'wal/../../x.gz.age']);
});

test('restore planning: an unreachable moment is refused, never replayed "as far as it goes"', () => {
  const w = (name: string, ModTime: string) => ({ Path: `wal/${name}.gz.age`, Size: 1, ModTime, name });
  const wal = [
    w('000000010000000000000003', '2026-12-12T10:00:00Z'),
    w('000000010000000000000004', '2026-12-12T10:05:00Z'),
    w('000000010000000000000005', '2026-12-12T10:10:00Z'),
    w('000000010000000000000006', '2026-12-12T11:00:00Z'),
    // After a hole.
    w('000000010000000000000009', '2026-12-12T12:00:00Z'),
    // Another timeline's segment and a history file are not used.
    w('000000020000000000000005', '2026-12-12T10:07:00Z'),
    w('00000002.history', '2026-12-12T10:07:00Z'),
  ];
  const start = '000000010000000000000003';
  assert.deepEqual(walRun(wal, start).hole, '000000010000000000000006 -> 000000010000000000000009');
  // Within the run: up to 15 minutes past the moment now, the rest later.
  assert.deepEqual(planWal(wal, start, { when: new Date('2026-12-12T10:04:00Z') }), {
    fetch: ['000000010000000000000003', '000000010000000000000004', '000000010000000000000005'],
    later: ['000000010000000000000006'],
    end: '2026-12-12T11:00:00Z',
  });
  // Past the hole: refused.
  const r = planWal(wal, start, { when: new Date('2026-12-12T11:30:00Z') });
  assert.ok('error' in r && /missing segments \(000000010000000000000006 -> 000000010000000000000009\)/.test(r.error));
  // The newest state with a hole after the base: refused too.
  const n = planWal(wal, start, { when: null });
  assert.ok('error' in n && /newest state cannot be reached/.test(n.error));
  // Without the hole, the newest state is the whole run.
  const whole = wal.slice(0, 4);
  assert.deepEqual(planWal(whole, start, { when: null }), {
    fetch: whole.map((o) => o.name),
    later: [],
    end: '2026-12-12T11:00:00Z',
  });
  // Beyond the newest upload: refused, the newest state is offered instead.
  const late = planWal(whole, start, { when: new Date('2026-12-12T11:30:00Z') });
  assert.ok('error' in late && /does not reach .* restore the newest archived state/.test(late.error));
  // The base's first segment missing.
  const none = planWal(wal.slice(1), start, { when: null });
  assert.ok('error' in none && /has no 000000010000000000000003/.test(none.error));
  // A segment uploaded much later than the moment is still fetched at once.
  const slow = [w(start, '2026-12-12T10:00:00Z'), w('000000010000000000000004', '2026-12-12T13:00:00Z')];
  assert.deepEqual(planWal(slow, start, { when: new Date('2026-12-12T10:30:00Z') }), {
    fetch: [start, '000000010000000000000004'],
    later: [],
    end: '2026-12-12T13:00:00Z',
  });
  // The recoverable window: end of the oldest base .. newest unbroken WAL.
  assert.deepEqual(windowOf(wal, { finishedAt: '2026-12-12T09:59:00Z' }, { startFile: start }), {
    from: '2026-12-12T09:59:00Z',
    to: '2026-12-12T11:00:00Z',
  });
});

test('the identity in a WAL header', () => {
  assert.deepEqual(walHeader(segment()), { systemId: SYSID, timeline: 1, segSize: 16 * 1024 * 1024 });
  assert.equal(walHeader(Buffer.from('segment one')), null);
  assert.equal(walHeader(Buffer.alloc(64)), null, 'no long header flag');
});

// ---------------- agent ----------------

test('a WAL file still being written is left for the next run', async () => {
  reset();
  setMarker({});
  fs.writeFileSync(path.join(wal, SEG1), segment());
  fs.writeFileSync(path.join(wal, `${SEG2}.tmp`), 'being copied');
  await P.pitrTick();
  assert.equal(shipped(SEG1), false, 'too fresh');
  old(path.join(wal, SEG1));
  await P.pitrTick();
  assert.equal(shipped(SEG1), true, 'into its generation');
  assert.ok(!fs.existsSync(path.join(wal, SEG1)), 'removed after its upload');
  assert.ok(fs.existsSync(path.join(wal, `${SEG2}.tmp`)), 'a temporary name is never shipped');
  fs.rmSync(path.join(wal, `${SEG2}.tmp`));
  assert.match(P.ARCHIVE_COMMAND, /cp %p \S+\/%f\.tmp && mv \S+\/%f\.tmp \S+\/%f$/);
  const st = await P.pitrStatus('demo');
  assert.equal(st.state, 'enabled');
  assert.deepEqual(st.issues, []);
});

test('WAL of another database is never mixed into the archive', async () => {
  reset();
  setMarker({});
  fs.writeFileSync(path.join(wal, SEG2), segment(OTHER));
  old(path.join(wal, SEG2));
  await P.pitrTick();
  assert.equal(shipped(SEG2), false);
  assert.ok(fs.existsSync(path.join(wal, SEG2)), 'kept');
  assert.match(marker().lastError, /belongs to another database/);
  const st = await P.pitrStatus('demo');
  assert.equal(st.state, 'degraded');
  assert.ok(st.issues.includes('error'));
});

test('switching off during a storage outage keeps the unsent WAL and finishes later', async () => {
  reset();
  setMarker({});
  fs.writeFileSync(path.join(wal, SEG2), segment());
  fs.writeFileSync(flag('fail-upload'), '');
  await assert.rejects(P.disablePitr('demo'), /1 archived WAL file\(s\) could not be uploaded yet/);
  assert.ok(fs.existsSync(path.join(wal, SEG2)), 'kept');
  const st = await P.pitrStatus('demo');
  assert.equal(st.enabled, false);
  assert.equal(st.state, 'disabling');
  assert.equal(st.pending, 1);
  await P.pitrTick();
  assert.ok(fs.existsSync(path.join(wal, SEG2)), 'still kept while the storage is down');
  fs.rmSync(flag('fail-upload'));
  await P.pitrTick();
  assert.equal(shipped(SEG2), true);
  assert.ok(!fs.existsSync(wal), 'the archive folder goes once everything is uploaded');
  assert.ok(!fs.existsSync(markerFile));
  assert.equal((await P.pitrStatus('demo')).state, 'disabled');
});

test('a local archive that cannot be read is not an empty one', async () => {
  // The folder is not readable as a folder: nothing is removed.
  reset();
  setMarker({ disabling: true });
  fs.rmSync(wal, { recursive: true });
  fs.writeFileSync(wal, 'not a folder');
  await P.pitrTick();
  assert.ok(fs.existsSync(markerFile), 'still switching off');
  assert.ok(fs.existsSync(wal));
  assert.match(marker().lastError, /cannot read the local WAL archive/);
  const st = await P.pitrStatus('demo');
  assert.equal(st.pending, null);
  assert.ok(st.issues.includes('local'));
  // A file that cannot be read stops the run; the archive stays.
  reset();
  setMarker({ disabling: true });
  fs.symlinkSync(SEG1, path.join(wal, SEG1)); // a link to itself: ELOOP
  await P.pitrTick();
  assert.ok(fs.existsSync(markerFile));
  assert.ok(fs.lstatSync(path.join(wal, SEG1)).isSymbolicLink());
  assert.match(marker().lastError, /cannot read 000000010000000000000001/);
  // A file listed but gone by the time it is read (a dangling link) is not "nothing left" either.
  reset();
  setMarker({ disabling: true });
  fs.symlinkSync(path.join(home, 'nowhere'), path.join(wal, SEG1));
  await P.pitrTick();
  assert.ok(fs.existsSync(markerFile));
  assert.match(marker().lastError, /1 archived WAL file\(s\) are not uploaded yet/);
  reset();
});

test('a base backup is published only once the WAL it needs is in the bucket', async () => {
  reset();
  setMarker({ lastBase: undefined });
  fs.rmSync(genDir(), { recursive: true, force: true });
  // Uploads of WAL "succeed" but never arrive.
  fs.writeFileSync(flag('drop-wal'), '');
  await assert.rejects(P.pitrBaseBackup('demo'), /WAL this base backup needs is not in the backup storage/);
  const manifests = () =>
    fs.existsSync(path.join(genDir(), 'base'))
      ? fs
          .readdirSync(path.join(genDir(), 'base'), { recursive: true })
          .filter((f) => String(f).endsWith('manifest.json'))
      : [];
  assert.equal(manifests().length, 0, 'no manifest');
  assert.equal(marker().lastBase, undefined);
  fs.rmSync(flag('drop-wal'));
  const m = await P.pitrBaseBackup('demo');
  assert.equal(m.walVerified, true);
  assert.equal(m.generation, GEN);
  assert.equal(m.systemId, SYSID);
  assert.equal(m.startFile, '000000010000000000000003');
  assert.equal(m.stopFile, '000000010000000000000004');
  assert.match(m.keyId ?? '', /^[0-9a-f]{16}$/);
  assert.ok(shipped('000000010000000000000003') && shipped('000000010000000000000004'));
  assert.equal(manifests().length, 1);
  const st = await P.pitrStatus('demo');
  assert.equal(st.range.bases, 1);
  assert.equal(st.range.from, m.finishedAt);
  assert.ok(st.range.to, 'the newest WAL in the bucket');
  assert.deepEqual(
    st.windows.map((w) => w.generation),
    [GEN],
  );
});

test("a database that is not the archive's gets no base backup", async () => {
  reset();
  fs.writeFileSync(flag('sysid'), OTHER);
  try {
    setMarker({});
    await assert.rejects(P.pitrBaseBackup('demo'), /not the one this archive belongs to/);
  } finally {
    fs.writeFileSync(flag('sysid'), SYSID);
  }
});

test('a marker from before generations ships to the old layout, then starts a generation', async () => {
  reset();
  fs.writeFileSync(
    markerFile,
    JSON.stringify({ enabledAt: '2026-11-01T00:00:00Z', lastBase: new Date().toISOString() }),
  );
  fs.writeFileSync(path.join(wal, SEG1), segment());
  old(path.join(wal, SEG1));
  await P.pitrTick();
  assert.ok(fs.existsSync(path.join(bucket, 'b', 'demo', 'pitr', 'wal', `${SEG1}.gz.age`)), 'old layout');
  const m = marker();
  assert.match(m.generation, new RegExp(`^${SYSID}-\\d{8}T\\d{6}Z$`));
  assert.equal(m.systemId, SYSID);
  // The new generation got its own base right away.
  assert.ok(m.lastBase);
  assert.ok(fs.existsSync(path.join(genDir(m.generation), 'base')));
});

test('status: a failed listing is shown, not taken for an empty archive', async () => {
  reset();
  setMarker({});
  fs.writeFileSync(flag('fail-list'), '');
  const st = await P.pitrStatus('demo');
  assert.equal(st.state, 'degraded');
  assert.ok(st.issues.includes('list'));
  assert.match(st.listError ?? '', /403 forbidden/);
  assert.equal(st.range.to, null);
  fs.rmSync(flag('fail-list'));
  // Old WAL waiting and no recent base are problems too.
  setMarker({ lastBase: '2026-11-01T00:00:00Z' });
  fs.writeFileSync(path.join(wal, SEG1), segment());
  fs.utimesSync(path.join(wal, SEG1), new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
  const st2 = await P.pitrStatus('demo');
  assert.ok(st2.issues.includes('backlog'));
  assert.ok(st2.issues.includes('base'));
  assert.equal(st2.oldestPendingAt, new Date(fs.statSync(path.join(wal, SEG1)).mtimeMs).toISOString());
  reset();
});

test('deleting a project uploads its waiting WAL first, or is refused', async () => {
  reset();
  setMarker({});
  fs.writeFileSync(path.join(wal, SEG2), segment());
  fs.writeFileSync(flag('fail-upload'), '');
  await assert.rejects(P.pitrBeforeDelete('demo'), /1 archived WAL file\(s\) .* could not be uploaded .* not deleted/);
  assert.ok(fs.existsSync(path.join(wal, SEG2)));
  await P.pitrBeforeDelete('demo', true); // given up explicitly
  fs.rmSync(flag('fail-upload'));
  fs.rmSync(path.join(genDir(), 'wal', `${SEG2}.gz.age`), { force: true });
  await P.pitrBeforeDelete('demo');
  assert.equal(shipped(SEG2), true);
  assert.ok(!fs.existsSync(path.join(wal, SEG2)));
});

test('a restore to a moment the archive does not reach is refused before anything is made', async () => {
  reset();
  setMarker({});
  const req = { identity: 'AGE-SECRET-KEY-1X', gwPort: 54321, publicUrl: 'https://copy.example.com' };
  const later = new Date(Date.now() + 3600_000).toISOString();
  // Past the newest WAL (uploaded just now).
  await assert.rejects(
    P.pitrRestore('demo', 'demo-copy', { ...req, time: later }),
    /does not reach .* restore the newest archived state|ends at/,
  );
  assert.ok(!fs.existsSync(path.join(home, 'projects', 'demo-copy')));
  // Past the end of a generation that is no longer written: PITR was off then.
  setMarker({ generation: `${SYSID}-20270101T000000Z` });
  await assert.rejects(
    P.pitrRestore('demo', 'demo-copy', { ...req, time: later }),
    /the archive of that period ends at .*point-in-time recovery was off after it/,
  );
  setMarker({});
  // Before the first base: nothing to start from.
  await assert.rejects(
    P.pitrRestore('demo', 'demo-copy', { ...req, time: '2026-01-01T00:00:00Z' }),
    /no base backup finished before/,
  );
  // A later project with the same name (other keys) does not get this one's past.
  fs.writeFileSync(path.join(proj, '.env'), 'HANGAR_SLUG=demo\nJWT_SECRET=a-new-project-with-the-same-name\n');
  try {
    await assert.rejects(P.pitrRestore('demo', 'demo-copy', { ...req, latest: true }), /no base backup finished/);
    assert.deepEqual((await P.pitrStatus('demo')).windows, []);
  } finally {
    fs.writeFileSync(path.join(proj, '.env'), 'HANGAR_SLUG=demo\nJWT_SECRET=one-secret-for-the-tests-only\n');
  }
});
