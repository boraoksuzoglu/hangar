import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-secret-'));
process.env.HANGAR_HOME = home;
const S = await import('../../src/apps/secret-files.ts');
const b64 = (s: string) => Buffer.from(s).toString('base64');
const mode = (p: string) => fs.statSync(p).mode & 0o777;

test('secret files: paths that are refused', () => {
  for (const p of [
    '',
    'rel/path',
    '/',
    '/a/../b',
    '/a/./b',
    '/a b',
    '/a,b',
    '/a:b',
    '/a\nb',
    '/a\0b',
    "/a'b",
    '/proc/x',
    '/proc',
    '/sys/fs/x',
    '/dev/null',
    '/etc/hosts',
    '/etc/resolv.conf',
    '/etc/hostname',
    '/etc',
    '/usr',
    '/tmp',
    '/a//b',
    '/' + 'x'.repeat(255),
  ])
    assert.ok(S.secretPathProblem(p), JSON.stringify(p));
  for (const p of [
    '/run/secrets/apple.p8',
    '/app/keys/service-account.json',
    '/etc/myapp/key.pem',
    '/home/node/.config/gcloud/creds.json',
    '/tmp/x.json',
  ])
    assert.equal(S.secretPathProblem(p), '', p);
  assert.deepEqual(S.nestedPaths(['/a/b', '/a/b/c']), ['/a/b', '/a/b/c']);
  assert.equal(S.nestedPaths(['/a/b', '/a/bc']), null);
});

test('secret files: written 0444 in a 0700 folder, mounted read-only, pruned after a deploy', async () => {
  const r = await S.writeSecretFiles('shop', {
    files: [
      { path: '/run/secrets/apple.p8', content: b64('KEY-1') },
      { path: '/app/sa.json', content: b64('{"a":1}') },
    ],
  });
  assert.equal(r.count, 2);
  const dir = path.join(home, 'apps/shop/files');
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.join(home, 'apps/shop')), 0o700);
  assert.equal(mode(path.join(dir, 'manifest.json')), 0o600);
  const mounts = await S.secretMounts('shop');
  assert.equal(mounts.length, 4);
  assert.equal(mounts[0], '--mount');
  const m = /^type=bind,source=(.+),target=\/run\/secrets\/apple\.p8,readonly$/.exec(mounts[1]);
  assert.ok(m, mounts[1]);
  assert.equal(fs.readFileSync(m[1], 'utf8'), 'KEY-1');
  assert.equal(mode(m[1]), 0o444);
  assert.deepEqual(
    (await S.listSecretFiles('shop')).files.map((f) => [f.path, f.size]),
    [
      ['/run/secrets/apple.p8', 5],
      ['/app/sa.json', 7],
    ],
  );
  assert.doesNotMatch(JSON.stringify(await S.listSecretFiles('shop')), /KEY-1/, 'never the content');

  // New content: a new inode (running containers keep theirs), a new hash.
  const before = fs.statSync(m[1]).ino;
  const h1 = await S.secretFilesHash('shop');
  await S.writeSecretFiles('shop', { files: [{ path: '/run/secrets/apple.p8', content: b64('KEY-2') }] });
  assert.notEqual(fs.statSync(m[1]).ino, before);
  assert.notEqual(await S.secretFilesHash('shop'), h1);
  assert.equal((await S.secretMounts('shop')).length, 2);
  // The removed file stays until the deploy is live (an older container can still restart).
  assert.equal(fs.readdirSync(dir).length, 3);
  await S.pruneSecretFiles('shop');
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(m[1]), 'manifest.json'].sort());
  // Same content again: the file is left alone.
  const ino = fs.statSync(m[1]).ino;
  await S.writeSecretFiles('shop', { files: [{ path: '/run/secrets/apple.p8', content: b64('KEY-2') }] });
  assert.equal(fs.statSync(m[1]).ino, ino);
  // Empty list: no mounts.
  await S.writeSecretFiles('shop', { files: [] });
  assert.deepEqual(await S.secretMounts('shop'), []);
  assert.equal(await S.secretFilesHash('shop'), '');
  // A file gone from disk fails loudly instead of starting without it.
  await S.writeSecretFiles('shop', { files: [{ path: '/k', content: b64('x') }] });
  for (const f of fs.readdirSync(dir)) if (f !== 'manifest.json') fs.rmSync(path.join(dir, f));
  await assert.rejects(S.secretMounts('shop'), /missing/);
});

test('secret files: bad input is refused', async () => {
  const w = (files: unknown) => S.writeSecretFiles('shop', { files });
  await assert.rejects(w([{ path: '/etc/hosts', content: b64('x') }]), /system path/);
  await assert.rejects(w([{ path: '/a', content: 'not base64!' }]), /base64/);
  await assert.rejects(w([{ path: '/a', content: '' }]), /1 byte/);
  await assert.rejects(w([{ path: '/a', content: Buffer.alloc(256 * 1024 + 1).toString('base64') }]), /256 KB/);
  await assert.rejects(
    w([
      { path: '/a', content: b64('x') },
      { path: '/a', content: b64('y') },
    ]),
    /duplicate/,
  );
  await assert.rejects(
    w([
      { path: '/a', content: b64('x') },
      { path: '/a/b', content: b64('y') },
    ]),
    /inside/,
  );
  await assert.rejects(w(Array.from({ length: 21 }, (_, i) => ({ path: `/f${i}`, content: b64('x') }))), /at most 20/);
  await assert.rejects(S.writeSecretFiles('../x', { files: [] }), /invalid app slug/);
});
