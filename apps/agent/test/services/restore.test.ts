// Restoring a service over its live data: nothing live is touched before the
// whole backup is downloaded, decrypted and checked, and a failure after that
// puts the previous data back. age, rclone and docker are stand-ins (a marked
// pass-through, a bucket in a local folder, and volumes as local folders with
// the helper container's shell run on the host), so the real restore code,
// pipes and checks run.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-svcrestore-'));
const bin = path.join(home, 'bin');
const bucket = path.join(home, 'bucket');
const vols = path.join(home, 'volumes');
const labelDir = path.join(home, 'labels');
const calls = path.join(home, 'docker-calls');
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
fs.mkdirSync(vols);
fs.mkdirSync(labelDir);
fs.mkdirSync(path.join(bucket, 'b'), { recursive: true });
fs.writeFileSync(
  path.join(bin, 'age'),
  `#!/bin/sh
if [ "$1" = "-r" ]; then printf 'FAKEAGE\\n'; exec cat; fi
if [ "$1" = "-d" ]; then
  grep -q AGE-SECRET-KEY-1GOOD "$3" || { echo 'no identity matched any of the recipients' >&2; exit 1; }
  IFS= read -r h; [ "$h" = FAKEAGE ] || { echo 'header is invalid' >&2; exit 1; }
  # A cut-off object ends with TRUNCATED: age fails on its last chunk.
  cat > "$3.out"; if grep -q TRUNCATED "$3.out"; then head -c 3 "$3.out"; echo 'unexpected EOF' >&2; exit 1; fi
  exec cat "$3.out"
fi
exit 2
`,
  { mode: 0o755 },
);
fs.writeFileSync(
  path.join(bin, 'rclone'),
  `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const root = ${JSON.stringify(bucket)};
const args = process.argv.slice(2);
const target = path.join(root, args[args.length - 1].replace(/^hb:/, ''));
if (args[0] === 'cat') { if (!fs.existsSync(target)) { console.error('object not found'); process.exit(3); } fs.createReadStream(target).pipe(process.stdout); }
else process.exit(2);
`,
  { mode: 0o755 },
);
// docker: named volumes are folders under volumes/; "docker run -v name:/mnt
// … sh -c <script>" runs the script on the host with the mount points
// replaced by those folders. compose: up/stop/ps, and pg_restore / redis-cli
// inside the service. A file "fail-<what>" in the home makes that step fail.
fs.writeFileSync(
  path.join(bin, 'docker'),
  `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const home = ${JSON.stringify(home)}, vols = ${JSON.stringify(vols)}, labels = ${JSON.stringify(labelDir)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n');
const fail = (w) => fs.existsSync(path.join(home, 'fail-' + w));
const stdin = () => { try { return fs.readFileSync(0); } catch { return Buffer.alloc(0); } };
if (args[0] === 'volume') {
  // A volume's labels are in labels/<name> ("key=value"); folders without
  // one are the compose project's own volumes (hangar_<project>_<name>).
  const label = (v) => { try { return fs.readFileSync(path.join(labels, v), 'utf8'); } catch { return ''; } };
  if (args[1] === 'ls') {
    const f = args[args.indexOf('--filter') + 1];
    const all = fs.readdirSync(vols);
    let out;
    if (f.startsWith('label=com.docker.compose.project=')) { const p = f.split('=')[2] + '_'; out = all.filter((v) => v.startsWith(p) && !label(v)); }
    else if (f === 'label=hangar.prerestore') out = all.filter((v) => label(v).startsWith('hangar.prerestore='));
    else out = all.filter((v) => label(v) === f.slice('label='.length));
    console.log(out.join('\\n')); process.exit(0);
  }
  if (args[1] === 'inspect') {
    const v = args[args.length - 1];
    if (!fs.existsSync(path.join(vols, v))) { console.error('no such volume'); process.exit(1); }
    if (args.includes('--format')) console.log(label(v).replace(/^hangar\\.prerestore=/, ''));
    process.exit(0);
  }
  if (args[1] === 'create') {
    if (fail('snapshot')) { console.error('no space left on device'); process.exit(1); }
    const v = args[args.length - 1];
    fs.mkdirSync(path.join(vols, v), { recursive: true });
    if (args[2] === '--label') fs.writeFileSync(path.join(labels, v), args[3]);
    process.exit(0);
  }
  if (args[1] === 'rm') { const v = args[args.length - 1]; fs.rmSync(path.join(vols, v), { recursive: true, force: true }); fs.rmSync(path.join(labels, v), { force: true }); process.exit(0); }
}
if (args[0] === 'run') {
  let script = args[args.length - 1];
  for (let i = 0; i < args.length; i++) if (args[i] === '-v') {
    const [name, mnt] = args[i + 1].split(':');
    const dir = path.join(vols, name); fs.mkdirSync(dir, { recursive: true });
    script = script.split(mnt + '/').join(dir + '/').replace(new RegExp(mnt + '(?=\\\\s|$)', 'g'), dir);
  }
  const r = cp.spawnSync('sh', ['-c', script], { stdio: ['inherit', 'inherit', 'inherit'] });
  if (/-xf -|dump.rdb/.test(script)) fs.writeFileSync(path.join(home, 'restored'), '');
  process.exit(r.status ?? 1);
}
if (args[0] === 'compose') {
  const sub = args[1];
  if (sub === 'ps') { console.log(JSON.stringify({ Service: 'main', State: 'running', Health: 'healthy', Status: 'Up' })); process.exit(0); }
  if (sub === 'stop' || sub === 'pull') process.exit(0);
  if (sub === 'down') process.exit(0);
  // fail-up: the first start after the restored data is in place fails.
  if (sub === 'up') { if (fail('up') && fs.existsSync(path.join(home, 'restored'))) { fs.rmSync(path.join(home, 'fail-up')); console.error('container is unhealthy'); process.exit(1); } process.exit(0); }
  if (sub === 'exec') {
    const cmd = args[4];
    const data = path.join(vols, 'hangar_svc_' + process.env.SLUG_HINT + '_data');
    if (cmd === 'pg_restore' && args.includes('--list')) {
      // Like pg_restore: the table of contents only (the head of the
      // archive), and a listing of it (long for a big archive: BIGTOC).
      const head = Buffer.alloc(64); let n = 0;
      while (n < head.length) { let r = 0; try { r = fs.readSync(0, head, n, head.length - n); } catch { break; } if (!r) break; n += r; }
      const h = head.subarray(0, n).toString();
      if (!h.startsWith('PGDMP')) { console.error('pg_restore: error: input file does not appear to be a valid archive'); process.exit(1); }
      if (h.includes('BIGTOC')) fs.writeSync(1, Buffer.alloc(8 * 1024 * 1024, 'x'));
      process.exit(0);
    }
    if (cmd === 'pg_restore') {
      const input = stdin().toString();
      if (!args.includes('--single-transaction')) { console.error('expected one transaction'); process.exit(9); }
      fs.writeFileSync(path.join(data, 'db'), 'half restored');
      fs.writeFileSync(path.join(home, 'restored'), '');
      if (input.includes('FAILME')) { console.error('pg_restore: error: COPY failed for table "orders": ERROR: invalid input syntax'); process.exit(1); }
      fs.writeFileSync(path.join(data, 'db'), input);
      process.exit(0);
    }
    if (cmd === 'redis-cli') { console.log('aof_enabled:1\\r\\naof_rewrite_in_progress:0\\r\\n'); process.exit(0); }
  }
}
console.error('fake docker: unexpected ' + args.join(' ')); process.exit(2);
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

const S = await import('../../src/services/services.ts');
const GOOD = 'AGE-SECRET-KEY-1GOOD';
const WRONG = 'AGE-SECRET-KEY-1OTHERKEY';

function service(slug: string, template: string, backup: unknown[]) {
  const dir = path.join(home, 'services', slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), `HANGAR_SLUG=${slug}\nPOSTGRES_USER=app\nPOSTGRES_DB=app\n`);
  fs.writeFileSync(path.join(dir, '.hangar-service.json'), JSON.stringify({ id: template, backup }));
  fs.writeFileSync(
    path.join(dir, 'compose.yml'),
    `name: hangar_svc_\${HANGAR_SLUG}\nservices:\n  main:\n    volumes:\n      - data:/data\nvolumes:\n  data:\n`,
  );
  const data = path.join(vols, `hangar_svc_${slug}_data`);
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'live.txt'), 'LIVE DATA');
  return data;
}
function putBackup(slug: string, template: string, objects: Record<string, Buffer | string>) {
  const prefix = `_services/${slug}/2026-12-10/003000Z`;
  const d = path.join(bucket, 'b', prefix);
  fs.mkdirSync(d, { recursive: true });
  const sizes: Record<string, number> = {};
  for (const [name, body] of Object.entries(objects)) {
    fs.writeFileSync(path.join(d, `${name}.age`), Buffer.concat([Buffer.from('FAKEAGE\n'), Buffer.from(body)]));
    sizes[`${name}.age`] = 1;
  }
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ template, objects: sizes }));
  return prefix;
}
const tarOf = (files: Record<string, string>) => {
  const d = fs.mkdtempSync(path.join(home, 'tar-'));
  for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(d, n), t);
  return execFileSync('tar', ['-C', d, '-cf', '-', '.']);
};
const reset = () => {
  for (const f of fs.readdirSync(home)) if (f.startsWith('fail-') || f === 'restored') fs.rmSync(path.join(home, f));
  fs.writeFileSync(calls, '');
};
const dockerCalls = () => fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean);
// Pre-restore copies: the volumes that carry the label.
const leftovers = () => fs.readdirSync(labelDir).filter((v) => fs.existsSync(path.join(vols, v)));

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const KUMA = [{ type: 'volume', volume: 'data', stop: ['kuma'], file: 'data.tar' }];

test('volume: a wrong key fails before the service is stopped or its volume touched', async () => {
  reset();
  const data = service('kuma1', 'uptime-kuma', KUMA);
  const source = putBackup('kuma1', 'uptime-kuma', { 'data.tar': tarOf({ 'kuma.db': 'FROM BACKUP' }) });
  await assert.rejects(S.restoreService('kuma1', { source, identity: WRONG }), /decryption failed/);
  assert.equal(fs.readFileSync(path.join(data, 'live.txt'), 'utf8'), 'LIVE DATA');
  assert.deepEqual(dockerCalls(), [], 'no docker command ran');
});

test('volume: a cut-off download and a damaged archive fail before anything live is touched', async () => {
  reset();
  const data = service('kuma2', 'uptime-kuma', KUMA);
  const source = putBackup('kuma2', 'uptime-kuma', { 'data.tar': 'TRUNCATED' });
  await assert.rejects(S.restoreService('kuma2', { source, identity: GOOD }), /decryption failed/);
  const bad = putBackup('kuma2', 'uptime-kuma', { 'data.tar': 'this is not a tar archive at all' });
  await assert.rejects(S.restoreService('kuma2', { source: bad, identity: GOOD }), /archive is damaged/);
  assert.equal(fs.readFileSync(path.join(data, 'live.txt'), 'utf8'), 'LIVE DATA');
  assert.deepEqual(dockerCalls(), []);
  assert.deepEqual(fs.readdirSync(path.join(home, 'restore-staging')), [], 'staged objects removed');
});

test('volume: a restore that fails after the volume was replaced puts the previous data back', async () => {
  reset();
  const data = service('kuma3', 'uptime-kuma', KUMA);
  const source = putBackup('kuma3', 'uptime-kuma', { 'data.tar': tarOf({ 'kuma.db': 'FROM BACKUP' }) });
  // The service does not come up on the restored data.
  fs.writeFileSync(path.join(home, 'fail-up'), '');
  await assert.rejects(S.restoreService('kuma3', { source, identity: GOOD }), /previous data was put back/);
  assert.equal(fs.readFileSync(path.join(data, 'live.txt'), 'utf8'), 'LIVE DATA');
  assert.ok(!fs.existsSync(path.join(data, 'kuma.db')), 'the backup contents are gone again');
  assert.deepEqual(leftovers(), [], 'the copy is removed after it was put back');
});

test('volume: a good backup replaces the data and the copy is removed', async () => {
  reset();
  const data = service('kuma4', 'uptime-kuma', KUMA);
  const source = putBackup('kuma4', 'uptime-kuma', { 'data.tar': tarOf({ 'kuma.db': 'FROM BACKUP' }) });
  const r = await S.restoreService('kuma4', { source, identity: GOOD });
  assert.deepEqual(r.report, ['data.tar: restored']);
  assert.equal(fs.readFileSync(path.join(data, 'kuma.db'), 'utf8'), 'FROM BACKUP');
  assert.ok(!fs.existsSync(path.join(data, 'live.txt')));
  assert.deepEqual(leftovers(), []);
  assert.ok(dockerCalls().some((c) => c.startsWith('volume create --label hangar.prerestore=kuma4')));
});

test('volume: no copy of the live data, no restore', async () => {
  reset();
  const data = service('kuma5', 'uptime-kuma', KUMA);
  const source = putBackup('kuma5', 'uptime-kuma', { 'data.tar': tarOf({ 'kuma.db': 'FROM BACKUP' }) });
  fs.writeFileSync(path.join(home, 'fail-snapshot'), '');
  await assert.rejects(S.restoreService('kuma5', { source, identity: GOOD }), /nothing was changed/);
  assert.equal(fs.readFileSync(path.join(data, 'live.txt'), 'utf8'), 'LIVE DATA');
  assert.ok(!dockerCalls().some((c) => c.startsWith('run --rm -i')), 'nothing was extracted');
});

test('redis: a wrong key or a file that is not an RDB never reaches the volume', async () => {
  reset();
  const R = [{ type: 'redis', service: 'redis', file: 'dump.rdb' }];
  const data = service('cache1', 'redis', R);
  const source = putBackup('cache1', 'redis', { 'dump.rdb': 'REDIS0011 snapshot' });
  await assert.rejects(S.restoreService('cache1', { source, identity: WRONG }), /decryption failed/);
  const bad = putBackup('cache1', 'redis', { 'dump.rdb': 'garbage' });
  await assert.rejects(S.restoreService('cache1', { source: bad, identity: GOOD }), /not a Redis snapshot/);
  assert.equal(fs.readFileSync(path.join(data, 'live.txt'), 'utf8'), 'LIVE DATA');
  assert.deepEqual(dockerCalls(), []);
  reset();
  const ok = putBackup('cache1', 'redis', { 'dump.rdb': 'REDIS0011 snapshot' });
  await S.restoreService('cache1', { source: ok, identity: GOOD });
  assert.equal(fs.readFileSync(path.join(data, 'dump.rdb'), 'utf8'), 'REDIS0011 snapshot');
  assert.deepEqual(leftovers(), []);
  // Redis never starts on the old files (a damaged append-only file would stop
  // it): its first start comes after they were replaced.
  const all = dockerCalls();
  const replaced = all.findIndex((c) => c.includes('/hangar-data/dump.rdb'));
  const firstUp = all.findIndex((c) => c.startsWith('compose up'));
  assert.ok(replaced >= 0 && firstUp > replaced, all.join('\n'));
});

test('postgres: one transaction; a failed pg_restore is an error and the previous data comes back', async () => {
  reset();
  const PG = [
    { type: 'pg_dump', service: 'postgres', user: '${POSTGRES_USER}', db: '${POSTGRES_DB}', file: 'db.dump' },
  ];
  process.env.SLUG_HINT = 'pg1';
  const data = service('pg1', 'postgres', PG);
  const notDump = putBackup('pg1', 'postgres', { 'db.dump': 'hello' });
  await assert.rejects(S.restoreService('pg1', { source: notDump, identity: GOOD }), /not a readable pg_dump archive/);
  const failing = putBackup('pg1', 'postgres', { 'db.dump': 'PGDMP FAILME' });
  await assert.rejects(
    S.restoreService('pg1', { source: failing, identity: GOOD }),
    /previous data was put back.*COPY failed/s,
  );
  assert.equal(fs.readFileSync(path.join(data, 'live.txt'), 'utf8'), 'LIVE DATA');
  assert.ok(!fs.existsSync(path.join(data, 'db')), 'the half-restored state is gone');
  assert.deepEqual(leftovers(), []);
  const good = putBackup('pg1', 'postgres', { 'db.dump': 'PGDMP good' });
  const r = await S.restoreService('pg1', { source: good, identity: GOOD });
  assert.deepEqual(r.report, ['db.dump: restored']);
  assert.equal(fs.readFileSync(path.join(data, 'db'), 'utf8'), 'PGDMP good');
});

test('a copy an earlier restore left behind is never replaced or removed by the next restore', async () => {
  reset();
  const data = service('kuma6', 'uptime-kuma', KUMA);
  // An earlier restore whose rollback failed (or an agent that stopped half-way).
  const kept = path.join(vols, 'hangar_svc_kuma6_data_prerestore');
  fs.mkdirSync(kept);
  fs.writeFileSync(path.join(labelDir, 'hangar_svc_kuma6_data_prerestore'), 'hangar.prerestore=kuma6');
  fs.writeFileSync(path.join(kept, 'live.txt'), 'LAST GOOD DATA');
  const source = putBackup('kuma6', 'uptime-kuma', { 'data.tar': tarOf({ 'kuma.db': 'FROM BACKUP' }) });
  const r = await S.restoreService('kuma6', { source, identity: GOOD });
  assert.match(r.report[0], /earlier restore that did not finish are kept: hangar_svc_kuma6_data_prerestore/);
  assert.equal(fs.readFileSync(path.join(data, 'kuma.db'), 'utf8'), 'FROM BACKUP');
  assert.equal(fs.readFileSync(path.join(kept, 'live.txt'), 'utf8'), 'LAST GOOD DATA', 'the old copy is untouched');
  assert.deepEqual(leftovers(), ['hangar_svc_kuma6_data_prerestore'], "only this restore's own copy was removed");
  assert.ok(!dockerCalls().some((c) => c === 'volume rm -f hangar_svc_kuma6_data_prerestore'));
  // The agent reports it when it starts.
  assert.deepEqual(await S.leftoverRestoreCopies(), { kuma6: ['hangar_svc_kuma6_data_prerestore'] });
  // Deleting the service removes it.
  await S.deleteService('kuma6', 'kuma6');
  assert.deepEqual(leftovers(), []);
});

test('each restore copy has a name of its own', () => {
  const at = new Date('2026-12-12T10:11:12.345Z');
  assert.equal(S.snapshotName('hangar_svc_x_data', at), 'hangar_svc_x_data_prerestore_20261212T101112345Z');
});

test('a service named prerestore-…: its live volume is copied, and a failed restore puts its data back', async () => {
  reset();
  const R = [{ type: 'redis', service: 'redis', file: 'dump.rdb' }];
  const data = service('prerestore-cache', 'redis', R);
  fs.writeFileSync(path.join(data, 'appendonly.aof'), 'LIVE AOF');
  const source = putBackup('prerestore-cache', 'redis', { 'dump.rdb': 'REDIS0011 snapshot' });
  // Redis does not come up on the restored data.
  fs.writeFileSync(path.join(home, 'fail-up'), '');
  await assert.rejects(S.restoreService('prerestore-cache', { source, identity: GOOD }), /previous data was put back/);
  assert.equal(fs.readFileSync(path.join(data, 'live.txt'), 'utf8'), 'LIVE DATA');
  assert.equal(fs.readFileSync(path.join(data, 'appendonly.aof'), 'utf8'), 'LIVE AOF');
  assert.ok(!fs.existsSync(path.join(data, 'dump.rdb')), 'the restored snapshot is gone again');
  assert.ok(
    dockerCalls().some((c) => c.startsWith('volume create --label hangar.prerestore=prerestore-cache')),
    'a copy was made',
  );
  assert.deepEqual(leftovers(), []);
});

test('no copy of every declared data volume, no restore', async () => {
  reset();
  const data = service('kuma7', 'uptime-kuma', KUMA);
  // compose.yml declares a second volume that is not there.
  const compose = path.join(home, 'services', 'kuma7', 'compose.yml');
  fs.writeFileSync(
    compose,
    'services:\n  main:\n    volumes:\n      - data:/data\n      - uploads:/uploads\nvolumes:\n  data:\n  uploads:\n',
  );
  const source = putBackup('kuma7', 'uptime-kuma', { 'data.tar': tarOf({ 'kuma.db': 'FROM BACKUP' }) });
  await assert.rejects(
    S.restoreService('kuma7', { source, identity: GOOD }),
    /nothing was changed.*hangar_svc_kuma7_uploads were not found/,
  );
  assert.equal(fs.readFileSync(path.join(data, 'live.txt'), 'utf8'), 'LIVE DATA');
  assert.ok(!dockerCalls().some((c) => c.startsWith('run --rm -i')), 'nothing was extracted');
  // No volume at all: refused too.
  fs.rmSync(compose);
  await assert.rejects(S.restoreService('kuma7', { source, identity: GOOD }), /nothing was changed.*compose\.yml/);
});

test('a copy that is not complete stops the restore before the live data is touched', async () => {
  reset();
  const data = service('kuma8', 'uptime-kuma', KUMA);
  const source = putBackup('kuma8', 'uptime-kuma', { 'data.tar': tarOf({ 'kuma.db': 'FROM BACKUP' }) });
  // `cp` that silently drops a file (a full disk on some filesystems).
  fs.writeFileSync(path.join(data, 'second.txt'), 'MORE LIVE DATA');
  const realCp = path.join(bin, 'cp');
  fs.writeFileSync(realCp, `#!/bin/sh\n/bin/cp "$@" && find "$(eval echo \\$$#)" -name second.txt -delete\n`, {
    mode: 0o755,
  });
  try {
    await assert.rejects(S.restoreService('kuma8', { source, identity: GOOD }), /nothing was changed.*incomplete/);
  } finally {
    fs.rmSync(realCp);
  }
  assert.equal(fs.readFileSync(path.join(data, 'second.txt'), 'utf8'), 'MORE LIVE DATA');
  assert.ok(!dockerCalls().some((c) => c.startsWith('run --rm -i')), 'nothing was extracted');
  assert.deepEqual(leftovers(), [], 'the incomplete copy is removed');
});

test(
  'postgres: a large archive with a long table of contents does not hang the check',
  { timeout: 60_000 },
  async () => {
    reset();
    const PG = [
      { type: 'pg_dump', service: 'postgres', user: '${POSTGRES_USER}', db: '${POSTGRES_DB}', file: 'db.dump' },
    ];
    process.env.SLUG_HINT = 'pg2';
    const data = service('pg2', 'postgres', PG);
    // Larger than a pipe's buffer, and its listing is 8 MiB.
    const body = `PGDMP BIGTOC ${'d'.repeat(4 * 1024 * 1024)} end`;
    const source = putBackup('pg2', 'postgres', { 'db.dump': body });
    const r = await S.restoreService('pg2', { source, identity: GOOD });
    assert.deepEqual(r.report, ['db.dump: restored']);
    assert.equal(fs.readFileSync(path.join(data, 'db'), 'utf8'), body);
  },
);

test('feed: a step past its deadline is stopped and is an error', { timeout: 30_000 }, async () => {
  const B = await import('../../src/backups/backup.ts');
  const file = path.join(home, 'feed-input');
  fs.writeFileSync(file, 'x');
  const t = Date.now();
  await assert.rejects(
    B.feed(file, B.spawnLogged('sh', ['-c', 'cat >/dev/null; exec sleep 20']), { timeoutMs: 300 }),
    /did not finish within 1 min/,
  );
  assert.ok(Date.now() - t < 10_000, 'it did not wait for the process');
  // The table of contents is all it needs: an early exit is not an error then.
  fs.writeFileSync(file, Buffer.alloc(4 * 1024 * 1024, 'x'));
  await B.feed(file, B.spawnLogged('sh', ['-c', 'head -c 10 >/dev/null']), { partialInput: true });
  await assert.rejects(B.feed(file, B.spawnLogged('sh', ['-c', 'head -c 10 >/dev/null'])), /EPIPE|premature/i);
});

test('a wrong backup key is an error at once, also for a backup larger than a pipe', { timeout: 30_000 }, async () => {
  service('big1', 'redis', [{ type: 'redis', service: 'redis', file: 'dump.rdb' }]);
  const source = putBackup('big1', 'redis', { 'dump.rdb': `REDIS0011${'d'.repeat(4 * 1024 * 1024)}` });
  await assert.rejects(
    S.restoreService('big1', { source, identity: 'AGE-SECRET-KEY-1WRONG' }),
    /decryption failed \(wrong private key\?\): .*no identity matched/,
  );
});

test('a pipe: the end of the reader ends the writer', { timeout: 30_000 }, async () => {
  const B = await import('../../src/backups/backup.ts');
  const endless = B.spawnLogged('cat', ['/dev/zero']);
  await assert.rejects(B.pipeTo(endless, B.spawnLogged('sh', ['-c', 'exit 3'])).done, /sh exited 3/);
  await assert.rejects(endless.done);
  await assert.rejects(B.pipeTo(B.spawnLogged('cat', ['/dev/zero']), B.spawnLogged('no-such-program', [])).done);
  // A reader that has seen enough and is content: the writer finishes too.
  const all = B.spawnLogged('head', ['-c', '4000000', '/dev/zero']);
  await B.pipeTo(all, B.spawnLogged('head', ['-c', '10'])).done;
  assert.equal(all.exit.code, 0);
});

test('disaster recovery: a service comes back with its old passwords, but on 127.0.0.1', async () => {
  reset();
  // Its .env from the registry backup: open to the internet then.
  const staged = path.join(home, 'restore', 'hangar', 'services', 'drcache');
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(
    path.join(staged, '.env'),
    'HANGAR_SLUG=drcache\nHANGAR_BIND=0.0.0.0\nHANGAR_PORT=6390\nREDIS_PASSWORD=oldsecret\n',
  );
  await S.createService('drcache', { template: 'redis', port: 55123, restoreEnv: true });
  const env = fs.readFileSync(path.join(home, 'services', 'drcache', '.env'), 'utf8');
  assert.match(env, /^HANGAR_BIND=127\.0\.0\.1$/m, 'the core opens it again once its data is back');
  assert.match(env, /^REDIS_PASSWORD=oldsecret$/m);
  assert.match(env, /^HANGAR_PORT=55123$/m);
});
