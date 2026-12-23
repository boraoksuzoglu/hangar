import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-src-'));
process.env.HANGAR_HOME = home;
const S = await import('../../src/apps/source.ts');

test('files: dependency/build folders, .env and .gitignore entries are never kept', async () => {
  const r = await S.writeSource('web', {
    files: [
      { path: 'package.json', content: '{"scripts":{"build":"next build"}}' },
      { path: 'app/page.tsx', content: 'export default () => null' },
      { path: 'node_modules/react/index.js', content: 'x' },
      { path: '.next/cache/x', content: 'x' },
      { path: '.env', content: 'SECRET=1' },
      { path: '.env.local', content: 'SECRET=1' },
      { path: '.env.example', content: 'SECRET=' },
      { path: '.gitignore', content: 'secret.txt\n/out\n' },
      { path: 'secret.txt', content: 'x' },
      { path: 'out/index.html', content: 'x' },
      {
        path: 'public/logo.png',
        content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]).toString('base64'),
        encoding: 'base64',
      },
    ],
  });
  assert.deepEqual(r.skipped.sort(), [
    '.env',
    '.env.local',
    '.next/cache/x',
    'node_modules/react/index.js',
    'out/index.html',
    'secret.txt',
  ]);
  const ls = await S.listSource('web');
  assert.deepEqual(
    ls.files.map((f) => f.path),
    ['.env.example', '.gitignore', 'app/page.tsx', 'package.json', 'public/logo.png'],
  );
  const read = await S.readSource('web', ['app/page.tsx', 'public/logo.png', 'nope']);
  assert.equal(read.files[0].encoding, 'utf8');
  assert.equal(read.files[1].encoding, 'base64');
  assert.equal(Buffer.from(read.files[1].content!, 'base64')[0], 0x89);
  assert.equal(read.files[2].error, 'not found');
});

test('files: later writes change only what they name; delete and replace_all', async () => {
  await S.writeSource('web', { files: [{ path: 'app/about/page.tsx', content: 'x' }], delete: ['app/page.tsx'] });
  let paths = (await S.listSource('web')).files.map((f) => f.path);
  assert.ok(paths.includes('app/about/page.tsx') && !paths.includes('app/page.tsx') && paths.includes('package.json'));
  await S.writeSource('web', { files: [{ path: 'index.html', content: '<h1>hi</h1>' }], replaceAll: true });
  paths = (await S.listSource('web')).files.map((f) => f.path);
  assert.deepEqual(paths, ['index.html']);
});

test('paths outside the source are refused', async () => {
  for (const p of ['../x', '/etc/passwd', 'a/../../x', 'a//b/..', ''])
    await assert.rejects(S.writeSource('web', { files: [{ path: p, content: 'x' }] }), /invalid path/, p);
});

test('archive: one top folder is unwrapped, node_modules dropped, links removed', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-arc-'));
  const app = path.join(work, 'my-app');
  fs.mkdirSync(path.join(app, 'node_modules/x'), { recursive: true });
  fs.mkdirSync(path.join(app, 'src'), { recursive: true });
  fs.writeFileSync(path.join(app, 'package.json'), '{}');
  fs.writeFileSync(path.join(app, 'src/index.js'), 'console.log(1)');
  fs.writeFileSync(path.join(app, 'node_modules/x/i.js'), 'x');
  fs.symlinkSync('/etc/passwd', path.join(app, 'evil'));
  fs.mkdirSync(path.join(home, 'data/uploads'), { recursive: true });
  execFileSync('tar', ['-czf', path.join(home, 'data/uploads/abc.tgz'), '-C', work, 'my-app']);
  const r = await S.putArchive('web', { file: 'uploads/abc.tgz' });
  assert.equal(r.count, 2);
  assert.deepEqual(
    (await S.listSource('web')).files.map((f) => f.path),
    ['package.json', 'src/index.js'],
  );
  assert.ok(!fs.existsSync(path.join(home, 'data/uploads/abc.tgz')), 'upload removed');
  const out = await S.getArchive('web');
  assert.match(out.file, /^uploads\/web-[a-f0-9]+\.tgz$/);
  assert.match(execFileSync('tar', ['-tzf', path.join(home, 'data', out.file)]).toString(), /src\/index\.js/);
  await assert.rejects(S.putArchive('web', { file: '../etc/passwd' }), /invalid upload/);
});
