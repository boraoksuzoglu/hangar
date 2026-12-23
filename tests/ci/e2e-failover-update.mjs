// An update of Hangar while failover protects an app, its database and the
// panel: from the last release to this version, the way an admin does it.
// The second server follows later, so for a while two versions work together;
// in that time the app is switched, and its server dies.
//
//   node tests/ci/e2e-failover-update.mjs [--keep]
//
// Both servers are containers (two-servers.mjs), removed at the end (--keep
// leaves them). The committed state (HEAD) is what they are updated to; the
// tags have to be there. Needs: Docker, Node 24, ~8 GB disk. Takes about 25
// minutes: the waiting times are the real ones.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { notesApp } from './notes-app.mjs';
import { twoServers } from './two-servers.mjs';

const t2 = twoServers('foupd');
const { SRC, work, MAIN, SECOND, step, check, sleep, docker, on, tryOn, long, until, api, must } = t2;
const app = notesApp(t2, 'foupd');
const { DB, running, ready, writesGoOn, nothingLost, gap } = app;

const git = (...args) => execFileSync('git', ['-C', SRC, ...args], { encoding: 'utf8' }).trim();
const HEAD = git('rev-parse', 'HEAD');
// In a release run HEAD has the newest tag itself.
const BEFORE = git('describe', '--tags', '--abbrev=0', '--match', 'v*', 'HEAD^');

const commitOf = (s, box) =>
  /HANGAR_BUILD_COMMIT=(\w+)/.exec(tryOn(s, 'docker', 'inspect', '-f', '{{json .Config.Env}}', box))?.[1] ?? '';
/** The guard runs the image of the agent beside it. */
const updated = (s) => {
  const image = (box) => tryOn(s, 'docker', 'inspect', '-f', '{{.Image}}', box);
  return commitOf(s, 'hangar-agent-1') === HEAD && image('hangar-guard') === image('hangar-agent-1');
};
const panelReady = (where) =>
  until(`the copy of the panel (on ${where})`, 300, async () => {
    const g = (await must('GET', '/failover/panel').catch(() => null))?.group;
    return g?.server === where && g.state === 'ready' && !g.problems.some((p) => p !== 'dns-by-hand');
  });
const linked = () =>
  until('both guards to see each other', 120, async () =>
    (await must('GET', '/failover')).pairs[0].servers.every((s) => s.working && s.linked),
  );
const startedAt = (s, box) => on(s, 'docker', 'inspect', '-f', '{{.State.StartedAt}}', box);

async function main() {
  console.log(`from ${BEFORE} to ${HEAD.slice(0, 7)}`);
  step('the decisions of the two versions together, in simulated time');
  const old = path.join(work, 'guard.ts');
  fs.writeFileSync(old, git('show', `${BEFORE}:apps/agent/src/failover/guard.ts`));
  execFileSync('node', ['--test', '--test-name-pattern=whatever fails', 'test/failover/guard.test.ts'], {
    cwd: path.join(SRC, 'apps/agent'),
    env: { ...process.env, FAILOVER_OLD: old, FAILOVER_SEEDS: '300' },
    stdio: 'inherit',
  });

  const { second } = await t2.setUp({ ref: BEFORE });
  const home = (await must('GET', '/servers')).main.name;
  await app.deploy();

  step('pairing and protecting');
  await app.pair();
  await must('PUT', '/apps/notes/failover', {});
  await must('PUT', '/failover/panel', {});
  app.watch();
  await ready(home);
  await panelReady(home);
  [MAIN, SECOND].forEach(app.write);
  await writesGoOn('writes', 60);

  step('the main server is updated, the second one cannot follow yet');
  // What an update that hangs looks like: it is asked again after an hour.
  const image = on(SECOND, 'docker', 'inspect', '-f', '{{.Image}}', 'hangar-agent-1');
  on(SECOND, 'docker', 'run', '-d', '--name', 'hangar-updater', '--entrypoint', 'sleep', image, '86400');
  const was = [startedAt(MAIN, DB), on(MAIN, 'docker', 'ps', '-q', '--filter', 'label=hangar.app=notes')];
  gap();
  await long(MAIN, 'update', `cd /opt/hangar/src && git checkout -q ${HEAD} && HANGAR_YES=1 ./hangar update`);
  await until('the panel', 120, async () => (await api('GET', '/apps').catch(() => ({}))).status === 200);
  await until('the new guard', 120, () => updated(MAIN));
  check('the second one still has the old version', commitOf(SECOND, 'hangar-agent-1') !== HEAD);
  await linked();
  await ready(home);
  await writesGoOn('writes', 60);
  const wait = gap();
  console.log(`  longest time without a confirmed write: ${wait} s`);
  check('the app and its database were not touched', running(MAIN) && !running(SECOND) && wait < 45, `${wait} s`);
  check(
    'and not started again',
    was.join() === [startedAt(MAIN, DB), on(MAIN, 'docker', 'ps', '-q', '--filter', 'label=hangar.app=notes')].join(),
  );
  nothingLost(MAIN, 'by the update');

  step('two versions: a planned switch and back');
  await must('POST', '/apps/notes/failover/switch', {});
  await ready('second');
  await writesGoOn('writes there', 60);
  nothingLost(SECOND, 'by the switch to the older version');
  await must('POST', '/apps/notes/failover/switch', {});
  await ready(home);
  await writesGoOn('writes at home', 60);
  nothingLost(MAIN, 'by the way back');

  step('two versions: the main server dies');
  await must('DELETE', '/failover/panel'); // e2e-failover-panel.mjs
  docker('kill', MAIN);
  await until('the older one to take over', 240, () => running(SECOND));
  await writesGoOn('writes there', 90);
  nothingLost(SECOND, 'with the server');
  docker('start', MAIN);
  await until('Docker on the main server', 120, () => !tryOn(MAIN, 'docker', 'info').startsWith('error'));
  t2.openPanel();
  await until('the panel', 180, async () => (await api('GET', '/apps').catch(() => ({}))).status === 200);
  await ready('second');
  nothingLost(MAIN, 'on the old database, now a copy');

  step('the second server is updated while it runs the app');
  on(SECOND, 'docker', 'rm', '-f', 'hangar-updater');
  gap();
  await until('it to take the update', 90, async () => (await api('POST', `/servers/${second}/update`)).status === 200);
  await until('the new version there', 900, () => updated(SECOND));
  await linked();
  await ready('second');
  await writesGoOn('writes', 60);
  check('it went on meanwhile', running(SECOND) && !running(MAIN), `${gap()} s without a write`);
  nothingLost(SECOND, 'by its update');

  step('both new: back home');
  await must('POST', '/apps/notes/failover/switch', {});
  await ready(home);
  await writesGoOn('writes at home', 60);
  app.quiet();
  await sleep(1000);
  nothingLost(MAIN, 'in the end');
  app.unwatch();
  const { looks, both } = app.seen;
  console.log(`  looked ${looks} times; ${app.confirmed.size} writes confirmed, ${app.errors.length} with an error`);
  check('never two databases that take writes', looks > 500 && both === 0, `${both} of ${looks}`);
}

await t2.run(main, {
  logs: [
    [MAIN, 'hangar-guard'],
    [SECOND, 'hangar-guard'],
  ],
});
