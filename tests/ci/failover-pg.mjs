// The live copy of a PostgreSQL database (apps/agent/src/failover/pg.ts) with
// real databases: copy, in sync, the first one killed in the middle of
// writes, the copy promoted, the first one rewound, and a planned way back.
// Every write that was confirmed has to be there at the end.
//
//   sudo node tests/ci/failover-pg.mjs [image]
//
// Needs Linux with Docker (it connects to containers by their address) and
// root. Makes two containers zz-fo-a and zz-fo-b and removes them. The link
// between two servers is played by a unix socket here. About a minute.

import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { join } from '../../apps/agent/src/failover/link.ts';
import * as pg from '../../apps/agent/src/failover/pg.ts';

const IMAGE = process.argv[2] ?? 'postgres:17-alpine';
const SUPABASE = IMAGE.includes('supabase');
const DIR = '/var/lib/zz-fo';
const PASSWORD = pg.pgPassword(Buffer.alloc(32, 7).toString('base64'), 'svc-test');

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : `: ${detail}`}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const quiet = (...a) => {
  try {
    return docker(...a);
  } catch {}
};
async function until(what, seconds, fn) {
  for (const end = Date.now() + seconds * 1000; ;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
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
  container: `zz-fo-${x}`,
  user: SUPABASE ? 'supabase_admin' : 'app',
  database: SUPABASE ? 'postgres' : 'app',
  dataDir: '/var/lib/postgresql/data',
  ...(SUPABASE ? { config: '/etc/postgresql/postgresql.conf', keys: '/etc/postgresql-custom' } : {}),
});
const [a, b] = [db('a'), db('b')];
const sockets = [];
const cut = { on: false, open: new Set() };
/** `x` reaches the other database through the socket in its container. */
function link(x, y) {
  const dir = `${DIR}/${x}`;
  fs.mkdirSync(dir, { recursive: true });
  const server = net.createServer((s) => {
    if (cut.on) return s.destroy();
    const ip = quiet('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', `zz-fo-${y}`);
    const to = net.connect({ host: ip || '127.0.0.1', port: 5432 });
    for (const x of [s, to]) cut.open.add(x.on('close', () => cut.open.delete(x)));
    join(s, to);
  });
  const file = path.join(dir, '.s.PGSQL.5432');
  fs.rmSync(file, { force: true });
  server.listen(file, () => fs.chmodSync(file, 0o666));
  sockets.push(server);
}
const cutLink = (on) => {
  cut.on = on;
  if (on) for (const s of cut.open) s.destroy();
};
function create(x) {
  const env = SUPABASE
    ? ['-e', 'POSTGRES_PASSWORD=trial', '-e', 'PGPASSWORD=trial', '-e', 'POSTGRES_HOST=/var/run/postgresql']
    : ['-e', 'POSTGRES_PASSWORD=trial', '-e', 'POSTGRES_USER=app', '-e', 'POSTGRES_DB=app'];
  const more = SUPABASE ? ['-v', `zz-fo-${x}-k:/etc/postgresql-custom`] : [];
  docker(
    ...['create', '--name', `zz-fo-${x}`, '-v', `zz-fo-${x}-d:/var/lib/postgresql/data`, ...more],
    ...['-v', `${DIR}/${x}:${pg.LINK}`, ...env, IMAGE],
    ...(SUPABASE ? ['postgres', '-c', 'config_file=/etc/postgresql/postgresql.conf'] : []),
  );
}
const up = (d) => until(`${d.container} to answer`, 90, () => pg.state(d));
const inSync = async (d) => {
  const mark = (await pg.state(d)).at;
  return until('the copy to be complete', 60, async () => {
    const one = (await pg.state(d, mark)).copy;
    if (!one?.sync || !one.has) return false;
    await sleep(1000);
    const two = (await pg.state(d, mark)).copy;
    return two?.sync && two.has && two.pid === one.pid;
  });
};
const count = (d, where) => pg.sql(d, `SELECT count(*) FROM t WHERE ${where};`).then(Number);
const clean = () => {
  quiet('rm', '-f', '-v', 'zz-fo-a', 'zz-fo-b');
  quiet('volume', 'rm', 'zz-fo-a-d', 'zz-fo-b-d', 'zz-fo-a-k', 'zz-fo-b-k');
  fs.rmSync(DIR, { recursive: true, force: true });
};

async function main() {
  clean();
  link('a', 'b');
  link('b', 'a');

  console.log('== a database, and its first copy');
  create('a');
  docker('start', 'zz-fo-a');
  // The image restarts it once while it sets it up.
  await until('the first start', 120, async () => {
    const one = await pg.sql(a, 'SELECT pg_postmaster_start_time();');
    await sleep(4000);
    return one === (await pg.sql(a, 'SELECT pg_postmaster_start_time();'));
  });
  await pg.sql(a, 'CREATE TABLE t (id bigint PRIMARY KEY, x text);');
  await pg.prepare(a, PASSWORD);
  await pg.prepare(a, PASSWORD);
  check('prepared only after a restart', !(await pg.state(a)).prepared);
  docker('restart', '-t', '30', 'zz-fo-a');
  await up(a);
  check('prepared', (await pg.state(a)).prepared);
  await pg.makeSlot(a);
  await pg.makeSlot(a);
  create('b');
  if (SUPABASE)
    docker(
      ...['run', '--rm', '--user', 'root', '--entrypoint', 'sh', '-v', 'zz-fo-a-k:/from:ro', '-v', 'zz-fo-b-k:/to'],
      ...[IMAGE, '-c', 'cp -a /from/. /to/'],
    );
  const kept = `SELECT restart_lsn FROM pg_replication_slots WHERE slot_name = '${pg.STANDBY}';`;
  const from = await pg.sql(a, kept);
  await pg.sql(a, 'CHECKPOINT; SELECT pg_switch_wal();');
  await timed('copied', () => pg.copy(b, PASSWORD));
  check(
    'what is kept for it moved on with the copy',
    (await pg.sql(a, `SELECT '${from}'::pg_lsn < (${kept.slice(0, -1)});`)) === 't',
  );
  docker('start', 'zz-fo-b');
  await up(b);
  check('the copy follows', (await pg.state(b)).recovery);
  await pg.setWaits(a, true);
  await inSync(a);
  check('and is complete', (await pg.state(a)).waits);
  check(
    'its password is in no statistics',
    !(
      await pg.sql(a, `SELECT coalesce(string_agg(rolpassword, ''), '') FROM pg_authid WHERE rolname = '${pg.ROLE}';`)
    ).includes(PASSWORD),
  );

  console.log('== the copy is cut off: nothing is confirmed until it is given up');
  cutLink(true);
  const waiting = pg.sql(a, `INSERT INTO t VALUES (-1, 'waits');`, 60_000);
  const early = await Promise.race([waiting.then(() => true), sleep(4000).then(() => false)]);
  check('a commit waits', !early);
  await pg.setWaits(a, false);
  await waiting;
  check('alone, it goes on', (await count(a, 'id = -1')) === 1);
  cutLink(false);
  await until('the copy to come back', 30, async () => (await pg.state(a)).copy);
  await pg.setWaits(a, true);
  await inSync(a);
  check('it catches up', (await count(b, 'id = -1')) === 1);

  console.log('== killed in the middle of writes');
  const confirmed = [];
  const writer = spawn('docker', ['exec', '-i', 'zz-fo-a', 'psql', '-U', a.user, '-d', a.database, '-AtXq'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  writer.stdin.on('error', () => {});
  writer.stdout.on('data', (d) => confirmed.push(...String(d).trim().split('\n').map(Number)));
  writer.stdin.write(
    Array.from({ length: 60_000 }, (_, i) => `INSERT INTO t VALUES (${i + 1}) RETURNING id;\n`).join(''),
  );
  // However slow this machine is.
  await until('some writes', 60, async () => confirmed.length > 50);
  // On this disk, never confirmed: the link goes first.
  cutLink(true);
  await sleep(300);
  await pg.sql(a, 'SET synchronous_commit = local; INSERT INTO t SELECT g FROM generate_series(-9000, -5001) g;');
  docker('kill', 'zz-fo-a');
  cutLink(false);
  await sleep(300);
  check('the kill came in the middle', confirmed.length > 20 && confirmed.length < 60_000, String(confirmed.length));
  await timed('promoted', () => pg.promote(b));
  await pg.promote(b);
  check(
    'every confirmed write is there',
    (await count(b, `id BETWEEN 1 AND ${confirmed.at(-1)}`)) === confirmed.length,
  );
  check('the one that was never confirmed is not', (await count(b, 'id < -5000')) === 0);
  await pg.sql(b, `INSERT INTO t VALUES (100000, 'alone');`);
  check('it takes writes and waits for nobody', !(await pg.state(b)).waits);

  console.log('== the first one is back');
  check('it was not shut down cleanly', !(await pg.endOf(a)).clean);
  await timed('rewound', () => pg.rewind(a, PASSWORD));
  docker('start', 'zz-fo-a');
  await up(a);
  await pg.dropSlot(a);
  await pg.setWaits(b, true);
  await inSync(b);
  check('it follows and is complete', (await pg.state(a)).recovery);
  check('what was never confirmed is gone', (await count(a, 'id < -5000')) === 0);
  check('what came meanwhile is there', (await count(a, 'id = 100000')) === 1);

  console.log('== the planned way back');
  await pg.sql(b, `INSERT INTO t VALUES (100001, 'last'); CHECKPOINT;`);
  await timed('switched', async () => {
    // Not docker(): that would hold up this process, and the link is in it.
    // The last records reach the copy while the database shuts down.
    await promisify(execFile)('docker', ['stop', '-t', '60', 'zz-fo-b']);
    const end = await pg.endOf(b);
    check('shut down cleanly', end.clean, JSON.stringify(end));
    check('the first one has everything', await until('the last record', 10, () => pg.hasAll(a, end.at)));
    await pg.promote(a);
    await pg.follow(b, PASSWORD);
    docker('start', 'zz-fo-b');
    await up(b);
    await pg.dropSlot(b);
    await pg.setWaits(a, true);
    await inSync(a);
  });
  await pg.sql(a, `INSERT INTO t VALUES (100002, 'both');`);
  check('nothing is missing', (await count(b, 'id >= 100000')) === 3);
  check('one timeline each time', Number(await pg.sql(a, 'SELECT timeline_id FROM pg_control_checkpoint();')) >= 2);

  console.log('== ended');
  await pg.setWaits(a, false);
  docker('rm', '-f', 'zz-fo-b');
  await pg.unprepare(a);
  docker('restart', '-t', '30', 'zz-fo-a');
  await up(a);
  const left = await pg.sql(
    a,
    `SELECT (SELECT count(*) FROM pg_roles WHERE rolname = '${pg.ROLE}') + (SELECT count(*) FROM pg_replication_slots);`,
  );
  check('nothing of it is left', left === '0' && !(await pg.state(a)).prepared, left);
}

let error = null;
try {
  await main();
} catch (e) {
  error = e;
  console.log(`FAIL ${e.stack}`);
  for (const c of ['zz-fo-a', 'zz-fo-b']) console.log(`---- ${c}\n${quiet('logs', '--tail', '25', c) ?? ''}`);
}
clean();
sockets.forEach((s) => s.close());
console.log(`\nPASSED ${passed}, FAILED ${failed + (error ? 1 : 0)}`);
process.exit(error || failed ? 1 : 0);
