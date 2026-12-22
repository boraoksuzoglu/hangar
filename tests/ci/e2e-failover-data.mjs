// Failover of an app with its PostgreSQL database between two real servers.
// Writers on both servers note down every number the app has confirmed: after
// each switch, crash and cut, every one of them has to be in the database.
//
//   node tests/ci/e2e-failover-data.mjs [--keep]
//
// Both servers are containers (two-servers.mjs), removed at the end (--keep
// leaves them). The committed state (HEAD) is tested. Needs: Docker, Node 24,
// ~7 GB disk. Takes about 20 minutes: the waiting times are the real ones.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { twoServers } from './two-servers.mjs';

const t2 = twoServers('fodata');
const { NET, MAIN, SECOND, work, step, check, sleep, docker, on, tryOn, until, api, must, freshCode } = t2;
const SITE = 'notes.fodata.test';
const DB = 'hangar-svc-notes-db';

// No packages from the network: psql and busybox are all it needs.
const FILES = {
  Dockerfile: `FROM postgres:17-alpine
COPY run.sh answer.sh /
USER postgres
ENTRYPOINT ["sh", "/run.sh"]
`,
  'run.sh': `until psql "$DATABASE_URL" -qc 'CREATE TABLE IF NOT EXISTS notes (n bigint PRIMARY KEY)'; do sleep 1; done
exec nc -lk -p "\${PORT:-3000}" -e sh /answer.sh
`,
  'answer.sh': `read -r _ path _
while read -r h && [ "$h" != "$(printf '\\r')" ]; do :; done
q() { psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atqc "$1" 2>&1; }
case $path in
  /add/*) body=$(q "INSERT INTO notes VALUES (\${path#/add/}) RETURNING n") && code=200 ;;
  /count) body=$(q 'SELECT count(*) FROM notes') && code=200 ;;
  *) body=$(q 'SELECT 1') && code=200 ;;
esac
printf 'HTTP/1.1 %s x\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s' "\${code:-500}" "\${#body}" "$body"
`,
};

const visit = (s, at = '/') =>
  tryOn(
    s,
    'curl',
    ...['-sk', '-m', '70', '-w', ' %{http_code}', '--resolve', `${SITE}:443:127.0.0.1`, `https://${SITE}${at}`],
  );
const running = (s) => {
  const r = tryOn(s, 'docker', 'ps', '-q', '--filter', 'label=hangar.app=notes');
  return !r.startsWith('error') && r !== '';
};
const sql = (s, q) => on(s, 'docker', 'exec', DB, 'psql', '-U', 'app', '-d', 'app', '-Atc', q);
const view = async () => (await must('GET', '/apps/notes/failover')).group;
const ready = (where) =>
  until(`the copy to be complete (app on ${where})`, 420, async () => {
    const g = await view().catch(() => null);
    return (
      g?.server === where &&
      g.state === 'ready' &&
      g.data === 'complete' &&
      !g.problems.some((p) => p !== 'dns-by-hand') &&
      g
    );
  });

// ---- the writers ----
const confirmed = new Set();
const errors = [];
let slowest = 0;
let last = 0;
const writers = [];
let next = 0;
function write(s) {
  let stop = false;
  const loop = () => {
    const from = ++next * 1_000_000;
    const c = spawn('docker', [
      'exec',
      s,
      'sh',
      '-c',
      `i=${from}; while :; do i=$((i+1)); r=$(curl -sk -m 90 -w ' %{http_code}' --resolve ${SITE}:443:127.0.0.1 https://${SITE}/add/$i); echo "$i $r" | tr '\\n' ' '; echo; sleep 0.1; done`,
    ]);
    let rest = '';
    c.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop(); // (not complete yet)
      for (const line of lines) {
        const [n, body, code] = line.trim().split(' ');
        if (code === '200' && body === n) {
          confirmed.add(Number(n));
          if (last) slowest = Math.max(slowest, Date.now() - last);
          last = Date.now();
        } else errors.push(`${s === MAIN ? 'main' : 'second'}: ${line.trim().slice(0, 120)}`);
      }
    });
    c.on('close', () => !stop && setTimeout(loop, 1000));
    writers.push(() => ((stop = true), c.kill()));
  };
  loop();
}
/** What was confirmed until now has to be in the database that runs on `s`. */
function nothingLost(s, when) {
  const mine = [...confirmed];
  const there = new Set(sql(s, 'SELECT n FROM notes').split('\n').map(Number));
  const gone = mine.filter((n) => !there.has(n));
  check(`nothing is lost ${when} (${mine.length} confirmed)`, mine.length > 0 && !gone.length, gone.join(' '));
}
async function writesGoOn(what, seconds) {
  const from = confirmed.size;
  await until(what, seconds, () => confirmed.size > from + 5);
}

// ---- never two databases that take writes ----
const seen = { both: 0, looks: 0 };
const watchers = [];
function watch() {
  const state = new Map();
  for (const s of [MAIN, SECOND]) {
    let stop = false;
    const loop = () => {
      const c = spawn('docker', [
        'exec',
        s,
        'sh',
        '-c',
        `while :; do echo "$(date +%s) $(docker exec ${DB} psql -U app -d app -Atc 'SELECT pg_is_in_recovery()' 2>/dev/null)"; sleep 0.5; done`,
      ]);
      c.stdout.on('data', (d) => {
        for (const line of String(d).trim().split('\n')) {
          const [at, copy] = line.split(' ');
          state.set(s, { at: Number(at), live: copy === 'f' });
          const [a, b] = [state.get(MAIN), state.get(SECOND)];
          seen.looks++;
          if (a?.live && b?.live && Math.abs(a.at - b.at) <= 1) seen.both++;
        }
      });
      c.on('close', () => {
        state.delete(s);
        if (!stop) setTimeout(loop, 500);
      });
      watchers.push(() => ((stop = true), c.kill()));
    };
    loop();
  }
}

async function main() {
  const { second } = await t2.setUp();
  const names = (await must('GET', '/servers')).main.name;

  step('an app with a database on the main server');
  await must('POST', '/services', { template: 'postgres', name: 'Notes DB', slug: 'notes-db' });
  await until('the database', 300, async () => (await must('GET', '/services/notes-db')).service.status === 'running');
  await must('POST', '/apps', { name: 'Notes', slug: 'notes', domain: SITE, services: ['notes-db'] });
  const src = path.join(work, 'app');
  fs.mkdirSync(src, { recursive: true });
  for (const [name, text] of Object.entries(FILES)) fs.writeFileSync(path.join(src, name), text);
  await must(
    'PUT',
    '/apps/notes/source/archive?deploy=1',
    undefined,
    execFileSync('tar', ['czf', '-', '-C', src, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } }),
  );
  await sleep(1000);
  const d = await until('the deploy', 600, async () => {
    const x = (await must('GET', '/apps/notes')).deployments[0];
    return ['live', 'failed', 'error', 'cancelled'].includes(x?.status) && x;
  });
  check('deployed', d.status === 'live', JSON.stringify(d));
  await until('its address', 60, () => visit(MAIN).endsWith(' 200'));
  // Something to copy.
  sql(MAIN, 'CREATE TABLE filler AS SELECT i, md5(i::text) FROM generate_series(1, 300000) i');

  step('pairing and protecting');
  await freshCode();
  await must('POST', '/failover/pairs', {
    a: 'main',
    b: 'second',
    hostA: 'panel.fodata.test',
    hostB: 'second.fodata.test',
  });
  const before = await must('GET', '/apps/notes/failover');
  check('the database moves along', before.together.join() === 'Notes DB' && !before.obstacle, JSON.stringify(before));
  await must('PUT', '/apps/notes/failover', {});
  watch();
  await ready(names);
  check('the copy has the data', sql(SECOND, 'SELECT count(*) FROM filler') === '300000');
  check(
    'and takes no writes',
    tryOn(SECOND, 'docker', 'exec', DB, 'psql', '-U', 'app', '-c', 'CREATE TABLE x()').includes('read-only'),
  );
  check(
    'the database cannot be stopped by hand',
    (await api('POST', '/services/notes-db/actions/stop')).code === 'FAILOVER_SERVICE_PROTECTED',
  );

  step('a planned switch and back, while both servers get writes');
  [MAIN, SECOND].forEach(write);
  await writesGoOn('writes', 60);
  let t = errors.length;
  await must('POST', '/apps/notes/failover/switch', {});
  await ready('second');
  check('it runs on the second server', running(SECOND) && !running(MAIN));
  await writesGoOn('writes there', 60);
  nothingLost(SECOND, 'by the switch');
  await must('POST', '/apps/notes/failover/switch', {});
  await ready(names);
  await writesGoOn('writes at home', 60);
  nothingLost(MAIN, 'by the way back');
  console.log(`  longest time without a confirmed write: ${(slowest / 1000).toFixed(1)} s`);
  check('writers noticed nothing (at most a few)', errors.length - t <= 6, errors.slice(t).join(' | '));

  step('the copy cannot be reached');
  for (const s of [MAIN, SECOND]) on(s, 'iptables', '-I', 'INPUT', '-p', 'tcp', '--dport', '7443', '-j', 'DROP');
  await until('the panel to say so', 120, async () => (await view()).problems.includes('data-behind'));
  await writesGoOn('writes without the copy', 60);
  for (const s of [MAIN, SECOND]) on(s, 'iptables', '-D', 'INPUT', '-p', 'tcp', '--dport', '7443', '-j', 'DROP');
  await ready(names);
  await writesGoOn('writes with the copy', 60);
  nothingLost(SECOND, 'on the copy');

  step('the main server dies');
  docker('kill', MAIN);
  t = Date.now();
  await until('the second server to take over', 240, () => running(SECOND));
  console.log(`  it runs there after ${Math.round((Date.now() - t) / 1000)} s`);
  await writesGoOn('writes there', 90);
  console.log(`  and takes writes after ${Math.round((Date.now() - t) / 1000)} s`);
  nothingLost(SECOND, 'with the server');

  step('the main server comes back');
  docker('start', MAIN);
  await until('Docker on the main server', 120, () => !tryOn(MAIN, 'docker', 'info').startsWith('error'));
  t2.openPanel();
  await until('the panel', 180, async () => (await api('GET', '/apps').catch(() => ({}))).status === 200);
  await ready('second');
  const service = (await must('GET', '/services/notes-db')).service;
  check('the panel followed, the database too', service.server === second, JSON.stringify(service));
  await sleep(3000);
  nothingLost(MAIN, 'on the old database, now a copy');

  step('the second server is cut off, but lives');
  docker('network', 'disconnect', NET, SECOND);
  t = Date.now();
  await until('it to stop by itself', 120, () => !running(SECOND));
  await until('the main server to take over', 180, () => running(MAIN));
  console.log(`  runs on the main server after ${Math.round((Date.now() - t) / 1000)} s`);
  await writesGoOn('writes there', 90);
  nothingLost(MAIN, 'by the cut');
  docker('network', 'connect', '--alias', 'second.fodata.test', NET, SECOND);
  await ready(names);
  nothingLost(MAIN, 'after all');

  step('ending it');
  writers.forEach((stop) => stop());
  await sleep(1000);
  await must('DELETE', '/apps/notes/failover');
  watchers.forEach((stop) => stop());
  await until('the copy to go', 120, () => tryOn(SECOND, 'docker', 'ps', '-aq', '--filter', `name=${DB}`) === '');
  check('with its data', tryOn(SECOND, 'docker', 'volume', 'ls', '-q', '--filter', 'name=notes-db') === '');
  await until('the app', 60, () => visit(MAIN, '/count').endsWith(' 200'));
  nothingLost(MAIN, 'at the end');
  const rule = on(MAIN, 'docker', 'inspect', '-f', '{{.HostConfig.RestartPolicy.Name}}', DB);
  const left = sql(MAIN, `SELECT count(*) FROM pg_roles WHERE rolname = 'hangar_failover'`);
  const waits = sql(MAIN, 'SHOW synchronous_standby_names');
  check('an ordinary database again', `${rule} ${left} ${waits}` === 'unless-stopped 0 ', `${rule} ${left} ${waits}`);
  await must('POST', '/services/notes-db/actions/restart');
  await until(
    'a restart by hand',
    90,
    async () => (await must('GET', '/services/notes-db')).service.status === 'running',
  );

  console.log(`  looked ${seen.looks} times; ${confirmed.size} writes confirmed, ${errors.length} with an error`);
  check('never two databases that take writes', seen.looks > 500 && seen.both === 0, `${seen.both} of ${seen.looks}`);
}

await t2.run(main, {
  logs: [
    [MAIN, 'hangar-guard'],
    [SECOND, 'hangar-guard'],
  ],
});
