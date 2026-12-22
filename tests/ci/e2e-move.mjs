// Two real servers: move an app with a persistent folder from one to the
// other and back, with its data, and see that a move that fails leaves it
// running where it was.
//
//   node tests/ci/e2e-move.mjs [--keep]
//
// Both servers are Docker-in-Docker containers on a network of their own:
// one is installed with ./install.sh, the other joins with the panel's join
// command. Nothing outside those containers is touched, and they are removed
// at the end (--keep leaves them, to look around). The committed state (HEAD)
// is tested. Needs: Docker, Node 24, ~6 GB disk.

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const SRC = path.resolve(import.meta.dirname, '../..');
const KEEP = process.argv.includes('--keep');
const P = 'hangar-e2e-move';
const [NET, S3, MAIN, SECOND] = [`${P}-net`, `${P}-s3`, `${P}-main`, `${P}-second`];
const PANEL = 'panel.move.test:8000';
const SITE = 'photos.move.test';
const work = fs.mkdtempSync(path.join(os.tmpdir(), `${P}-`));

let passed = 0;
let failed = 0;
const step = (s) => console.log(`\n=== ${s}`);
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : `: ${detail}`}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const on = (server, ...cmd) => docker('exec', server, ...cmd);
const tryOn = (server, ...cmd) => {
  try {
    return on(server, ...cmd);
  } catch (e) {
    return `error: ${String(e.stderr || e.message).trim()}`;
  }
};
/** A long command on a server: its output goes to a file, shown if it fails. */
const long = (server, name, cmd) =>
  new Promise((resolve, reject) => {
    const file = path.join(work, `${name}.log`);
    const out = fs.openSync(file, 'w');
    spawn('docker', ['exec', server, 'sh', '-c', cmd], { stdio: ['ignore', out, out] }).on('close', (code) => {
      if (code === 0) return resolve();
      reject(new Error(`${name} failed (${code}):\n${fs.readFileSync(file, 'utf8').slice(-4000)}`));
    });
  });
async function until(what, seconds, fn) {
  for (const end = Date.now() + seconds * 1000; ;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(2000);
  }
}
const removeAll = () => {
  for (const c of [S3, MAIN, SECOND]) {
    try {
      docker('rm', '-f', '-v', c);
    } catch {}
  }
  try {
    docker('network', 'rm', NET);
  } catch {}
};

// ---- the panel's API, as an admin ----
let port = 0;
const jar = new Map();
function api(method, url, body, raw) {
  const data = raw ?? (body === undefined ? '' : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: `/api${url}`,
        headers: {
          host: PANEL,
          'x-hangar': '1',
          cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
          'content-length': Buffer.byteLength(data),
          ...(raw ? {} : { 'content-type': 'application/json' }),
        },
      },
      (res) => {
        for (const c of res.headers['set-cookie'] ?? []) {
          const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
          jar.set(k, v);
        }
        let s = '';
        res.on('data', (d) => (s += d));
        res.on('end', () => {
          let json;
          try {
            json = JSON.parse(s);
          } catch {
            json = { text: s };
          }
          resolve({ status: res.statusCode, ...json });
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}
async function must(method, url, body, raw) {
  const r = await api(method, url, body, raw);
  if (r.status >= 400) throw new Error(`${method} ${url}: ${r.status} ${JSON.stringify(r)}`);
  return r;
}
let totpSecret = '';
function totp() {
  const bits = [...totpSecret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'));
  const key = Buffer.from(
    bits
      .join('')
      .match(/.{8}/g)
      .map((b) => parseInt(b, 2)),
  );
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
// Moves ask for a code that is at most 10 minutes old. A code works once
// (wrong ones are counted), so wait for the next one.
const slot = () => Math.floor(Date.now() / 30_000);
let used = 0;
async function freshCode() {
  if (slot() - used < 10) return;
  await sendCode((code) => must('POST', '/me/reauth', { method: 'totp', code }));
}
async function sendCode(send) {
  await until('a new code', 40, () => slot() > used);
  used = slot();
  await send(totp());
}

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
  step('two empty servers and a backup store');
  removeAll();
  docker('network', 'create', NET);
  const s3 = { user: 'hangare2e', pass: crypto.randomBytes(16).toString('hex') };
  docker(
    'run',
    '-d',
    '--name',
    S3,
    '--network',
    NET,
    '-e',
    `RUSTFS_ACCESS_KEY=${s3.user}`,
    '-e',
    `RUSTFS_SECRET_KEY=${s3.pass}`,
    'rustfs/rustfs:1.0.6',
  );
  const server = (name, alias, ...more) =>
    docker(
      'run',
      '-d',
      '--privileged',
      '--name',
      name,
      '--hostname',
      alias.split('.')[0],
      '--network',
      NET,
      '--network-alias',
      alias,
      '-e',
      'DOCKER_TLS_CERTDIR=',
      ...more,
      'docker:29-dind',
      'dockerd',
      '--host=unix:///var/run/docker.sock',
    );
  server(MAIN, 'panel.move.test', '-p', '127.0.0.1::8000', '-v', `${SRC}:/checkout:ro`);
  server(SECOND, 'second.move.test');
  port = Number(docker('port', MAIN, '8000').split(':').pop());
  await Promise.all(
    [MAIN, SECOND].map(async (s) => {
      await long(s, `tools-${s}`, 'apk add --no-cache bash git openssl curl tar iproute2 socat >/dev/null');
      await until(`Docker on ${s}`, 60, () => !tryOn(s, 'docker', 'info').startsWith('error'));
    }),
  );
  await until(
    'the backup store',
    60,
    () => !tryOn(MAIN, 'curl', '-fs', `http://${S3}:9000/health`).startsWith('error'),
  );

  step('main server: ./install.sh');
  const keyFile = path.join(work, 'backup.agekey');
  const recipient = /public key: (\S+)/.exec(
    execFileSync('node', [path.join(SRC, 'tools/age-keygen.mjs'), keyFile], { encoding: 'utf8' }),
  )[1];
  const key = fs.readFileSync(keyFile, 'utf8');
  const wrongFile = path.join(work, 'wrong.agekey');
  execFileSync('node', [path.join(SRC, 'tools/age-keygen.mjs'), wrongFile]);
  const env = path.join(work, 'backup.env');
  fs.writeFileSync(
    env,
    `BACKUP_S3_ENDPOINT=http://${S3}:9000\nBACKUP_S3_REGION=us-east-1\nBACKUP_S3_BUCKET=hangar-e2e\nBACKUP_S3_ACCESS_KEY_ID=${s3.user}\nBACKUP_S3_SECRET_ACCESS_KEY=${s3.pass}\n`,
  );
  on(MAIN, 'mkdir', '-p', '/opt/hangar/config');
  docker('cp', env, `${MAIN}:/opt/hangar/config/backup.env`);
  on(MAIN, 'chmod', '600', '/opt/hangar/config/backup.env');
  // The panel over plain http inside this private network: no public
  // certificate exists for it, and the second server would not trust a local one.
  docker('exec', '-d', MAIN, 'socat', 'TCP-LISTEN:8000,fork,reuseaddr', 'TCP:127.0.0.1:54000');
  const pulls = long(
    SECOND,
    'pulls',
    'for i in node:24-alpine docker:29-cli caddy:2.11.9-alpine; do docker pull -q $i & done; wait',
  ).catch(() => {});
  await long(
    MAIN,
    'install',
    `git config --global --add safe.directory '*' && git clone -q /checkout /opt/hangar/src &&
     HANGAR_PANEL_URL=http://${PANEL} HANGAR_ALLOW_INSECURE_PANEL=1 HANGAR_PROXY_MODE=caddy HANGAR_CADDY_LOCAL_CERTS=true \
     HANGAR_BACKUP_AGE_RECIPIENT=${recipient} HANGAR_YES=1 HANGAR_QUIET=1 /opt/hangar/src/install.sh`,
  );
  on(
    MAIN,
    'docker',
    'exec',
    '-e',
    'RCLONE_CONFIG_S_TYPE=s3',
    '-e',
    'RCLONE_CONFIG_S_PROVIDER=Other',
    '-e',
    `RCLONE_CONFIG_S_ENDPOINT=http://${S3}:9000`,
    '-e',
    'RCLONE_CONFIG_S_REGION=us-east-1',
    '-e',
    `RCLONE_CONFIG_S_ACCESS_KEY_ID=${s3.user}`,
    '-e',
    `RCLONE_CONFIG_S_SECRET_ACCESS_KEY=${s3.pass}`,
    'hangar-agent-1',
    'rclone',
    'mkdir',
    's:hangar-e2e',
  );
  const token = on(MAIN, 'cat', '/opt/hangar/data/setup-url.txt').split('#token=')[1].trim();
  await must('POST', '/setup', { token, email: 'admin@move.test', password: crypto.randomBytes(16).toString('hex') });
  totpSecret = (await must('POST', '/me/2fa/totp/start', {})).secret;
  await sendCode((code) => must('POST', '/me/2fa/totp/confirm', { code }));
  await sendCode((code) => must('POST', '/me/reauth', { method: 'totp', code }));
  check('the panel runs', (await api('GET', '/apps')).status === 200);

  step('second server: the join command');
  await freshCode();
  const joined = await must('POST', '/servers', { name: 'second' });
  await pulls;
  await long(
    SECOND,
    'join',
    `export HANGAR_YES=1 HANGAR_ALLOW_INSECURE_PANEL=1 HANGAR_PROXY_MODE=caddy HANGAR_CADDY_LOCAL_CERTS=true; ${joined.command.replace('sudo ', '')}`,
  );
  const second = joined.id;
  const online = async () => JSON.stringify(await must('GET', '/servers')).includes('"online":true');
  check('it is connected', await until('the second server', 60, online));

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
  check("the app's files came along", contents(MAIN) === now, contents(MAIN));
  await until('the address on the main server', 60, () => visit(MAIN).endsWith(' 200')).catch(() => {});
  check('its address answers there', visit(MAIN).endsWith(' 200'), visit(MAIN));
}

let error = null;
try {
  await main();
} catch (e) {
  error = e;
  console.log(`\nFAIL ${e.message}`);
}
if (error || failed) {
  for (const [s, c] of [
    [MAIN, 'core'],
    [MAIN, 'agent'],
    [SECOND, 'agent'],
  ]) {
    console.log(`---- ${s} ${c}`);
    try {
      console.log(
        execFileSync('sh', ['-c', `docker exec ${s} docker logs --tail 60 hangar-${c}-1 2>&1`], { encoding: 'utf8' }),
      );
    } catch {}
  }
}
if (!KEEP) removeAll();
fs.rmSync(work, { recursive: true, force: true });
console.log(`\nPASSED ${passed}, FAILED ${failed + (error ? 1 : 0)}`);
process.exit(error || failed ? 1 : 0);
