// A project's Storage files move to a bucket and back. docker, getfattr and
// setfattr are stand-ins (docker answers the list of files from rows.json);
// the bucket is a small S3 server here.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-storage-'));
const at = (f: string) => path.join(home, f);
process.env.HANGAR_HOME = home;
process.env.HANGAR_TEMPLATES = path.join(import.meta.dirname, '../../../../templates');
fs.mkdirSync(at('bin'));
fs.writeFileSync(
  at('bin/docker'),
  `#!/usr/bin/env node
const fs = require('fs'), a = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(at('calls.txt'))}, a + '\\n');
if (a.includes(' ps ')) for (const Service of ['db', 'storage']) console.log(JSON.stringify({ Service, State: 'running' }));
else if (a.includes('to_regclass')) console.log('t');
else if (a.includes('json_build_array')) for (const r of JSON.parse(fs.readFileSync(${JSON.stringify(at('rows.json'))}))) console.log(JSON.stringify(r));
`,
  { mode: 0o755 },
);
// The first look finds nothing compressed, the next one what `packed.txt` says.
fs.writeFileSync(
  at('bin/getfattr'),
  `#!/bin/sh\n[ -e '${at('looked')}' ] && cat '${at('packed.txt')}'\ntouch '${at('looked')}'\n`,
  { mode: 0o755 },
);
fs.writeFileSync(at('bin/setfattr'), `#!/bin/sh\ncat >> '${at('attributes.txt')}'\n`, { mode: 0o755 });
process.env.PATH = `${at('bin')}:${process.env.PATH}`;

const objects = new Map<string, { body: Buffer; type?: string; cache?: string; encoding?: string }>();
let fault: (method: string, key: string) => number | null = () => null;
const s3 = http.createServer((req, res) => {
  const key = decodeURIComponent(req.url!).replace('/files/', '');
  const parts: Buffer[] = [];
  req.on('data', (d) => parts.push(d));
  req.on('end', () => {
    const bad = fault(req.method!, key);
    if (bad) return res.writeHead(bad).end();
    if (req.method === 'PUT') {
      const h = req.headers;
      objects.set(key, {
        body: Buffer.concat(parts),
        type: h['content-type'],
        cache: h['cache-control'],
        encoding: h['content-encoding'],
      });
      return res.end();
    }
    if (req.method === 'DELETE') return void (objects.delete(key), res.writeHead(204).end());
    const o = objects.get(key);
    if (!o) return res.writeHead(404).end();
    res.setHeader('content-length', o.body.length);
    if (o.type) res.setHeader('content-type', o.type);
    if (o.cache) res.setHeader('cache-control', o.cache);
    res.end(o.body);
  });
});
await new Promise<void>((ok) => s3.listen(0, '127.0.0.1', ok));
after(() => {
  s3.close();
  s3.closeAllConnections();
  fs.rmSync(home, { recursive: true, force: true });
});

const m = await import('../../src/supabase/storage-bucket.ts');
const { ON_DISK } = await import('../../src/supabase/storage-files.ts');
const { parseEnv } = await import('../../src/supabase/project-env.ts');

const dir = at('projects/shop');
const root = path.join(dir, 'volumes/storage/stub/stub');
const input = {
  endpoint: `http://127.0.0.1:${(s3.address() as AddressInfo).port}`,
  region: 'auto',
  bucket: 'files',
  accessKeyId: 'test-key-id',
  secretAccessKey: 'test-secret-key',
};
const env = () => parseEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8'));
const calls = () => fs.readFileSync(at('calls.txt'), 'utf8').split('\n');
const rows = [
  ['pics', 'a b.png', 'v1', 'image/png', 'max-age=60', 3],
  ['pics', 'deep/c.txt', 'v2', 'text/plain', null, 5],
  ['pics', 'lost.txt', 'v3', 'text/plain', null, 5],
];
beforeEach(() => {
  objects.clear();
  fault = () => null;
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [f, text] of [
    ['pics/a b.png/v1', 'png'],
    ['pics/deep/c.txt/v2', 'hello'],
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  fs.writeFileSync(path.join(dir, '.env'), 'HANGAR_SLUG=shop\nGLOBAL_S3_BUCKET=stub\nSTORAGE_TENANT_ID=stub\n');
  fs.writeFileSync(at('rows.json'), JSON.stringify(rows));
  fs.writeFileSync(at('calls.txt'), '');
  fs.writeFileSync(at('attributes.txt'), '');
  fs.writeFileSync(at('packed.txt'), '');
  fs.rmSync(at('looked'), { force: true });
});

test('to a bucket: every file with its type, in a folder of the project, and back', async () => {
  const r = await m.moveStorage('shop', input);
  assert.deepEqual([r.backend, r.copied, r.missing], ['bucket', 2, 1]);
  const folder = env().get('HANGAR_STORAGE_FOLDER')!;
  assert.match(folder, /^shop-[0-9a-f]{12}$/);
  assert.deepEqual([...objects.keys()].sort(), [`${folder}/pics/a b.png/v1`, `${folder}/pics/deep/c.txt/v2`]);
  const png = objects.get(`${folder}/pics/a b.png/v1`)!;
  assert.deepEqual([String(png.body), png.type, png.cache], ['png', 'image/png', 'max-age=60']);
  assert.ok(!JSON.stringify(await m.storageView('shop')).includes(input.secretAccessKey));
  await assert.rejects(m.moveStorage('shop', input), { code: 'STORAGE_ALREADY_THERE' });

  await m.dropDiskFiles('shop');
  assert.ok(!fs.existsSync(root));
  // A copy opens on disk like one from there.
  fs.mkdirSync(at('copy/volumes'), { recursive: true });
  const { stdout, done, missing } = await m.storageArchive(dir);
  const parts: Buffer[] = [];
  for await (const c of stdout) parts.push(c);
  await done;
  assert.equal(missing.n, 1);
  execFileSync('tar', ['-C', at('copy/volumes'), '-xf', '-'], { input: Buffer.concat(parts), stdio: 'pipe' });
  assert.equal(fs.readFileSync(at('copy/volumes/storage/stub/stub/pics/deep/c.txt/v2'), 'utf8'), 'hello');
  assert.ok(Buffer.concat(parts).includes('SCHILY.xattr.user.supabase.content-type=image/png\n'));

  const back = await m.moveStorage('shop', null);
  assert.deepEqual([back.backend, back.copied], ['disk', 2]);
  assert.equal(fs.readFileSync(path.join(root, 'pics/a b.png/v1'), 'utf8'), 'png');
  assert.ok(fs.readFileSync(at('attributes.txt'), 'utf8').includes('user.supabase.content-type=0s'));
  assert.equal(env().get('HANGAR_STORAGE_SECRET_ACCESS_KEY'), '');
  assert.equal(objects.size, 2, 'nothing is deleted in the bucket');
});

test('a passing fault is tried again; one that stays changes nothing for the project', async () => {
  let n = 0;
  fault = (method, key) => (method === 'PUT' && key.endsWith('v1') && ++n < 3 ? 503 : null);
  assert.equal((await m.moveStorage('shop', input)).copied, 2);

  await m.moveStorage('shop', null);
  const before = fs.readFileSync(path.join(dir, '.env'), 'utf8');
  // Fine at first; what came meanwhile can no longer be written.
  fault = (method, key) => {
    if (method === 'PUT' && key.endsWith('v2'))
      fs.writeFileSync(at('rows.json'), JSON.stringify([...rows, ['pics', 'new.txt', 'v9', null, null, 3]]));
    return key.endsWith('v9') ? 403 : null;
  };
  fs.mkdirSync(path.join(root, 'pics/new.txt'), { recursive: true });
  fs.writeFileSync(path.join(root, 'pics/new.txt/v9'), 'new');
  fs.writeFileSync(at('calls.txt'), '');
  await assert.rejects(m.moveStorage('shop', input), /HTTP 403/);
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), before);
  const stopped = calls().findIndex((c) => c === 'compose stop storage');
  assert.ok(stopped > 0 && calls().lastIndexOf('compose up -d storage') > stopped, 'Storage runs again');
});

test('a bucket that fails while a backup reads it: an error, and the reader ends', async () => {
  await m.moveStorage('shop', input);
  fault = (_m, key) => (key.endsWith('v2') ? 403 : null);
  const { stdout, done } = await m.storageArchive(dir);
  await Promise.all([assert.rejects(done, /HTTP 403/), stdout.toArray()]);
  await assert.rejects(m.copyStorageFiles(dir, at('copy')));
});

test('uploaded compressed while the rest was copied: it says so in the bucket too', async () => {
  const file = path.join(root, 'pics/deep/c.txt/v2');
  fs.writeFileSync(at('packed.txt'), `# file: ${file}\nuser.supabase.content-encoding="gzip"\n`);
  await m.moveStorage('shop', input);
  const of = (end: string) => [...objects].find(([k]) => k.endsWith(end))![1].encoding;
  assert.deepEqual([of('v1'), of('v2')], [undefined, 'gzip']);
});

test('names as getfattr writes them', () => {
  assert.equal(m.unescape('/x/caf\\303\\251.js'), '/x/café.js');
  assert.equal(m.unescape('/x/café 😀 \\134.js'), '/x/café 😀 \\.js');
});

test('the list of files breaks off: nothing goes on behind it', async () => {
  let running = 0;
  const list = (async function* () {
    yield 1;
    yield 2;
    throw new Error('the database went away');
  })();
  const work = async () => {
    running++;
    await new Promise((ok) => setTimeout(ok, 30));
    running--;
  };
  await assert.rejects(m.several(list, work), /went away/);
  assert.equal(running, 0);
});

test('refused before anything is copied: a bad key, and the bucket of the backups', async () => {
  fault = () => 403;
  await assert.rejects(m.moveStorage('shop', input), { code: 'STORAGE_BUCKET_REFUSED' });
  assert.ok(!calls().some((c) => c.includes('json_build_array')));
  fs.mkdirSync(at('config'), { recursive: true });
  fs.writeFileSync(
    at('config/backup.env'),
    `BACKUP_S3_ENDPOINT=${input.endpoint}\nBACKUP_S3_BUCKET=files\nBACKUP_S3_ACCESS_KEY_ID=x\nBACKUP_S3_SECRET_ACCESS_KEY=y\n`,
  );
  await assert.rejects(m.moveStorage('shop', input), { code: 'STORAGE_BACKUP_BUCKET' });
  fs.rmSync(at('config'), { recursive: true });
});

test('a restored or copied project never keeps the bucket of the original', () => {
  const yml = fs.readFileSync(path.join(process.env.HANGAR_TEMPLATES!, 'supabase/hangar.override.yml'), 'utf8');
  const used = new Set([...yml.matchAll(/\$\{(HANGAR_STORAGE_\w+)/g)].map((x) => x[1]));
  assert.deepEqual([...used].sort(), Object.keys(ON_DISK).sort());
});
