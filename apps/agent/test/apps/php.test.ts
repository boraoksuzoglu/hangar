import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detect } from '../../src/apps/apps.ts';
import {
  defaultRelease,
  frameworkEnv,
  phpAllows,
  phpCaddyfile,
  phpExtensions,
  phpVersion,
} from '../../src/apps/php.ts';

function repo(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-php-'));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-work-'));
  return { dir, work, df: () => fs.readFileSync(path.join(work, 'Dockerfile.hangar'), 'utf8') };
}
const composer = (require: Record<string, string>, more = {}) => JSON.stringify({ require, ...more });

test('composer constraints: which PHP versions they allow', () => {
  const allowed = (c: string) => ['8.1', '8.2', '8.3', '8.4', '8.5'].filter((v) => phpAllows(c, v)).join(' ');
  assert.equal(allowed('^8.3'), '8.3 8.4 8.5');
  assert.equal(allowed('>=8.1'), '8.1 8.2 8.3 8.4 8.5');
  assert.equal(allowed('>= 8.2 < 8.4'), '8.2 8.3');
  assert.equal(allowed('>=8.2,<8.5'), '8.2 8.3 8.4');
  assert.equal(allowed('~8.2.0 || ~8.3.0'), '8.2 8.3');
  assert.equal(allowed('~8.2.0|~8.4.0'), '8.2 8.4');
  assert.equal(allowed('~8.3'), '8.3 8.4 8.5');
  assert.equal(allowed('8.3.*'), '8.3');
  assert.equal(allowed('8.3'), '8.3');
  assert.equal(allowed('8.2 - 8.4'), '8.2 8.3 8.4');
  assert.equal(allowed('^7.4 || ^8.0'), '8.1 8.2 8.3 8.4 8.5');
  assert.equal(allowed('^7.4'), '');
  assert.equal(allowed('>=8.2.15 !=8.4.0'), '8.2 8.3 8.4 8.5');
  // Judged by the newest release, the one the image has: composer would refuse it.
  assert.equal(allowed('<=8.3.10'), '8.1 8.2');
  assert.equal(allowed('>=8.2 <=8.3'), '8.2');
  assert.equal(allowed('*'), '8.1 8.2 8.3 8.4 8.5');
});

test('the PHP version fits composer.json and every locked package', () => {
  assert.equal(phpVersion(null, null), '8.4');
  assert.equal(phpVersion({ require: { php: '^8.2' } }, null), '8.5');
  assert.equal(
    phpVersion({ require: { php: '^8.2' } }, { packages: [{ require: { php: '~8.2.0 || ~8.3.0' } }] }),
    '8.3',
  );
  assert.equal(phpVersion({ require: { php: '^8.2' }, config: { platform: { php: '8.2.10' } } }, null), '8.2');
  assert.equal(phpVersion({ require: { php: '>=8.6' } }, null), '8.6');
  // One exact release: its minor version is the closest there is.
  assert.equal(phpVersion({ require: { php: '8.3.12' } }, null), '8.3');
  // A platform version that is not offered gives way to the others.
  assert.equal(
    phpVersion(
      { require: { php: '>=8.1 <8.3' }, config: { platform: { php: '8.1.25' } } },
      { packages: [{ require: { php: '^8.1 || ^8.2' } }] },
    ),
    '8.2',
  );
  // Nothing fits (PHP 7 only): composer explains it in the build log.
  assert.equal(phpVersion({ require: { php: '^7.4' } }, null), '8.4');
});

test('extensions: the common ones, plus what composer.json and the lock ask for', () => {
  const e = phpExtensions(
    { require: { 'ext-json': '*', 'ext-imagick': '*', 'ext-foo;rm -rf /': '*' } },
    { packages: [{ require: { 'ext-sockets': '*', 'ext-mbstring': '*' } }] },
  );
  assert.ok(!phpExtensions(null, null, '8.6').includes('redis'));
  assert.ok(phpExtensions({ require: { 'ext-redis': '*' } }, null, '8.6').includes('redis'));
  assert.ok(e.includes('imagick') && e.includes('sockets') && e.includes('pdo_mysql') && e.includes('redis'));
  assert.ok(!e.includes('json') && !e.includes('mbstring') && !e.some((x) => /[^a-z0-9_-]/.test(x)));
});

const LARAVEL = {
  artisan: '#!/usr/bin/env php',
  'composer.json': composer({ php: '^8.3', 'laravel/framework': '^13.0' }),
  'public/index.php': '<?php',
  'package.json': JSON.stringify({ scripts: { build: 'vite build', dev: 'vite' }, devDependencies: { vite: '8' } }),
  'package-lock.json': '{}',
};

test('Laravel: found before its package.json, front end built next to PHP', async () => {
  const r = repo(LARAVEL);
  const p = await detect(r.dir, 'auto', r.work, '', 'https://shop.example.com');
  assert.deepEqual([p.kind, p.framework, p.containerPort], ['php', 'laravel', 8080]);
  const df = r.df();
  assert.match(df, /^FROM dunglas\/frankenphp:1-php8\.5 AS base$/m);
  assert.match(df, /^RUN install-php-extensions .* redis-\d+\.\d+\.\d+ zip$/m); // never "the newest"
  assert.match(df, /composer install --no-dev/);
  assert.match(df, /COPY --from=node:22-slim/);
  assert.match(df, /npm ci && npm run build && rm -rf node_modules/);
  assert.match(df, /APP_ENV=production APP_DEBUG=false LOG_CHANNEL=stderr APP_URL=https:\/\/shop\.example\.com$/m);
  assert.match(df, /root \/app\/public/);
  assert.match(df, /^USER www-data$/m);
  assert.match(df, /--mount=type=secret,id=buildenv/);
  const ignore = fs.readFileSync(path.join(r.dir, '.dockerignore'), 'utf8');
  assert.match(ignore, /^\.env\*$/m);
  assert.match(ignore, /^vendor$/m);
});

test('plain PHP: the root is the web root, its internals are not served', async () => {
  const r = repo({ 'index.php': '<?php', 'contact.php': '<?php' });
  const p = await detect(r.dir, 'auto', r.work, '');
  assert.deepEqual([p.kind, p.framework], ['php', 'php']);
  assert.doesNotMatch(r.df(), /composer install|FROM node/);
  assert.match(r.df(), /@internal path \/vendor\/\*/);
  assert.doesNotMatch(phpCaddyfile('public'), /@internal/);
  // Hidden files are refused inside /.well-known/ too, the rest of it is served.
  const known = new RegExp(/not path_regexp (\S+)/.exec(phpCaddyfile(''))![1]);
  for (const p of ['/.well-known/', '/.well-known/security.txt', '/.well-known/acme/x.y']) assert.match(p, known);
  for (const p of ['/.well-known/.env', '/.well-known/a/.env', '/.env', '/.well-known/../.env'])
    assert.doesNotMatch(p, known);
});

test('PHP web root: found, or the output directory; without an index.php the error says so', async () => {
  const drupal = repo({ 'composer.json': composer({}), 'web/index.php': '<?php' });
  await detect(drupal.dir, 'auto', drupal.work, '');
  assert.match(drupal.df(), /root \/app\/web$/m);
  const own = repo({ 'composer.json': composer({}), 'htdocs/index.php': '<?php' });
  await detect(own.dir, 'auto', own.work, 'htdocs');
  assert.match(own.df(), /root \/app\/htdocs$/m);
  const none = repo({ 'composer.json': composer({}) });
  await assert.rejects(detect(none.dir, 'auto', none.work, ''), /no index\.php/);
  const bad = repo({ 'composer.json': '{', 'index.php': '' });
  await assert.rejects(detect(bad.dir, 'auto', bad.work, ''), /composer\.json is not valid/);
});

test('Symfony keeps its committed .env and runs in prod', async () => {
  const r = repo({ 'composer.json': composer({ 'symfony/framework-bundle': '^8' }), 'public/index.php': '<?php' });
  await detect(r.dir, 'auto', r.work, '');
  assert.match(r.df(), /APP_ENV=prod APP_DEBUG=0/);
  assert.doesNotMatch(fs.readFileSync(path.join(r.dir, '.dockerignore'), 'utf8'), /^\.env\*$/m);
});

test('what was a Node app or a static site stays one', async () => {
  const node = repo({
    'package.json': JSON.stringify({ scripts: { start: 'node index.js' } }),
    'composer.json': composer({}),
  });
  assert.equal((await detect(node.dir, 'auto', node.work, '')).kind, 'node');
  const html = repo({ 'index.html': '<h1>', 'contact.php': '<?php' });
  assert.equal((await detect(html.dir, 'auto', html.work, '')).kind, 'static');
  const docker = repo({ ...LARAVEL, Dockerfile: 'FROM scratch' });
  assert.equal((await detect(docker.dir, 'auto', docker.work, '')).kind, 'dockerfile');
  assert.equal((await detect(docker.dir, 'php', docker.work, '')).kind, 'php');
  const nophp = repo({ 'index.html': '' });
  await assert.rejects(detect(nophp.dir, 'php', nophp.work, ''), /no composer\.json/);
});

test("Laravel's database variables come from the linked service; its own win", () => {
  const url = 'mysql://app:p%40ss@hangar-svc-db:3306/shop';
  const e = frameworkEnv('laravel', { DATABASE_URL: url });
  assert.deepEqual(
    [e.DB_CONNECTION, e.DB_HOST, e.DB_PORT, e.DB_DATABASE, e.DB_USERNAME, e.DB_PASSWORD],
    ['mysql', 'hangar-svc-db', '3306', 'shop', 'app', 'p@ss'],
  );
  assert.equal(e.SESSION_DRIVER, undefined);
  assert.equal(frameworkEnv('laravel', { DATABASE_URL: 'postgresql://a:b@h/d' }).DB_CONNECTION, 'pgsql');
  const odd = frameworkEnv('laravel', { DATABASE_URL: 'postgres://app:100%secret@[::1]:5432/d' });
  assert.deepEqual([odd.DB_PASSWORD, odd.DB_HOST], ['100%secret', '::1']);
  const own = frameworkEnv('laravel', { DATABASE_URL: url, DB_HOST: 'db.example.com' });
  assert.deepEqual([own.DB_HOST, own.DB_CONNECTION], ['db.example.com', undefined]);
  // No database: nothing may need one.
  const none = frameworkEnv('laravel', { SESSION_DRIVER: 'cookie' });
  assert.deepEqual([none.SESSION_DRIVER, none.CACHE_STORE, none.QUEUE_CONNECTION], ['cookie', 'file', 'sync']);
  assert.deepEqual(frameworkEnv('nextjs', { DATABASE_URL: url }), { DATABASE_URL: url });
  assert.deepEqual(frameworkEnv(null, { A: '1' }), { A: '1' });
});

test('migrations run by themselves only for Laravel with a database', () => {
  assert.equal(defaultRelease('laravel', { DB_HOST: 'db' }), 'php artisan migrate --force');
  assert.equal(defaultRelease('laravel', {}), '');
  assert.equal(defaultRelease('laravel', { DB_CONNECTION: 'sqlite' }), '');
  assert.equal(defaultRelease('php', { DB_HOST: 'db' }), '');
});
