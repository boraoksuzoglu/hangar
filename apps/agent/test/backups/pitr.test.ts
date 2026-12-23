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
  chooseGenerations,
  generationStart,
  newGeneration,
  parsePitrListing,
  pickBase,
  planWal,
  walGaps,
  walHeader,
  walRange,
  walRun,
  windowOf,
} from '../../src/backups/pitr-plan.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-pitr-'));
const bin = path.join(home, 'bin');
const bucket = path.join(home, 'bucket');
const flag = (name: string) => path.join(home, name);
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
fs.mkdirSync(path.join(bucket, 'b'), { recursive: true });
// age: -r marks what it "encrypts"; -d takes the mark off again (anything
// without it does not decrypt).
fs.writeFileSync(
  path.join(bin, 'age'),
  `#!/bin/sh\n[ "$1" = "-r" ] && { printf 'FAKEAGE\\n'; exec cat; }\n[ "$1" = "-d" ] && { read -r m; [ "$m" = FAKEAGE ] || exit 1; exec cat; }\nexit 2\n`,
  { mode: 0o755 },
);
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
// "archives" segments 3 and 4 into the project's hangar_wal. `cat` of
// Vault's key prints the "vault-key" file when there is one; with
// "docker-down" it and the key folder's listing fail as Docker does, and
// Vault's secret count comes from "vault-secrets" ("?": the query fails).
// Anything else succeeds.
fs.writeFileSync(
  path.join(bin, 'docker'),
  `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const home = ${JSON.stringify(home)};
const args = process.argv.slice(2);
const down = fs.existsSync(path.join(home, 'docker-down'));
if (down && (args.includes('cat') || args.includes('ls'))) {
  process.stderr.write('Error response from daemon: container is restarting');
  process.exit(1);
}
if (args.includes('cat') && args.at(-1) === '/etc/postgresql-custom/pgsodium_root.key') {
  if (!fs.existsSync(path.join(home, 'vault-key'))) process.exit(1);
  process.stdout.write(fs.readFileSync(path.join(home, 'vault-key')));
  process.exit(0);
}
if (!args.includes('psql')) process.exit(0);
const sysid = fs.readFileSync(path.join(home, 'sysid'), 'utf8').trim();
const i = args.indexOf('-tAc');
if (i >= 0) {
  const sql = args[i + 1];
  const secrets = fs.existsSync(path.join(home, 'vault-secrets')) ? fs.readFileSync(path.join(home, 'vault-secrets'), 'utf8').trim() : '0';
  if (/to_regclass/.test(sql)) console.log('t');
  else if (/from vault/.test(sql)) { if (secrets === '?') process.exit(2); console.log(secrets); }
  else if (/pg_control_system/.test(sql)) { const t = path.join(home, 'timeline'); console.log(sysid + ' ' + (fs.existsSync(t) ? fs.readFileSync(t, 'utf8') : '1') + ' 16MB'); }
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

const P = await import('../../src/backups/pitr.ts');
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
  // A base that conclusively is not usable (another project's) is passed over.
  finished[bases[1].prefix] = null;
  assert.equal((await pickBase(bases, new Date('2026-12-10T10:30:00Z'), fin))?.prefix, bases[0].prefix);
  assert.equal(await pickBase(bases, new Date('2026-12-09T10:10:00Z'), fin), null);
  // One that cannot be checked (its manifest unreadable) is never stepped
  // over for an older one: the choice is refused, not made silently.
  const unsure = async (b: { prefix: string }) => {
    if (b.prefix === bases[1].prefix) throw new Error('its manifest cannot be read (timeout)');
    return finished[b.prefix];
  };
  await assert.rejects(
    pickBase(bases, new Date('2026-12-10T10:30:00Z'), unsure),
    /newer base backup cannot be checked .*timeout.* an older one is not used/,
  );
  // Not a candidate for the moment (started after it): no effect.
  assert.equal((await pickBase(bases, new Date('2026-12-09T10:30:00Z'), unsure))?.prefix, bases[0].prefix);
});

test('which archive periods a restore may use: never an older one for the newest state', () => {
  const g = (id: string, bases = 1, wal = 1) => ({
    id,
    prefix: `demo/pitr/${id}`,
    bases: Array.from({ length: bases }, (_, i) => ({
      prefix: `demo/pitr/${id}/base/2026-12-0${i + 1}/030000Z`,
      startedAt: `2026-12-0${i + 1}T03:00:00Z`,
      generation: id,
    })),
    wal: Array.from({ length: wal }, () => ({ Path: `wal/${SEG1}.gz.age`, Size: 1, ModTime: '', name: SEG1 })),
  });
  const older = g(`${OTHER}-20261205T000000Z`);
  const newer = g(`${SYSID}-20261101T000000Z`);
  // Ordered by when they started, not by name (the system identifier comes first).
  assert.equal(generationStart(older.id), '2026-12-05T00:00:00Z');
  const ids = (r: ReturnType<typeof chooseGenerations>) => ('use' in r ? r.use.map((x) => x.id) : r.error);
  assert.deepEqual(ids(chooseGenerations([newer, older], { latest: true })), [older.id]);
  // The project archives into a period with nothing in storage yet: the
  // newest state of the period before is not passed off as the newest.
  const cur = `${SYSID}-20261210T000000Z`;
  assert.match(
    ids(chooseGenerations([newer, older], { latest: true, current: cur })) as string,
    /current archive period .* nothing recoverable .* only restored when that period is chosen explicitly/,
  );
  // The newest period has WAL but no base yet: refused as well.
  assert.match(
    ids(chooseGenerations([older, g(cur, 0)], { latest: true, current: cur })) as string,
    /newest archive period .* has no base backup yet/,
  );
  // A moment: every complete period (the WAL decides which one reaches it).
  assert.deepEqual(ids(chooseGenerations([newer, older, g('legacy')], { latest: false })), [newer.id, older.id]);
  // The legacy layout only when chosen.
  assert.match(ids(chooseGenerations([g('legacy')], { latest: true })) as string, /old format .* chosen explicitly/);
  assert.deepEqual(ids(chooseGenerations([g('legacy'), older], { latest: true, explicit: 'legacy' })), ['legacy']);
  assert.deepEqual(ids(chooseGenerations([newer, older], { latest: true, explicit: newer.id })), [newer.id]);
  assert.match(ids(chooseGenerations([older], { latest: false, explicit: newer.id })) as string, /no archive period/);
  // The marker cannot be read: which period is current is unknown, so the
  // newest state is not guessed from what the bucket shows.
  assert.match(
    ids(chooseGenerations([newer, older], { latest: true, currentUnknown: true })) as string,
    /marker .* cannot be read.* only restored when its period is chosen explicitly/,
  );
  assert.deepEqual(ids(chooseGenerations([newer, older], { latest: false, currentUnknown: true })), [
    newer.id,
    older.id,
  ]);
  assert.deepEqual(ids(chooseGenerations([newer, older], { latest: true, currentUnknown: true, explicit: older.id })), [
    older.id,
  ]);
});

test('the moment keeps its fraction of a second in the recovery target', () => {
  assert.equal(P.recoveryTargetTime(new Date('2026-12-09T10:39:27.900Z')), '2026-12-09 10:39:27.900+00');
  assert.equal(P.recoveryTargetTime(new Date('2026-12-09T10:39:27Z')), '2026-12-09 10:39:27.000+00');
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
  // Between a switch to the other server and the first base there: no "wait a few minutes".
  const went = [...whole, w('000000020000000000000007', '2026-12-12T11:40:00Z')];
  const gap = planWal(went, start, { when: new Date('2026-12-12T11:30:00Z') });
  assert.ok('error' in gap && /switched servers.* up to 2026-12-12T11:00:00Z, or a later one/.test(gap.error));
  assert.ok('fetch' in planWal(went, start, { when: new Date('2026-12-12T10:04:00Z') }));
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
    st.windows.map((w) => [w.generation, w.current, w.legacy]),
    [[GEN, true, false]],
  );
});

test("a base backup carries Vault's key (it is not in the data directory)", async () => {
  reset();
  setMarker({ lastBase: undefined });
  fs.rmSync(genDir(), { recursive: true, force: true });
  const key = Array.from({ length: 64 }, (_, i) => ((i * 5) % 16).toString(16)).join('');
  const objectOf = (m: { prefix?: string }) => path.join(bucket, 'b', m.prefix ?? '', 'vault-key.age');
  fs.writeFileSync(flag('vault-key'), `${key}\n`);
  try {
    const m = await P.pitrBaseBackup('demo');
    assert.equal(m.vaultKey, true);
    // age (stand-in) marks what it encrypted.
    assert.equal(fs.readFileSync(objectOf(m), 'utf8'), `FAKEAGE\n${key}`);
  } finally {
    fs.rmSync(flag('vault-key'));
  }
  // An image without a key (and no secret in Vault): the base is made all the same, and says it has none.
  fs.rmSync(genDir(), { recursive: true, force: true }); // (a base in the same second has the same folder)
  const m = await P.pitrBaseBackup('demo');
  assert.equal(m.vaultKey, false);
  assert.equal(fs.existsSync(objectOf(m)), false);
});

test('a copy from a moment refuses a base whose declared Vault key is missing or not a key, before anything is made', async () => {
  reset();
  setMarker({ lastBase: undefined });
  fs.rmSync(genDir(), { recursive: true, force: true });
  const key = Array.from({ length: 64 }, (_, i) => ((i * 7) % 16).toString(16)).join('');
  fs.writeFileSync(flag('vault-key'), `${key}\n`);
  // A base folder of its own (one per second; manifests are cached by folder).
  await new Promise((r) => setTimeout(r, 1100));
  let m;
  try {
    m = await P.pitrBaseBackup('demo');
  } finally {
    fs.rmSync(flag('vault-key'));
  }
  assert.equal(m.vaultKey, true);
  const object = path.join(bucket, 'b', m.prefix ?? '', 'vault-key.age');
  const req = { identity: 'AGE-SECRET-KEY-1X', gwPort: 54321, publicUrl: 'https://copy.example.com', latest: true };
  // Not a key.
  fs.writeFileSync(object, 'FAKEAGE\nnot-a-key');
  await assert.rejects(
    P.pitrRestore('demo', 'demo-copy', req),
    /says it carries Vault's key, but vault-key\.age is not a valid key/,
  );
  assert.ok(!fs.existsSync(path.join(home, 'projects', 'demo-copy')));
  // Gone from the bucket.
  fs.rmSync(object);
  await assert.rejects(
    P.pitrRestore('demo', 'demo-copy', req),
    /says it carries Vault's key, but vault-key\.age could not be read/,
  );
  assert.ok(!fs.existsSync(path.join(home, 'projects', 'demo-copy')));
});

test('a base backup whose Vault key cannot be read fails while Vault has secrets (or when that is unknown)', async () => {
  reset();
  setMarker({ lastBase: undefined });
  fs.rmSync(genDir(), { recursive: true, force: true });
  const manifests = () =>
    fs.existsSync(path.join(genDir(), 'base'))
      ? fs
          .readdirSync(path.join(genDir(), 'base'), { recursive: true })
          .filter((f) => String(f).endsWith('manifest.json'))
      : [];
  fs.writeFileSync(flag('docker-down'), '');
  try {
    fs.writeFileSync(flag('vault-secrets'), '3');
    await assert.rejects(P.pitrBaseBackup('demo'), /Vault's key .* could not be read .*Vault holds 3 secret\(s\)/);
    fs.writeFileSync(flag('vault-secrets'), '?');
    await assert.rejects(P.pitrBaseBackup('demo'), /could not be checked whether Vault holds secrets/);
    assert.equal(manifests().length, 0, 'no base published');
    assert.equal(fs.existsSync(path.join(genDir(), 'base')), false, 'nothing uploaded');
    // No secret depends on it: the base is made, without a key.
    fs.writeFileSync(flag('vault-secrets'), '0');
    const m = await P.pitrBaseBackup('demo');
    assert.equal(m.vaultKey, false);
  } finally {
    fs.rmSync(flag('docker-down'), { force: true });
    fs.rmSync(flag('vault-secrets'), { force: true });
  }
});

test('a missing key file is not taken for no key while Vault holds secrets', async () => {
  reset();
  setMarker({ lastBase: undefined });
  fs.rmSync(genDir(), { recursive: true, force: true });
  // No key file (the folder lists without it), but the running Postgres
  // still has the key it loaded: its secrets need it.
  try {
    fs.writeFileSync(flag('vault-secrets'), '2');
    await assert.rejects(P.pitrBaseBackup('demo'), /Vault's key .* is missing, and Vault holds 2 secret\(s\)/);
    fs.writeFileSync(flag('vault-secrets'), '?');
    await assert.rejects(
      P.pitrBaseBackup('demo'),
      /is missing, and it could not be checked whether Vault holds secrets/,
    );
    assert.equal(fs.existsSync(path.join(genDir(), 'base')), false, 'nothing uploaded');
  } finally {
    fs.rmSync(flag('vault-secrets'), { force: true });
  }
});

test('a key file that is not a key is not taken for no key', async () => {
  reset();
  setMarker({ lastBase: undefined });
  fs.rmSync(genDir(), { recursive: true, force: true });
  fs.writeFileSync(flag('vault-key'), 'garbage\n');
  fs.writeFileSync(flag('vault-secrets'), '1');
  try {
    await assert.rejects(P.pitrBaseBackup('demo'), /is not a key this Hangar knows/);
  } finally {
    fs.rmSync(flag('vault-key'), { force: true });
    fs.rmSync(flag('vault-secrets'), { force: true });
  }
  // (the tests below expect a base of this period)
  assert.equal((await P.pitrBaseBackup('demo')).vaultKey, false);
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

test('without storage settings, a delete with PITR on (or a damaged marker) is refused, not let through', async () => {
  reset();
  const cfg = path.join(home, 'config', 'backup.env');
  const saved = fs.readFileSync(cfg, 'utf8');
  try {
    setMarker({});
    fs.writeFileSync(path.join(wal, SEG2), segment());
    // Incomplete settings (only the recipient left) count as none.
    fs.writeFileSync(cfg, `BACKUP_AGE_RECIPIENT=age1${'q'.repeat(58)}\n`);
    await assert.rejects(
      P.pitrBeforeDelete('demo'),
      /point-in-time recovery is on .* backup storage is not set up .* 1 waiting WAL file\(s\) cannot be uploaded; the project was not deleted/,
    );
    fs.rmSync(cfg);
    await assert.rejects(P.pitrBeforeDelete('demo'), /backup storage is not set up/);
    // A damaged marker says so, with or without storage.
    fs.writeFileSync(markerFile, '{"enabledAt": "2026-12-01T00:00:00Z", "generati');
    await assert.rejects(P.pitrBeforeDelete('demo'), /marker .* is damaged/);
    assert.ok(fs.existsSync(path.join(wal, SEG2)), 'the WAL stays');
    // Given up explicitly, it may go on; PITR off (no marker) has nothing to keep.
    await P.pitrBeforeDelete('demo', true);
    fs.rmSync(markerFile);
    await P.pitrBeforeDelete('demo');
  } finally {
    fs.writeFileSync(cfg, saved);
    setMarker({});
  }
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
    await assert.rejects(
      P.pitrRestore('demo', 'demo-copy', { ...req, latest: true, generation: GEN }),
      /no base backup finished/,
    );
    assert.deepEqual((await P.pitrStatus('demo')).windows, []);
  } finally {
    fs.writeFileSync(path.join(proj, '.env'), 'HANGAR_SLUG=demo\nJWT_SECRET=one-secret-for-the-tests-only\n');
  }
});

test('a damaged marker stops shipping, switching off and deleting; it is never taken for "off"', async () => {
  reset();
  fs.rmSync(path.join(bucket, 'b', 'demo', 'pitr', 'wal'), { recursive: true, force: true });
  fs.writeFileSync(path.join(wal, SEG1), segment());
  old(path.join(wal, SEG1));
  // A write cut off half-way (before markers were written atomically).
  fs.writeFileSync(markerFile, '{"enabledAt": "2026-12-01T00:00:00Z", "generati');
  await P.pitrTick();
  assert.ok(fs.existsSync(path.join(wal, SEG1)), 'kept on the server');
  assert.equal(shipped(SEG1, 'legacy'), false);
  assert.ok(!fs.existsSync(path.join(bucket, 'b', 'demo', 'pitr', 'wal', `${SEG1}.gz.age`)), 'not in the old layout');
  const st = await P.pitrStatus('demo');
  assert.equal(st.state, 'degraded');
  assert.equal(st.enabled, true);
  assert.ok(st.issues.includes('marker'));
  assert.match(st.markerError ?? '', /marker .* is damaged/);
  await assert.rejects(P.pitrBeforeDelete('demo'), /marker .* is damaged/);
  await assert.rejects(P.disablePitr('demo'), /marker .* is damaged/);
  await assert.rejects(P.enablePitr('demo'), /marker .* is damaged/);
  assert.ok(fs.existsSync(path.join(wal, SEG1)));
  // The newest state is not guessed while the current period is unknown.
  await assert.rejects(
    P.pitrRestore('demo', 'demo-copy', {
      identity: 'AGE-SECRET-KEY-1X',
      gwPort: 54321,
      publicUrl: 'https://copy.example.com',
      latest: true,
    }),
    /marker .* cannot be read.* only restored when its period is chosen explicitly/,
  );
  assert.ok(!fs.existsSync(path.join(home, 'projects', 'demo-copy')));
  // Readable JSON that is not a marker (a generation without its database) is damaged too.
  fs.writeFileSync(markerFile, JSON.stringify({ enabledAt: '2026-12-01T00:00:00Z', generation: GEN }));
  assert.ok((await P.pitrStatus('demo')).issues.includes('marker'));
  // Given up explicitly, a delete may go on.
  await P.pitrBeforeDelete('demo', true);
  // Markers are replaced in one step: no temporary file is left.
  setMarker({});
  await P.pitrTick();
  assert.equal(shipped(SEG1), true);
  assert.deepEqual(
    fs.readdirSync(path.dirname(markerFile)).filter((f) => f.startsWith('pitr.json.')),
    [],
  );
});

test('the newest state is never taken from an older period when a newer one cannot be read', async () => {
  reset();
  // Two periods with a base each: an older one (another database before a
  // move) and the current one, whose manifest cannot be read right now.
  const NEW = `${SYSID}-20271201T000000Z`;
  const OLD = `${OTHER}-20261101T000000Z`;
  const keyId = JSON.parse(
    fs.readFileSync(
      path.join(
        genDir(),
        'base',
        ...fs
          .readdirSync(path.join(genDir(), 'base'), { recursive: true })
          .map(String)
          .find((f) => f.endsWith('manifest.json'))!
          .split(path.sep),
      ),
      'utf8',
    ),
  ).keyId;
  const put = (g: string, rel: string, body: string | Buffer) => {
    const f = path.join(genDir(g), rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  };
  const base = (g: string, sysid: string, manifest?: string) => {
    const at = '2026-12-11/030000Z';
    for (const f of ['base.tar.gz.age', 'label.age']) put(g, `base/${at}/${f}`, 'x');
    put(
      g,
      `base/${at}/manifest.json`,
      manifest ??
        JSON.stringify({
          format: 2,
          generation: g,
          systemId: sysid,
          keyId,
          startedAt: '2026-12-11T03:00:00Z',
          finishedAt: '2026-12-11T03:10:00Z',
          startFile: SEG1,
        }),
    );
    put(g, `wal/${SEG1}.gz.age`, 'x');
  };
  try {
    base(OLD, OTHER);
    base(NEW, SYSID, '{"format": 2, "startedAt": "2026-12-11T03:00:00Z", "finish');
    setMarker({ generation: NEW });
    const req = { identity: 'AGE-SECRET-KEY-1X', gwPort: 54321, publicUrl: 'https://copy.example.com' };
    await assert.rejects(
      P.pitrRestore('demo', 'demo-copy', { ...req, latest: true }),
      /restore refused: a newer base backup cannot be checked .*manifest is damaged/,
    );
    assert.ok(!fs.existsSync(path.join(home, 'projects', 'demo-copy')), 'nothing made');
    // The status shows the period it cannot check, rather than leaving it out.
    const st = await P.pitrStatus('demo');
    assert.ok(st.issues.includes('list'));
    assert.match(st.listError ?? '', /manifest is damaged/);
    // A base whose manifest does not record the database and the keys is
    // used only when its period is chosen explicitly.
    fs.rmSync(genDir(NEW), { recursive: true });
    setMarker({ generation: OLD, systemId: OTHER });
    for (const f of ['base.tar.gz.age', 'label.age']) put(OLD, `base/2026-12-11/040000Z/${f}`, 'x');
    put(
      OLD,
      'base/2026-12-11/040000Z/manifest.json',
      JSON.stringify({ format: 1, startedAt: '2026-12-11T04:00:00Z', finishedAt: '2026-12-11T04:10:00Z' }),
    );
    await assert.rejects(
      P.pitrRestore('demo', 'demo-copy', { ...req, time: '2026-12-11T04:20:00Z' }),
      new RegExp(`made before Hangar recorded .* choose its archive period \\(${OLD}\\) explicitly`),
    );
    await assert.rejects(
      P.pitrRestore('demo', 'demo-copy', { ...req, time: '2026-12-11T04:20:00Z', generation: 'nope' }),
      /invalid archive period/,
    );
    assert.ok(!fs.existsSync(path.join(home, 'projects', 'demo-copy')));
  } finally {
    for (const g of [NEW, OLD]) fs.rmSync(genDir(g), { recursive: true, force: true });
    setMarker({});
  }
});

test('failover: WAL of the time before a takeover goes to its archive, from a server that is a copy now', async () => {
  reset();
  fs.rmSync(genDir(), { recursive: true, force: true });
  const { putWalAside } = await import('../../src/failover/wal.ts');
  const { store } = await import('../../src/failover/local.ts');
  const whole = Buffer.concat([segment(), Buffer.alloc(1024 * 1024 - segment().length)]);
  setMarker({ generation: GEN, systemId: SYSID, walSegSize: 1024 * 1024, lastBase: undefined });
  fs.writeFileSync(path.join(wal, SEG1), whole);
  fs.writeFileSync(path.join(wal, SEG2), segment()); // cut short
  await putWalAside(proj);
  assert.deepEqual(fs.readdirSync(wal), []);
  // The data is the other server's from here on, and so is what gets archived there.
  fs.writeFileSync(path.join(wal, '000000020000000000000005'), whole);
  old(path.join(wal, '000000020000000000000005'));
  store.saveDatabase('sb-demo', { pg: {} as never });
  store.saveMode('sb-demo', 'standby');
  fs.writeFileSync(flag('fail-upload'), '');
  await P.pitrTick();
  assert.ok(fs.existsSync(path.join(proj, '.hangar/pitr-wal', GEN, SEG1)), 'kept while the storage is down');
  fs.rmSync(flag('fail-upload'));
  await P.pitrTick();
  assert.deepEqual([shipped(SEG1), shipped(SEG2), shipped('000000020000000000000005')], [true, false, false]);
  assert.ok(!fs.existsSync(path.join(proj, '.hangar/pitr-wal')));
  assert.ok(!fs.existsSync(path.join(genDir(), 'base')), 'a copy takes no base backup');
  store.removeDatabase('sb-demo');
});

test('failover: a base backup that a switch cut off does not hold up the one after the next takeover', async () => {
  reset();
  fs.rmSync(genDir(), { recursive: true, force: true });
  const bases = () => fs.existsSync(path.join(genDir(), 'base')) && fs.readdirSync(path.join(genDir(), 'base')).length;
  setMarker({ generation: GEN, systemId: SYSID, lastBase: undefined, lastBaseAttempt: undefined });
  fs.writeFileSync(flag('timeline'), '2');
  fs.writeFileSync(flag('fail-upload'), '');
  await P.pitrTick();
  fs.rmSync(flag('fail-upload'));
  assert.deepEqual([marker().lastBase, marker().attemptTimeline], [undefined, 2]);
  await P.pitrTick();
  assert.ok(!marker().lastBase, 'the same database waits before it tries again');
  fs.writeFileSync(flag('timeline'), '4');
  await P.pitrTick();
  fs.rmSync(flag('timeline'));
  assert.ok(marker().lastBase);
  assert.ok(bases());
});

test('failover: the server that took over starts with a base backup, and both name one archive', async () => {
  reset();
  fs.rmSync(genDir(), { recursive: true, force: true });
  const now = new Date().toISOString();
  setMarker({
    generation: GEN,
    systemId: SYSID,
    timeline: 1,
    lastBase: now,
    lastBaseAttempt: new Date(Date.now() - 5).toISOString(),
  });
  await P.pitrTick();
  assert.ok(!fs.existsSync(path.join(genDir(), 'base')), 'the one of today is enough');
  fs.writeFileSync(flag('timeline'), '2');
  await P.pitrTick();
  fs.rmSync(flag('timeline'));
  assert.equal(fs.readdirSync(path.join(genDir(), 'base')).length, 1);
  const a = (await P.archiveOf('demo'))!;
  assert.deepEqual([a.generation, a.systemId], [GEN, SYSID]);
  // On the other server: its own notes on this archive stay, those on another go.
  await P.joinArchive('demo', a);
  assert.ok(marker().lastBase);
  await P.joinArchive('demo', { ...a, generation: `${SYSID}-20261202T000000Z` });
  assert.equal(marker().lastBase, undefined);
  await assert.rejects(() => P.joinArchive('demo', { ...a, generation: '../x' }), /invalid archive/);
  await P.joinArchive('demo', null);
  assert.equal(await P.archiveOf('demo'), null);
});
