// Upload apps' code on a joined server: backed up to the bucket next to the
// registry backup and put back on a rebuilt server. age and rclone are
// stand-ins here (a marked pass-through and a bucket in a local folder), so
// the real tar pipes, keys, locks and checks run.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-appsrc-'));
const bin = path.join(home, 'bin');
const bucket = path.join(home, 'bucket');
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
fs.mkdirSync(path.join(bucket, 'b'), { recursive: true });
// "Encryption": a header line; decrypting needs it and a key file.
fs.writeFileSync(
  path.join(bin, 'age'),
  `#!/bin/sh
if [ "$1" = "-r" ]; then printf 'FAKEAGE\\n'; exec cat; fi
if [ "$1" = "-d" ]; then
  grep -q AGE-SECRET-KEY-1GOOD "$3" || { echo 'no identity matched' >&2; exit 1; }
  IFS= read -r h; [ "$h" = FAKEAGE ] || { echo 'not age' >&2; exit 1; }
  exec cat
fi
exit 2
`,
  { mode: 0o755 },
);
// rclone with "hb:b/<key>" mapped to bucket/b/<key>.
fs.writeFileSync(
  path.join(bin, 'rclone'),
  `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const root = ${JSON.stringify(bucket)};
const args = process.argv.slice(2);
const p = (a) => path.join(root, a.replace(/^hb:/, ''));
const cmd = args[0], target = p(args[args.length - 1]);
if (cmd === 'rcat') { fs.mkdirSync(path.dirname(target), { recursive: true }); process.stdin.pipe(fs.createWriteStream(target)); }
else if (cmd === 'cat') { if (!fs.existsSync(target)) { console.error('object not found'); process.exit(3); } fs.createReadStream(target).pipe(process.stdout); }
else if (cmd === 'lsjson') {
  if (!fs.existsSync(target)) { console.error('directory not found'); process.exit(3); }
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out.push({ Path: path.relative(target, f), Size: fs.statSync(f).size }); } };
  walk(target);
  console.log(JSON.stringify(out));
} else process.exit(2);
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

const A = await import('../../src/apps/source-backup.ts');
const PREFIX = '_hangar/2026-12-11/003000Z';
const src = (slug: string, rel = '') => path.join(home, 'apps', slug, 'source', rel);
const write = (slug: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(src(slug, rel)), { recursive: true });
  fs.writeFileSync(src(slug, rel), text);
};

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('backup: each app with code is encrypted under the registry backup; empty and oversized ones are not', async () => {
  write('farapp', 'package.json', '{"name":"far"}');
  write('farapp', 'app/page.tsx', 'export default () => null');
  fs.mkdirSync(src('empty'), { recursive: true });
  // Oversized: a sparse file, no real disk use.
  fs.mkdirSync(src('huge'), { recursive: true });
  fs.writeFileSync(src('huge', 'blob.bin'), '');
  fs.truncateSync(src('huge', 'blob.bin'), A.MAX_SOURCE_BACKUP + 1);
  const r = await A.backupAppSources({ apps: ['farapp', 'empty', 'huge', 'nocode'], prefix: PREFIX, server: 'node-2' });
  assert.deepEqual(Object.keys(r.uploaded), ['farapp']);
  assert.ok(r.uploaded.farapp > 20);
  assert.deepEqual(r.missing.sort(), ['empty', 'nocode']);
  assert.deepEqual(r.skipped, { huge: A.MAX_SOURCE_BACKUP + 1 });
  assert.deepEqual(r.failed, {});
  const obj = path.join(bucket, 'b', PREFIX, 'servers/node-2/apps/farapp/source.tar.age');
  assert.equal(fs.readFileSync(obj).subarray(0, 8).toString(), 'FAKEAGE\n', 'stored encrypted');
  assert.equal(fs.existsSync(path.join(bucket, 'b', PREFIX, 'servers/node-2/apps/huge')), false);

  await assert.rejects(
    A.backupAppSources({ apps: ['farapp'], prefix: 'farapp/2026-12-11/003000Z', server: 'node-2' }),
    /prefix/,
  );
  await assert.rejects(A.backupAppSources({ apps: ['farapp'], prefix: PREFIX, server: '../x' }), /server name/);
  await assert.rejects(A.backupAppSources({ apps: ['../etc'], prefix: PREFIX, server: 'node-2' }), /list of slugs/);
});

test('rebuild: the code of finished registry backups is found and the newest copy that opens is put back; code that is there is kept', async () => {
  const obj = (at: string, text: string, done: boolean) => {
    const d = path.join(bucket, 'b', `_hangar/${at}`);
    fs.mkdirSync(path.join(d, 'servers/node-2/apps/farapp'), { recursive: true });
    fs.writeFileSync(path.join(d, 'servers/node-2/apps/farapp/source.tar.age'), text);
    if (done) fs.writeFileSync(path.join(d, 'hangar.tar.age'), 'x');
  };
  // The backup above finished; a later finished one has a copy that does not
  // open (a cut-off upload, say); the latest never finished.
  fs.writeFileSync(path.join(bucket, 'b', PREFIX, 'hangar.tar.age'), 'x');
  obj('2026-12-12/003000Z', 'FAKEAGE\nnot a tarball', true);
  obj('2026-12-13/003000Z', 'broken', false);
  const sources = await A.serverSourcesFromBackup('node-2');
  const newer = '_hangar/2026-12-12/003000Z/servers/node-2/apps/farapp/source.tar.age';
  const good = `${PREFIX}/servers/node-2/apps/farapp/source.tar.age`;
  assert.deepEqual(sources, { farapp: [newer, good] });
  assert.deepEqual(await A.serverSourcesFromBackup('eu-2'), {});

  // The new, empty machine: no code yet.
  fs.rmSync(path.join(home, 'apps'), { recursive: true, force: true });
  await assert.rejects(
    A.restoreAppSources({ identity: 'AGE-SECRET-KEY-1GOOD', sources: { other: sources.farapp } }),
    /invalid entry for other/,
  );
  await assert.rejects(
    A.restoreAppSources({
      identity: 'AGE-SECRET-KEY-1GOOD',
      sources: { farapp: ['farapp/2026-12-11/003000Z/db.dump.age'] },
    }),
    /invalid entry/,
  );
  await assert.rejects(
    A.restoreAppSources({ identity: 'AGE-SECRET-KEY-1GOOD', sources: { farapp: [] } }),
    /invalid entry/,
  );
  // A wrong key: reported per app, nothing half-written.
  const bad = await A.restoreAppSources({ identity: 'AGE-SECRET-KEY-1WRONG', sources });
  assert.deepEqual(bad.written, {});
  assert.match(bad.failed.farapp, /2026-12-12\/003000Z: decryption failed.*2026-12-11\/003000Z: decryption failed/);
  assert.equal(fs.existsSync(src('farapp')), false);
  assert.equal(fs.existsSync(`${src('farapp')}.restore`), false);

  // The newer copy does not unpack: the older one is used.
  const r = await A.restoreAppSources({ identity: 'AGE-SECRET-KEY-1GOOD', sources });
  assert.deepEqual(r, { written: { farapp: good }, present: [], failed: {} });
  assert.equal(fs.readFileSync(src('farapp', 'package.json'), 'utf8'), '{"name":"far"}');
  assert.equal(fs.readFileSync(src('farapp', 'app/page.tsx'), 'utf8'), 'export default () => null');
  assert.equal(fs.existsSync(`${src('farapp')}.restore`), false);

  // Never over code that is there (a single key is taken too).
  write('farapp', 'package.json', '{"name":"newer"}');
  const again = await A.restoreAppSources({ identity: 'AGE-SECRET-KEY-1GOOD', sources: { farapp: good } });
  assert.deepEqual(again, { written: {}, present: ['farapp'], failed: {} });
  assert.equal(fs.readFileSync(src('farapp', 'package.json'), 'utf8'), '{"name":"newer"}');
});
