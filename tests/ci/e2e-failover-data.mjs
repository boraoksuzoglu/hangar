// Failover of an app with its PostgreSQL database between two real servers.
// Writers on both servers note down every number the app has confirmed: after
// each switch, crash and cut, every one of them has to be in the database.
//
//   node tests/ci/e2e-failover-data.mjs [--keep]
//
// Both servers are containers (two-servers.mjs), removed at the end (--keep
// leaves them). The committed state (HEAD) is tested. Needs: Docker, Node 24,
// ~7 GB disk. Takes about 20 minutes: the waiting times are the real ones.

import { notesApp } from './notes-app.mjs';
import { twoServers } from './two-servers.mjs';

const t2 = twoServers('fodata');
const { NET, MAIN, SECOND, step, check, sleep, docker, on, tryOn, until, api, must } = t2;
const app = notesApp(t2, 'fodata');
const { DB, visit, running, sql, view, ready, watch, unwatch, seen } = app;
const { write, quiet, writesGoOn, nothingLost, confirmed, errors } = app;

async function main() {
  const { second } = await t2.setUp();
  const names = (await must('GET', '/servers')).main.name;

  await app.deploy();

  step('pairing and protecting');
  await app.pair();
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
  console.log(`  longest time without a confirmed write: ${app.gap()} s`);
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
  quiet();
  await sleep(1000);
  await must('DELETE', '/apps/notes/failover');
  unwatch();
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
