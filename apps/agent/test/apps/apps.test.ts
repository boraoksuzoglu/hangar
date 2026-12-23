import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkoutCommit, detect, parseEnvText, validateDeploy } from '../../src/apps/apps.ts';

function repo(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-app-'));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-work-'));
  return { dir, work, df: () => fs.readFileSync(path.join(work, 'Dockerfile.hangar'), 'utf8') };
}

test('a repo Dockerfile wins', async () => {
  const r = repo({ Dockerfile: 'FROM scratch', 'package.json': '{"scripts":{"start":"x"}}' });
  const p = await detect(r.dir, 'auto', r.work, '');
  assert.equal(p.kind, 'dockerfile');
  assert.equal(p.containerPort, null);
});

test('Next.js: node template with build and next start', async () => {
  const r = repo({
    'package.json': JSON.stringify({ scripts: { build: 'next build' }, dependencies: { next: '15' } }),
    'pnpm-lock.yaml': '',
  });
  const p = await detect(r.dir, 'auto', r.work, '');
  assert.equal(p.kind, 'node');
  assert.equal(p.containerPort, 3000);
  const df = r.df();
  assert.match(df, /pnpm install --frozen-lockfile/);
  assert.match(df, /pnpm run build/);
  assert.match(df, /npx next start/);
  assert.match(df, /--mount=type=secret,id=buildenv/);
  assert.ok(fs.existsSync(path.join(r.dir, '.dockerignore')));
});

test('Express: npm start, node version from engines', async () => {
  const r = repo({
    'package.json': JSON.stringify({ scripts: { start: 'node index.js' }, engines: { node: '>=20' } }),
    'package-lock.json': '{}',
  });
  const p = await detect(r.dir, 'auto', r.work, '');
  assert.equal(p.kind, 'node');
  const df = r.df();
  assert.match(df, /FROM node:20-alpine/);
  assert.match(df, /npm ci/);
  assert.doesNotMatch(df, /run build/);
  assert.match(df, /npm run start/);
});

test('Vite (build, no start): static site served by Caddy', async () => {
  const r = repo({
    'package.json': JSON.stringify({ scripts: { build: 'vite build' }, devDependencies: { vite: '7' } }),
  });
  const p = await detect(r.dir, 'auto', r.work, '');
  assert.equal(p.kind, 'static');
  assert.equal(p.containerPort, 80);
  const df = r.df();
  assert.match(df, /FROM caddy:2\.11\.9-alpine/);
  assert.match(df, /dist'\\''\/index\.html/);
  assert.match(df, /try_files/);
});

test('CRA (start is a dev server): static build', async () => {
  const r = repo({
    'package.json': JSON.stringify({
      scripts: { start: 'react-scripts start', build: 'react-scripts build' },
      dependencies: { 'react-scripts': '5' },
    }),
    'yarn.lock': '',
  });
  const p = await detect(r.dir, 'auto', r.work, '');
  assert.equal(p.kind, 'static');
  assert.match(r.df(), /yarn install --frozen-lockfile && yarn run build/);
});

test('plain HTML', async () => {
  const r = repo({ 'index.html': '<h1>hi</h1>' });
  const p = await detect(r.dir, 'auto', r.work, '');
  assert.equal(p.kind, 'static');
  assert.match(r.df(), /COPY \. \/srv/);
});

test('unknown repo: helpful error', async () => {
  const r = repo({ 'README.md': 'x' });
  await assert.rejects(detect(r.dir, 'auto', r.work, ''), /add a Dockerfile/);
});

test('env file parsing', () => {
  assert.deepEqual(parseEnvText('A=1\nB=x=y\n# c\nbad line\n1X=2\n'), { A: '1', B: 'x=y' });
});

test('deploy input: a commit to pin must be a full SHA of a Git source', () => {
  const base = { deployId: 1, repoUrl: 'https://github.com/a/b', branch: 'main', hostPort: 20000 };
  validateDeploy({ ...base, commit: 'a'.repeat(40), notes: ['GitHub kontrolleri geçti: test'] });
  for (const commit of ['abc123', 'A'.repeat(40), `${'a'.repeat(40)} --x`, 42 as unknown as string])
    assert.throws(() => validateDeploy({ ...base, commit }), /invalid commit/, String(commit));
  assert.throws(() => validateDeploy({ ...base, source: 'upload', commit: 'a'.repeat(40) }), /invalid commit/);
  assert.throws(() => validateDeploy({ ...base, notes: ['x'.repeat(501)] }), /invalid notes/);
});

test('checkoutCommit: a shallow clone moves to an older commit of the branch', async () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args],
      { cwd, encoding: 'utf8' },
    ).trim();
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-origin-'));
  git(origin, 'init', '-q');
  fs.writeFileSync(path.join(origin, 'a.txt'), 'one');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'one');
  const first = git(origin, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(origin, 'a.txt'), 'two');
  git(origin, 'commit', '-q', '-am', 'two');
  const second = git(origin, 'rev-parse', 'HEAD');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-clone-'));
  const src = path.join(work, 'src');
  git(work, 'clone', '-q', '--depth', '1', '--single-branch', '--branch', 'main', `file://${origin}`, src);
  await checkoutCommit(src, second); // already there
  assert.equal(fs.readFileSync(path.join(src, 'a.txt'), 'utf8'), 'two');
  await checkoutCommit(src, first);
  assert.equal(git(src, 'rev-parse', 'HEAD'), first);
  assert.equal(fs.readFileSync(path.join(src, 'a.txt'), 'utf8'), 'one');
  await assert.rejects(checkoutCommit(src, 'f'.repeat(40)), /could not be fetched/);
});

test("a container still on the new version's port is recognised (docker ps Ports)", async () => {
  const { holdsPort } = await import('../../src/apps/apps.ts');
  assert.equal(holdsPort('127.0.0.1:55002->3000/tcp', 55002), true);
  assert.equal(holdsPort('127.0.0.1:55001->3000/tcp, [::1]:55001->3000/tcp', 55001), true);
  assert.equal(holdsPort('127.0.0.1:155002->3000/tcp', 55002), false);
  assert.equal(holdsPort('127.0.0.1:55002->3000/tcp', 5500), false);
  assert.equal(holdsPort('', 55002), false);
});
