// What else happens to servers: a slow line that loses packets, a guard that
// is killed, a reboot, a frozen machine, a full disk. An app with a larger
// database takes writes all the while; none that was confirmed may be missing
// afterwards.
//
//   node tests/ci/e2e-failover-faults.mjs [--random [--seed=7]] [--keep]
//
// --random: failures in any order for half an hour instead, often two at once.
//
// Both servers are containers (two-servers.mjs), removed at the end (--keep
// leaves them). The committed state (HEAD) is tested. Needs: Docker, Node 24,
// the kernel module sch_netem, ~10 GB disk. Takes about 45 minutes.

import { notesApp } from './notes-app.mjs';
import { twoServers } from './two-servers.mjs';

const RANDOM = process.argv.includes('--random');
const NAME = RANDOM ? 'forand' : 'fofault';
const t2 = twoServers(NAME);
const { MAIN, SECOND, step, check, sleep, docker, on, tryOn, until, api, must } = t2;
const app = notesApp(t2, NAME);
const { DB, running, sql, view, writesGoOn, nothingLost, gap, seen } = app;

let home = '';
const serverOf = (name) => (name === home ? MAIN : SECOND);
const other = (s) => (s === MAIN ? SECOND : MAIN);
const nameOf = (s) => (s === MAIN ? home : 'second');
const ready = (s, seconds) => app.ready(nameOf(s), seconds);
const moves = async () => (await view()).moves.length;
const boxOf = (s) => tryOn(s, 'docker', 'ps', '-q', '--no-trunc', '--filter', 'label=hangar.app=notes');
/** After its server was away. */
const panelBack = () =>
  until('the panel', 240, async () => {
    if (tryOn(MAIN, 'docker', 'info').startsWith('error')) return false;
    t2.openPanel();
    return (await api('GET', '/apps').catch(() => ({}))).status === 200;
  });
async function change(to) {
  await must('POST', '/apps/notes/failover/switch', {});
  await ready(to);
}

async function faults() {
  step('a slow line that loses packets');
  for (const s of [MAIN, SECOND]) {
    on(s, 'apk', 'add', '--no-cache', '-q', 'iproute2-tc');
    on(s, 'tc', 'qdisc', 'add', 'dev', 'eth0', 'root', 'netem', 'delay', '40ms', '10ms', 'loss', '0.5%');
  }
  gap();
  await sleep(60_000);
  await ready(MAIN);
  const slowest = gap();
  check('the copy keeps up', (await moves()) === 0 && slowest < 8, `${slowest} s for a write`);
  // More at once than fits through it for minutes.
  sql(MAIN, 'CREATE TABLE much AS SELECT i, md5(i::text) FROM generate_series(1, 2500000) i');
  await sleep(45_000);
  const held = gap();
  check('much at once does not hold up the others for long', held < 25, `${held} s`);
  const refused = await api('POST', '/apps/notes/failover/switch', {});
  check('no switch while the copy is behind', refused.status === 409, JSON.stringify(refused));
  check('and the app went on', gap() < 5 && running(MAIN));
  sql(MAIN, 'DROP TABLE much');
  await ready(MAIN, 900);
  await change(SECOND);
  await writesGoOn('writes there', 90);
  nothingLost(SECOND, 'by a switch over it');
  await change(MAIN);
  await writesGoOn('writes at home', 90);
  nothingLost(MAIN, 'by the way back');
  for (const s of [MAIN, SECOND]) on(s, 'tc', 'qdisc', 'del', 'dev', 'eth0', 'root');

  step('a guard is killed');
  for (const s of [SECOND, MAIN]) {
    const box = boxOf(MAIN);
    const before = await moves();
    on(s, 'docker', 'kill', 'hangar-guard');
    await until('a new one', 100, () => tryOn(s, 'docker', 'ps', '-q', '--filter', 'name=^hangar-guard$') !== '');
    await ready(MAIN);
    check(`on the ${nameOf(s)} server: nothing else changes`, boxOf(MAIN) === box && (await moves()) === before);
    await writesGoOn('writes', 60);
  }
  nothingLost(MAIN, 'by it');

  step('a reboot');
  const before = await moves();
  docker('restart', '-t', '10', MAIN);
  await panelBack();
  await ready(MAIN);
  check('is over before the other server takes over', (await moves()) === before && !running(SECOND));
  await writesGoOn('writes', 60);
  nothingLost(MAIN, 'by it');

  step('the main server freezes for minutes');
  const both = seen.both;
  docker('pause', MAIN);
  await until('the second server to take over', 260, () => running(SECOND));
  await writesGoOn('writes there', 90);
  await sleep(20_000);
  docker('unpause', MAIN);
  await until('the old one to be ended', 15, () => !running(MAIN));
  await sleep(3000);
  // It wakes up in the middle of its work. What its database confirms then is
  // nothing: the copy it waits for is gone.
  check('at once', seen.both - both <= 12, `${seen.both - both} looks`);
  seen.both = both;
  await panelBack();
  await ready(SECOND);
  nothingLost(SECOND, 'by it');
  nothingLost(MAIN, 'on the old database, now a copy');
  await change(MAIN);

  step('the disk of the standby server is full');
  const fill = () => tryOn(SECOND, 'sh', '-c', 'fallocate -l 100G /disk/fill; cat /dev/zero > /disk/fill2; sync');
  const free = () => on(SECOND, 'rm', '-f', '/disk/fill', '/disk/fill2');
  const full = () => on(SECOND, 'sh', '-c', "df -m /disk | awk 'NR==2 {print $4}'");
  fill();
  console.log(`  ${full()} MB left`);
  const box = boxOf(MAIN);
  // Enough to need room there.
  sql(MAIN, 'CREATE TABLE more AS SELECT i, md5(i::text) FROM generate_series(1, 2000000) i');
  await until('the panel to say so', 180, async () => (await view()).problems.includes('data-behind'));
  await writesGoOn('writes without the copy', 60);
  check('the app goes on', boxOf(MAIN) === box);
  free();
  await ready(MAIN);
  nothingLost(SECOND, 'on the copy');

  step('the disk of the server that runs it is full');
  await change(SECOND);
  await writesGoOn('writes there', 60);
  const there = boxOf(SECOND);
  const count = await moves();
  fill();
  console.log(`  ${full()} MB left`);
  await sleep(200_000); // longer than anything the guard and its watcher wait for
  check('the app is not ended for it', boxOf(SECOND) === there && there !== '');
  check('and the other server does not start it', !running(MAIN));
  free();
  await writesGoOn('writes again', 180);
  await ready(SECOND);
  check('it is still there', (await moves()) === count);
  nothingLost(SECOND, 'by it');
  await change(MAIN);
}

function dice(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function random() {
  const seed = Number(/--seed=(\d+)/.exec(process.argv.join(' '))?.[1] ?? Math.floor(Math.random() * 1e6));
  step(`failures in any order (--seed=${seed})`);
  const rand = dice(seed);
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const drop = (s, how, ...rule) => tryOn(s, 'iptables', how, ...rule, '-j', 'DROP');
  const LINK = ['INPUT', '-p', 'tcp', '--dport', '7443'];
  // Each breaks something and returns how it ends.
  const kinds = {
    die: (s) => (docker('kill', s), () => docker('start', s)),
    freeze: (s) => (docker('pause', s), () => docker('unpause', s)),
    'cut off': (s) => {
      drop(s, '-I', 'INPUT', '-i', 'eth0');
      drop(s, '-I', 'OUTPUT', '-o', 'eth0');
      return () => (drop(s, '-D', 'INPUT', '-i', 'eth0'), drop(s, '-D', 'OUTPUT', '-o', 'eth0'));
    },
    'no link': (s) => (drop(s, '-I', ...LINK), () => drop(s, '-D', ...LINK)),
    'guard killed': (s) => (tryOn(s, 'docker', 'kill', 'hangar-guard'), () => {}),
  };
  const end = Date.now() + 30 * 60_000;
  for (let round = 1; Date.now() < end; round++) {
    const both = seen.both;
    let froze = false;
    const ends = [];
    const broken = new Set();
    for (const last = rand() < 0.4 ? 2 : 1; ends.length < last;) {
      const s = pick([MAIN, SECOND].filter((x) => !broken.has(x)));
      const kind = pick(Object.keys(kinds));
      const ms = Math.round(5_000 + rand() ** 2 * 230_000);
      console.log(`  ${round}: ${kind}, ${nameOf(s)}, ${Math.round(ms / 1000)} s`);
      broken.add(s);
      froze ||= kind === 'freeze';
      const mend = kinds[kind](s);
      ends.push(sleep(ms).then(mend));
      await sleep(rand() * 40_000);
    }
    await Promise.all(ends);
    await panelBack();
    const g = await until('everything to be well again', 420, async () => {
      const v = await view().catch(() => null);
      return v?.state === 'ready' && v.data === 'complete' && !v.problems.some((p) => p !== 'dns-by-hand') && v;
    });
    const s = serverOf(g.server);
    if (froze) {
      check('a server that wakes up ends the old one at once', seen.both - both <= 12, `${seen.both - both} looks`);
      seen.both = both;
    }
    check('it runs on one server', running(s) && !running(other(s)));
    await writesGoOn('writes', 90);
    nothingLost(s, `in round ${round}, runs on ${nameOf(s)}`);
    if (rand() < 0.3) await change(other(s));
  }
}

async function main() {
  await t2.setUp({ disk: RANDOM ? undefined : '14G' });
  home = (await must('GET', '/servers')).main.name;
  await app.deploy(RANDOM ? 300_000 : 10_000_000);

  step('pairing and protecting');
  await app.pair();
  await must('PUT', '/apps/notes/failover', {});
  app.watch();
  const t = Date.now();
  await ready(MAIN);
  const size = sql(MAIN, 'SELECT pg_size_pretty(pg_database_size(current_database()))');
  console.log(`  the copy (${size}) took ${Math.round((Date.now() - t) / 1000)} s`);
  await until('the copy to be tried', 180, async () => (await view()).rehearsedAt);
  check(
    'and nothing of that is left',
    tryOn(SECOND, 'docker', 'ps', '-aq', '--filter', 'label=hangar.rehearsal') === '',
  );
  [MAIN, SECOND].forEach(app.write);
  await writesGoOn('writes', 60);

  await (RANDOM ? random() : faults());

  app.quiet();
  await sleep(1000);
  const s = serverOf((await view()).server);
  nothingLost(s, 'in the end');
  const live = [MAIN, SECOND].filter(
    (x) =>
      tryOn(x, 'docker', 'exec', DB, 'psql', '-U', 'app', '-d', 'app', '-Atc', 'SELECT pg_is_in_recovery()') === 'f',
  );
  check('one database takes writes', live.join() === s, live.join());
  app.unwatch();
  console.log(
    `  looked ${seen.looks} times; ${app.confirmed.size} writes confirmed, ${app.errors.length} with an error`,
  );
  check('never two databases that take writes', seen.looks > 500 && seen.both === 0, `${seen.both} of ${seen.looks}`);
}

await t2.run(main, {
  logs: [
    [MAIN, 'hangar-guard'],
    [SECOND, 'hangar-guard'],
  ],
});
