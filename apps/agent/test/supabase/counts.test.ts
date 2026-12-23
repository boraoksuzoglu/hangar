// A project backup's row counts name every schema and table: they travel
// encrypted (counts.json.age), not in the plain manifest.json. Verification
// reads them from there, and from the manifest of older backups. rclone and
// age are stand-ins: rclone cat prints object.txt, age -d passes it through.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-counts-'));
const bin = path.join(home, 'bin');
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
fs.writeFileSync(
  path.join(bin, 'rclone'),
  `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(path.join(home, 'args.txt'))}
cat ${JSON.stringify(path.join(home, 'object.txt'))}
`,
  { mode: 0o755 },
);
fs.writeFileSync(path.join(bin, 'age'), '#!/bin/sh\ncat\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const { parseCounts } = await import('../../src/supabase/counts.ts');
const { backupCounts } = await import('../../src/backups/backup.ts');

const s3 = { endpoint: 'https://s3.example.com', region: 'auto', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's' };
const SOURCE = 'shop/2026-12-11/003015Z';
const args = () => fs.readFileSync(path.join(home, 'args.txt'), 'utf8');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('parseCounts: table -> count, anything else is null', () => {
  assert.deepEqual(parseCounts('{"public.orders":12,"auth.users":3}'), { 'public.orders': 12, 'auth.users': 3 });
  assert.deepEqual(parseCounts({ 'public.t': 0 }), { 'public.t': 0 });
  assert.deepEqual(parseCounts('{}'), {});
  for (const bad of ['', 'nope', '[1]', '{"t":"1"}', '{"t":-1}', 'null', 42, null, [{ t: 1 }]])
    assert.equal(parseCounts(bad), null, JSON.stringify(bad));
});

test('backupCounts: decrypted from counts.json.age of a new backup', async () => {
  fs.writeFileSync(path.join(home, 'object.txt'), '{"public.orders":12}');
  fs.rmSync(path.join(home, 'args.txt'), { force: true });
  const man = { objects: { 'db.dump.age': 10, 'counts.json.age': 5 } };
  assert.deepEqual(await backupCounts(s3, '/dev/null', SOURCE, man), { 'public.orders': 12 });
  assert.equal(args().trim(), `cat hb:b/${SOURCE}/counts.json.age`);
});

test('backupCounts: an older backup keeps them in its manifest; none at all is null', async () => {
  fs.rmSync(path.join(home, 'args.txt'), { force: true });
  const old = { objects: { 'db.dump.age': 10 }, counts: { 'public.orders': 7 } };
  assert.deepEqual(await backupCounts(s3, '/dev/null', SOURCE, old), { 'public.orders': 7 });
  assert.equal(await backupCounts(s3, '/dev/null', SOURCE, { objects: { 'db.dump.age': 10 } }), null);
  // Neither needed the bucket.
  assert.equal(fs.existsSync(path.join(home, 'args.txt')), false);
});

test('backupCounts: counts the backup declares but that cannot be read are an error, not "none"', async () => {
  fs.writeFileSync(path.join(home, 'object.txt'), 'not json');
  await assert.rejects(backupCounts(s3, '/dev/null', SOURCE, { objects: { 'counts.json.age': 8 } }), /not valid/);
  // Declared, but the object is missing or does not decrypt.
  fs.rmSync(path.join(home, 'object.txt'));
  await assert.rejects(
    backupCounts(s3, '/dev/null', SOURCE, { objects: { 'counts.json.age': 8 } }),
    /could not be read/,
  );
  // An older manifest with garbled counts.
  await assert.rejects(backupCounts(s3, '/dev/null', SOURCE, { objects: {}, counts: 'garbled' }), /cannot be read/);
});
