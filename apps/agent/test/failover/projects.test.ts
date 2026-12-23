// A Supabase project under failover, as far as it can be checked without
// Docker: `docker` is a script here. The whole way is tests/ci/e2e-failover-project.mjs.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hgp-'));
const at = (name: string) => path.join(HOME, name);
process.env.HANGAR_HOME = HOME;
process.env.HANGAR_AGENT_TOKEN = 'zz-test-token';
process.env.HANGAR_AGENT_SOCKET = at('agent.sock');
fs.mkdirSync(at('bin'));
fs.writeFileSync(
  at('bin/docker'),
  `#!/bin/sh
echo "$*" >> '${at('calls.txt')}'
case "$1" in ps) cat '${at('ps.txt')}' ;; esac
`,
  { mode: 0o755 },
);
process.env.PATH = `${at('bin')}:${process.env.PATH}`;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { composing, guardSocket, isProjectCopy, store } = await import('../../src/failover/local.ts');
const { databaseOf, layerFile, projectCopyVersion, replaceFiles } = await import('../../src/failover/projects.ts');
const { dockerApi } = await import('../../src/failover/docker.ts');

const put = (file: string, text = '') => {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), text);
};
const files = (dir: string) =>
  (fs.readdirSync(at(dir), { recursive: true }) as string[])
    .filter((f) => fs.statSync(path.join(at(dir), f)).isFile())
    .sort();

test('the compose layer: nothing starts by itself, only the database gets the image and the way across', () => {
  const text = layerFile(['auth', 'db'], 'sb-shop', 'supabase/postgres@sha256:abc');
  assert.equal(text.match(/restart: "no"/g)!.length, 2);
  const [auth, db] = text.split('  db:\n');
  assert.ok(!auth.includes('image:') && !auth.includes('volumes:'));
  assert.ok(db.includes('image: supabase/postgres@sha256:abc'));
  assert.ok(db.includes(`${HOME}/failover/pg/sb-shop:/hangar-failover`));
});

test('new files for a copy: what is gone goes, the data stays', async () => {
  for (const f of ['.env', 'volumes/functions/new/index.ts', 'volumes/api/kong.yml']) put(`from/${f}`, 'new');
  for (const f of [
    '.env',
    'hangar.failover.yml',
    'volumes/db/data/PG_VERSION',
    'volumes/storage/stub/x',
    'volumes/functions/old/index.ts',
    'volumes/api/kong.yml',
  ])
    put(`to/${f}`, 'old');
  await replaceFiles(at('from'), at('to'));
  assert.deepEqual(files('to'), [
    '.env',
    'hangar.failover.yml',
    'volumes/api/kong.yml',
    'volumes/db/data/PG_VERSION',
    'volumes/functions/new/index.ts',
    'volumes/storage/stub/x',
  ]);
  assert.equal(fs.readFileSync(at('to/.env'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(at('to/volumes/db/data/PG_VERSION'), 'utf8'), 'old');
});

test('the version of a copy: changes with settings and functions, not with the data or the layer', async () => {
  put('projects/shop/.env', 'A=1\nCOMPOSE_FILE=docker-compose.yml\n');
  put('projects/shop/volumes/functions/hi/index.ts', '1');
  const of = async () => (await projectCopyVersion('shop')).version;
  const first = await of();
  put('projects/shop/.env', 'COMPOSE_FILE=docker-compose.yml:hangar.failover.yml\nA=1\n');
  put('projects/shop/hangar.failover.yml', 'x');
  put('projects/shop/volumes/db/data/base', 'x');
  put('projects/shop/volumes/storage/x', 'x');
  assert.equal(await of(), first);
  put('projects/shop/.env', 'A=2\n');
  const second = await of();
  assert.notEqual(second, first);
  put('projects/shop/volumes/functions/hi/index.ts', '12');
  assert.notEqual(await of(), second);
});

test('its containers are an app for the guard, without the database', async (t) => {
  const c = (name: string, labels: object, State = 'running') => ({ Names: [`/${name}`], State, Labels: labels });
  const of = (project: string, service: string) => ({
    'com.docker.compose.project': project,
    'com.docker.compose.service': service,
  });
  const server = http.createServer((req, res) => {
    const { label } = JSON.parse(new URL(req.url!, 'http://x').searchParams.get('filters')!) as { label: string[] };
    res.end(
      JSON.stringify(
        label[0] === 'com.docker.compose.project'
          ? [
              c('hangar-shop-auth-1', of('hangar-shop', 'auth')),
              c('hangar-shop-db-1', of('hangar-shop', 'db')),
              c('hangar-other-auth-1', of('hangar-other', 'auth')),
              c('shop-auth-1', of('shop', 'auth')),
            ]
          : [],
      ),
    );
  });
  await new Promise<void>((ok) => server.listen(at('docker.sock'), ok));
  t.after(() => server.close());
  assert.deepEqual(await dockerApi(at('docker.sock')).list(['sb.shop']), [
    { name: 'hangar-shop-auth-1', running: true, app: 'sb.shop' },
  ]);
});

test('compose calls: only where the project may run, and what is there afterwards is kept running', async () => {
  let allowed = false;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => res.end(JSON.stringify({ protected: true, allowed })));
  });
  await new Promise<void>((ok) => server.listen(guardSocket(), ok));
  try {
    const done: string[] = [];
    const call = (...args: string[]) => composing('shop', args, async () => (done.push(args.join(' ')), { code: 0 }));
    await call('up', '-d'); // not protected: nobody is asked
    store.saveDesired('sb.shop', { container: 'gw', port: 4000, workers: ['old'], stopped: false, deploy: 0 });
    await assert.rejects(call('--profile', '*', 'stop'), { code: 'FAILOVER_NOT_HERE' });
    await call('--profile', 'stop', 'ps'); // changes nothing
    allowed = true;
    put(
      'ps.txt',
      'db hangar-shop-db-1\napi-gw hangar-shop-api-gw-1\nauth hangar-shop-auth-1\nstudio hangar-shop-studio-1\n',
    );
    await call('up', '-d');
    assert.deepEqual(done, ['up -d', '--profile stop ps', 'up -d']);
    const { container, workers } = store.desired('sb.shop')!;
    assert.deepEqual([container, workers], ['hangar-shop-api-gw-1', ['hangar-shop-auth-1']]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('a copy is not a project of this server', () => {
  assert.equal(isProjectCopy('shop'), false);
  store.saveDatabase('sb-shop', { pg: databaseOf('shop') });
  for (const [mode, copy] of [
    ['empty', true],
    ['standby', true],
    ['primary', false],
  ] as const) {
    store.saveMode('sb-shop', mode);
    assert.equal(isProjectCopy('shop'), copy, mode);
  }
});
