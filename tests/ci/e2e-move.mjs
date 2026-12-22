// Two real servers: move an app with a persistent folder from one to the
// other and back, with its data, and see that a move that fails leaves it
// running where it was.
//
//   node tests/ci/e2e-move.mjs [--keep]
//
// Both servers are containers (two-servers.mjs), removed at the end (--keep
// leaves them, to look around). The committed state (HEAD) is tested. Needs:
// Docker, Node 24, ~6 GB disk.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { twoServers } from './two-servers.mjs';

const t2 = twoServers('move');
const { SRC, MAIN, SECOND, work, step, check, sleep, on, tryOn, until, api, must, freshCode } = t2;
const SITE = 'photos.move.test';

// ---- the app: writes and lists files in /data ----
const app = (slug) => must('GET', `/apps/${slug}`);
const DOCKERFILE = `FROM node:24-alpine
WORKDIR /app
COPY server.js .
USER node
CMD ["node", "server.js"]
`;
const SERVER = `const fs = require('fs');
if (process.env.BREAK) process.exit(1);
require('http').createServer((req, res) => {
  const name = new URL(req.url, 'http://x').searchParams.get('add');
  if (name) fs.writeFileSync('/data/' + name, 'written by the app');
  res.end('files: ' + fs.readdirSync('/data').sort().join(' '));
}).listen(process.env.PORT || 3000);
`;
/** What the visitor gets from this server's proxy. */
const visit = (server, q = '') =>
  tryOn(
    server,
    'curl',
    '-sk',
    '-m',
    '10',
    '-w',
    ' %{http_code}',
    '--resolve',
    `${SITE}:443:127.0.0.1`,
    `https://${SITE}/${q}`,
  );
const container = (server) => tryOn(server, 'docker', 'ps', '-q', '--filter', 'label=hangar.app=photos');
/** Every file of the folder with its owner, mode and content. */
const LIST =
  'cd /data && find . -exec stat -c "%n %u:%g %a %F" {} \\; | sort && find . -type f -exec sha256sum {} \\; | sort && readlink link';
const contents = (server) => tryOn(server, 'docker', 'exec', '-u', '0', container(server), 'sh', '-c', LIST);
async function deployed() {
  return until('the deploy', 600, async () => {
    const s = (await app('photos')).deployments[0]?.status;
    return ['live', 'failed', 'error'].includes(s) && s;
  });
}
/** Starts a move and waits until it is over; returns what the journal and the app's page say. */
async function move(kind, slug, server, identity) {
  await freshCode();
  const r = await api('POST', `/${kind}/${slug}/move`, { server, identity });
  if (r.status >= 400) return { refused: r.code ?? JSON.stringify(r) };
  await sleep(1000);
  await until(`the move of ${slug}`, 900, async () => {
    if ((await app('photos')).app.moving) return false;
    return kind === 'apps' || ['running', 'error'].includes((await service(slug)).status);
  });
  return { refused: null, app: await app('photos') };
}
const service = async (slug) => (await must('GET', `/services/${slug}`)).service;
/** The id of the server it is on (null: the main one). */
const where = async (kind) => (kind === 'apps' ? (await app('photos')).app : await service('cache')).server;

async function main() {
  const { key, second } = await t2.setUp();
  const wrongFile = path.join(work, 'wrong.agekey');
  execFileSync('node', [path.join(SRC, 'tools/age-keygen.mjs'), wrongFile]);

  step('an app with a persistent folder on the main server');
  await must('POST', '/apps', { name: 'Photos', slug: 'photos', domain: SITE, folders: ['/data'] });
  const src = path.join(work, 'app');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'Dockerfile'), DOCKERFILE);
  fs.writeFileSync(path.join(src, 'server.js'), SERVER);
  await must(
    'PUT',
    '/apps/photos/source/archive?deploy=1',
    undefined,
    execFileSync('tar', ['czf', '-', '-C', src, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } }),
  );
  check('deployed', (await deployed()) === 'live', JSON.stringify((await app('photos')).deployments[0]));
  await until('its address', 60, () => visit(MAIN).endsWith(' 200'));
  visit(MAIN, '?add=first.txt');
  on(
    MAIN,
    'docker',
    'exec',
    '-u',
    '0',
    container(MAIN),
    'sh',
    '-c',
    'mkdir -p "/data/an album/deep" && head -c 20000000 /dev/urandom > "/data/an album/deep/big.bin" && printf x > /data/ğüş.txt && chown 70:70 /data/ğüş.txt && chmod 640 /data/ğüş.txt && ln -s first.txt /data/link && touch /data/empty',
  );
  const before = contents(MAIN);
  check('it has files', before.includes('big.bin') && before.includes('70:70 640'), before);

  step('moves that must not happen');
  check(
    'without the backup key: refused',
    (await move('apps', 'photos', second)).refused === 'MOVE_BACKUP_KEY_REQUIRED',
  );
  let m = await move('apps', 'photos', second, fs.readFileSync(wrongFile, 'utf8'));
  check(
    'with another key: it stays on the main server',
    !m.refused && (await where('apps')) === null,
    JSON.stringify(m.refused),
  );
  console.log(`  the app's page says: ${JSON.stringify(m.app?.deployments[0]?.error ?? m.app?.deployments[0])}`);
  await until('the app after the failed move', 60, () => visit(MAIN).endsWith(' 200'));
  check('and runs there again with its files', contents(MAIN) === before, contents(MAIN));
  check(
    'nothing of it stays on the second server',
    container(SECOND) === '' &&
      tryOn(SECOND, 'docker', 'volume', 'ls', '-q', '--filter', 'label=hangar.appfolder=photos') === '',
  );

  step('the move');
  visit(MAIN, '?add=just-before.txt');
  const last = contents(MAIN);
  const t = Date.now();
  m = await move('apps', 'photos', second, key);
  console.log(`  took ${Math.round((Date.now() - t) / 1000)} s`);
  check(
    'it runs on the second server',
    !m.refused && (await where('apps')) === second,
    JSON.stringify(m.refused ?? m.app?.deployments[0]),
  );
  check('every file came along (content, owner, mode, link)', contents(SECOND) === last, contents(SECOND));
  await until('the address on the second server', 60, () => visit(SECOND).endsWith(' 200'));
  check('its address answers there', visit(SECOND, '?add=after.txt').includes('after.txt'), visit(SECOND));
  check('and no longer on the main server', !visit(MAIN).endsWith(' 200'), visit(MAIN));
  await until('the original to stop', 60, () => container(MAIN) === '').catch(() => {});
  check('the original is stopped', container(MAIN) === '');
  const kept = (await must('GET', '/moves/kept?kind=app')).kept;
  check('and kept', kept.length === 1, JSON.stringify(kept));
  check('a move back is refused while it is kept', !!(await move('apps', 'photos', null, key)).refused);

  step('a copy that does not start');
  await freshCode();
  const k = kept[0];
  const gone = await api('DELETE', `/moves/${k.id}/kept`, {
    confirm: 'photos',
    role: k.role,
    server: k.serverId,
  });
  check('the kept original can be removed', gone.status === 200, JSON.stringify(gone));
  const files = contents(SECOND);
  await must('PUT', '/apps/photos/env', { values: { BREAK: '1' } });
  m = await move('apps', 'photos', null, key);
  check('it stays on the second server', !m.refused && (await where('apps')) === second, JSON.stringify(m.refused));
  await until('the app after the failed move', 60, () => visit(SECOND).endsWith(' 200')).catch(() => {});
  check('and runs there again with its files', contents(SECOND) === files, `${visit(SECOND)} ${contents(SECOND)}`);
  await must('PUT', '/apps/photos/env', { values: {} });

  step('a service takes its app along, back to the main server');
  await must('POST', '/services', { template: 'redis', slug: 'cache', name: 'cache', server: second });
  await until('the service', 300, async () => (await service('cache')).status === 'running');
  on(SECOND, 'docker', 'exec', 'hangar-svc-cache', 'redis-cli', 'set', 'k', 'moved');
  await must('PATCH', '/apps/photos', { services: ['cache'] });
  await must('POST', '/apps/photos/deploy', {});
  await sleep(1000);
  check('the app uses it', (await deployed()) === 'live');
  // The one before it stops for a while after the new one is live.
  await until('the old container to be gone', 60, () => /^\w+$/.test(container(SECOND)));
  const now = contents(SECOND);
  m = await move('services', 'cache', null, key);
  check(
    'both are on the main server',
    !m.refused && (await where('services')) === null && (await where('apps')) === null,
    JSON.stringify(m.refused),
  );
  check(
    "the service's data came along",
    tryOn(MAIN, 'docker', 'exec', 'hangar-svc-cache', 'redis-cli', 'get', 'k') === 'moved',
  );
  check("the app's files came along", contents(MAIN) === now, `${now}\n---- now\n${contents(MAIN)}`);
  await until('the address on the main server', 60, () => visit(MAIN).endsWith(' 200')).catch(() => {});
  check('its address answers there', visit(MAIN).endsWith(' 200'), visit(MAIN));
}

await t2.run(main);
