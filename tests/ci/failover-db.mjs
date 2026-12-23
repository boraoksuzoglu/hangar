// The live copy of a MariaDB or Redis database (apps/agent/src/
// failover/maria.ts, failover/redis.ts) with real databases: copy, cut off,
// the first one killed in the middle of writes, the copy promoted, the first
// one back as a copy, and a planned way back.
//
//   sudo node tests/ci/failover-db.mjs mariadb:11.8 | redis:8-alpine
//
// Needs Linux with Docker (it connects to containers by their address) and
// root. Makes containers, volumes and an image named zz-fo-* and removes
// them. The link between two servers is played by a unix socket. About a
// minute. PostgreSQL has its own: failover-pg.mjs.

import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { PassThrough } from 'node:stream';
import { join } from '../../apps/agent/src/failover/link.ts';
import { bridge, engineOf, unbridge } from '../../apps/agent/src/failover/engine.ts';
import * as maria from '../../apps/agent/src/failover/maria.ts';
import { LINK } from '../../apps/agent/src/failover/offline.ts';

const IMAGE = process.argv[2] ?? 'mariadb:11.8';
const MARIA = IMAGE.includes('mariadb');
const DIR = process.env.ZZ_DIR ?? '/var/lib/zz-fo';
const PASSWORD = 'f'.repeat(64);

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : `: ${detail}`}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// The link is in this process: it must not be held up while the link is needed.
const dockerWait = async (...a) => (await promisify(execFile)('docker', a)).stdout.trim();
const quiet = (...a) => {
  try {
    return docker(...a);
  } catch {}
};
async function until(what, seconds, fn) {
  let last = '';
  for (const end = Date.now() + seconds * 1000; ;) {
    const v = await fn().catch((e) => void (last = e.message));
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what} ${last}`);
    await sleep(200);
  }
}
const timed = async (what, fn) => {
  const t = Date.now();
  await fn();
  console.log(`     ${what}: ${((Date.now() - t) / 1000).toFixed(1)} s`);
};

const db = (x) => ({
  id: `zz-${x}`,
  kind: MARIA ? 'mariadb' : 'redis',
  container: `zz-fo-${x}`,
  user: '',
  database: 'app',
  dataDir: MARIA ? '/var/lib/mysql' : '/data',
});
const [a, b] = [db('a'), db('b')];
const e = engineOf(a);
const cut = { on: false, open: new Set() };
const sockets = [];
function link(x, y) {
  const dir = `${DIR}/${x}`;
  fs.mkdirSync(dir, { recursive: true });
  const server = net.createServer((s) => {
    if (cut.on) return s.destroy();
    const ip = quiet('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', `zz-fo-${y}`);
    const to = net.connect({ host: ip || '127.0.0.1', port: e.port });
    for (const c of [s, to]) cut.open.add(c.on('close', () => cut.open.delete(c)));
    join(s, to);
  });
  const file = path.join(dir, e.door);
  fs.rmSync(file, { force: true });
  server.listen(file, () => fs.chmodSync(file, 0o666));
  sockets.push(server);
}
const cutLink = (on) => {
  cut.on = on;
  if (on) for (const s of cut.open) s.destroy();
};
function create(x, closed) {
  const env = MARIA
    ? ['MARIADB_ROOT_PASSWORD=trial', 'MARIADB_ROOT_HOST=localhost', 'MARIADB_DATABASE=app', 'MARIADB_USER=app']
        .concat(['MARIADB_PASSWORD=trial', 'MARIADB_AUTO_UPGRADE=1'])
        .flatMap((v) => ['-e', v])
    : ['-e', 'REDIS_PASSWORD=trial', '-e', 'REDISCLI_AUTH=trial'];
  if (closed) fs.writeFileSync(`${DIR}/${x}.cnf`, maria.settings(x === 'a' ? 1 : 2));
  docker(
    ...['create', '--name', `zz-fo-${x}`, '-v', `zz-fo-${x}-d:${db(x).dataDir}`, '-v', `${DIR}/${x}:${LINK}`, ...env],
    ...(closed ? ['-v', `${DIR}/${x}.cnf:/etc/mysql/conf.d/hangar-failover.cnf:ro`] : []),
    IMAGE,
    ...(MARIA ? [] : ['sh', '-c', 'exec redis-server --requirepass "$REDIS_PASSWORD" --appendonly yes']),
  );
}
const up = (d) => until(`${d.container} to answer`, 60, () => e.state(d));
const healthy = (d) =>
  until(`${d.container} to be healthy`, 30, () =>
    dockerWait('exec', d.container, 'healthcheck.sh', '--connect', '--innodb_initialized').then(() => true),
  );
const has = (d, end) => e.hasAll(d, end).catch(() => false);
const other = (d) => (d === a ? b : a);
/** What failover/data.ts does with a copy, until it is connected. */
async function follow(d) {
  await up(d);
  await until(`${d.container} to follow`, 40, async () => {
    const s = await e.state(d);
    if (s.receiving) return true;
    if (s.joining) return false;
    if (s.broken) throw new Error('it went another way');
    await bridge(d, `${DIR}/${d.id.slice(3)}`);
    await e.attach(d, PASSWORD);
    await sleep(800);
    return false;
  });
}
const complete = (d) =>
  until('the copy to be complete', 25, async () => {
    const s = await e.state(d);
    if (!s.copy) return false;
    return e.lossless ? s.copy.sync && (await has(other(d), s.at)) : s.copy.near;
  });
const run = (d, line, ms) =>
  MARIA ? maria.sql(d, line, ms) : dockerWait('exec', d.container, 'redis-cli', ...line.split(' '));
const put = (d, n, ms) => run(d, MARIA ? `INSERT INTO app.t VALUES (${n});` : `SET n:${n} 1`, ms);
const there = async (d, n) =>
  Number(await run(d, MARIA ? `SELECT COUNT(*) FROM app.t WHERE id = ${n};` : `EXISTS n:${n}`)) === 1;
const highest = async (d) =>
  Number(await run(d, MARIA ? 'SELECT CONCAT(COUNT(*), "") FROM app.t WHERE id > 0 AND id < 900000;' : 'GET counter'));

/** Writes one after the other; `seen.n` is the last one that was confirmed. */
function writer(d) {
  const seen = { n: 0 };
  const args = MARIA ? ['sh', '-c', 'MYSQL_PWD=trial exec mariadb --user=root -N --batch --unbuffered'] : ['redis-cli'];
  const p = spawn('docker', ['exec', '-i', d.container, ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
  p.stdin.on('error', () => {});
  p.stdout.on('data', (x) => (seen.n = Number(String(x).trim().split('\n').at(-1)) || seen.n));
  const line = (i) => (MARIA ? `INSERT INTO app.t VALUES (${i}); SELECT ${i};\n` : 'INCR counter\n');
  p.stdin.write(Array.from({ length: 200_000 }, (_, i) => line(i + 1)).join(''));
  return seen;
}
const clean = () => {
  quiet('rm', '-f', '-v', 'zz-fo-a', 'zz-fo-b', 'hangar-failover-zz-a-link', 'hangar-failover-zz-b-link');
  quiet('volume', 'rm', 'zz-fo-a-d', 'zz-fo-b-d');
  quiet('rmi', 'zz-fo-guard');
  fs.rmSync(DIR, { recursive: true, force: true });
};

async function main() {
  clean();
  fs.mkdirSync(DIR, { recursive: true });
  // What the bridge needs of Hangar's image.
  const src = new URL('../../apps/agent/src', import.meta.url).pathname;
  const from = `FROM node:24-alpine\nWORKDIR /app\nCOPY failover/bridge.ts failover/link.ts failover/blocks.ts apps/agent/src/failover/\n`;
  execFileSync('docker', ['build', '-q', '-t', 'zz-fo-guard', '-f', '-', src], {
    input: from,
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  process.env.HANGAR_GUARD_IMAGE = 'zz-fo-guard';
  link('a', 'b');
  link('b', 'a');

  console.log('== a database, and its first copy');
  create('a', false);
  docker('start', 'zz-fo-a');
  await up(a);
  if (MARIA) {
    await healthy(a);
    await maria.sql(a, 'CREATE TABLE app.t (id bigint PRIMARY KEY); INSERT INTO app.t VALUES (900000);');
    await maria.prepare(a, PASSWORD);
    await maria.prepare(a, PASSWORD);
    docker('rm', '-f', 'zz-fo-a');
    create('a', true);
    docker('start', 'zz-fo-a');
    await healthy(a);
    const s = await e.state(a);
    check('started again, it is closed', s.closed && s.waits && s.prepared);
    const refused = await dockerWait(
      ...['exec', '-e', 'MYSQL_PWD=trial', 'zz-fo-a', 'mariadb', '-uapp', 'app', '-e', 'INSERT INTO t VALUES (900001)'],
    ).then(
      () => false,
      () => true,
    );
    check('an app cannot write yet', refused);
    await e.setWaits(a, false);
  } else await put(a, 900000);
  await e.open(a);
  check('opened', !(await e.state(a)).closed);
  create('b', MARIA);
  if (e.dump) {
    await timed('copied', async () => {
      const through = new PassThrough();
      const sent = e.dump(a, through);
      await Promise.all([sent, e.copy(b, PASSWORD, async () => through)]);
    });
  }
  docker('start', 'zz-fo-b');
  if (MARIA) await healthy(b);
  await follow(b);
  check('the copy follows', (await e.state(b)).recovery);
  await until('what was there', 10, () => there(b, 900000));
  check('with what was there before', true);
  await e.setWaits(a, true);
  await complete(a);
  check('and is complete', true);

  console.log('== the copy is cut off');
  cutLink(true);
  const waiting = put(a, 900002, 60_000);
  const early = await Promise.race([waiting.then(() => true), sleep(3000).then(() => false)]);
  check(e.lossless ? 'a write waits' : 'a write does not wait', early !== e.lossless);
  await until(
    'it to be noticed',
    25,
    async () => !(await e.state(a)).copy?.near || !(await has(b, (await e.state(a)).at)),
  );
  await e.setWaits(a, false);
  await waiting;
  check('alone, it goes on', await there(a, 900002));
  cutLink(false);
  await follow(b);
  await e.setWaits(a, true);
  await complete(a);
  check('the copy catches up', await until('it', 10, () => there(b, 900002)));
  docker('restart', '-t', '20', 'zz-fo-b');
  await follow(b);
  await complete(a);
  check('also after it was started again', true);

  console.log('== killed in the middle of writes');
  const seen = writer(a);
  await until('some writes', 60, async () => seen.n > 50);
  await sleep(1500);
  docker('kill', 'zz-fo-a');
  await sleep(300);
  await timed('promoted', () => e.promote(b));
  await e.promote(b);
  const got = await highest(b);
  console.log(`     confirmed ${seen.n}, on the copy ${got}`);
  if (e.lossless) check('every confirmed write is there', got >= seen.n, `${got} of ${seen.n}`);
  else check('at most a moment is missing', got > 50 && seen.n - got < 5000, `${got} of ${seen.n}`);
  await put(b, 900003);
  const alone = await e.state(b);
  check('it takes writes and waits for nobody', !alone.waits && !alone.closed && !alone.recovery);

  console.log('== the first one is back, with a write nobody else has');
  check('it was not shut down cleanly', !(await e.endOf(a)).clean);
  docker('start', 'zz-fo-a');
  await up(a);
  await e.setWaits(a, false);
  await e.open(a);
  await put(a, 900004);
  if (MARIA) {
    const why = await follow(a).then(
      () => 'it followed',
      (x) => x.message,
    );
    check('it is noticed that it went another way', why.includes('another way'), why);
    docker('stop', '-t', '20', 'zz-fo-a');
    const through = new PassThrough();
    await Promise.all([e.dump(b, through), e.copy(a, PASSWORD, async () => through)]);
    docker('start', 'zz-fo-a');
    await healthy(a);
  }
  await follow(a);
  await e.setWaits(b, true);
  await complete(b);
  await until('what came meanwhile', 10, () => there(a, 900003));
  check('it follows, and its own write is gone', !(await there(a, 900004)));

  console.log('== the planned way back, right after writes');
  const more = writer(b);
  if (MARIA) await sleep(500);
  else await until('some writes', 30, async () => more.n > got + 50);
  await put(b, 900005);
  await timed('switched', async () => {
    await dockerWait('exec', 'zz-fo-b', 'sh', '-c', 'pkill mariadb$ || pkill redis-cli || true');
    await dockerWait('stop', '-t', '60', 'zz-fo-b');
    const end = await e.endOf(b);
    check('shut down cleanly', end.clean && !!end.at, JSON.stringify(end));
    check(
      'the first one has everything',
      await until('the last write', 10, () => has(a, end.at)).catch(async (x) => {
        throw new Error(`${x.message}: ${end.at}, there ${(await e.state(a)).at}`);
      }),
    );
    await e.promote(a);
    await e.follow(b, PASSWORD);
    await dockerWait('start', 'zz-fo-b');
    await follow(b);
    await e.setWaits(a, true);
    await complete(a);
  });
  check('it was not copied anew', !MARIA || (await e.state(b)).receiving);
  await put(a, 900006);
  check('nothing is missing', (await there(a, 900005)) && (await until('it', 5, () => there(b, 900006))));

  console.log('== ended');
  await unbridge(b);
  docker('rm', '-f', 'zz-fo-b');
  if (MARIA) {
    await maria.unprepare(a);
    docker('rm', '-f', 'zz-fo-a');
    create('a', false);
    docker('start', 'zz-fo-a');
    await healthy(a);
    const left = await maria.sql(a, `SELECT COUNT(*) FROM mysql.user WHERE user = '${maria.ROLE}';`);
    const s = await e.state(a);
    check('nothing of it is left', left === '0' && !s.closed && !s.waits && !s.prepared);
    await put(a, 900007);
  }
}

let error = null;
try {
  await main();
} catch (x) {
  error = x;
  console.log(`FAIL ${x.stack}`);
  for (const c of ['zz-fo-a', 'zz-fo-b', 'hangar-failover-zz-a-link', 'hangar-failover-zz-b-link'])
    console.log(`---- ${c}\n${quiet('logs', '--tail', '25', c) ?? ''}`);
  // The bridge is gone with its container: once more, to see what it says.
  for (const at of ['a', 'b'])
    await promisify(execFile)('docker', [
      ...['run', '--rm', '--network', `container:zz-fo-${at}`, '-v', `${DIR}/${at}:${LINK}:ro`, '--user', '65534'],
      ...['--read-only', '--cap-drop', 'ALL', '--memory', '64m', 'zz-fo-guard'],
      ...['timeout', '3', 'node', 'apps/agent/src/failover/bridge.ts', '7398', `${LINK}/${e.door}`],
    ]).catch((x) => console.log(`---- bridge of ${at}: exit ${x.code}\n${x.stderr}`));
}
clean();
sockets.forEach((s) => s.close());
console.log(`\nPASSED ${passed}, FAILED ${failed + (error ? 1 : 0)}`);
process.exit(error || failed ? 1 : 0);
