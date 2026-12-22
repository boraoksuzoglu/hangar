// Failover of Hangar itself, between two real servers: the panel moves on
// purpose and back, its server is killed and comes back, and all the while it
// is used: the same session, apps on both servers, a deploy, a backup.
//
//   node tests/ci/e2e-failover-panel.mjs [--keep]
//
// Both servers are containers (two-servers.mjs), removed at the end (--keep
// leaves them). The committed state (HEAD) is tested. Needs: Docker, Node 24,
// ~6 GB disk. Takes about 15 minutes: the waiting times are the real ones.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { twoServers } from './two-servers.mjs';

const t2 = twoServers('fopan');
const { MAIN, SECOND, work, step, check, sleep, docker, on, tryOn, long, until, api, must, freshCode } = t2;
const CORE = 'hangar-core-1';
const SITES = { one: 'one.fopan.test', two: 'two.fopan.test' }; // on the main server, on the second one

const running = (s) => tryOn(s, 'docker', 'ps', '-q', '--filter', `name=^${CORE}$`).replace(/^error.*/s, '') !== '';
const visit = (s, site) =>
  tryOn(
    s,
    'curl',
    ...['-sk', '-m', '20', '-w', ' %{http_code}', '--resolve', `${site}:443:127.0.0.1`, `https://${site}/`],
  );
const view = async () => (await must('GET', '/failover/panel')).group;
const ready = (where, seconds = 420) =>
  until(`the copy of the panel to be complete (on ${where})`, seconds, async () => {
    const g = await view().catch(() => null);
    return g?.server === where && g.state === 'ready' && !g.problems.some((p) => p !== 'dns-by-hand') && g;
  }).catch(async (e) => {
    throw new Error(`${e.message}: ${JSON.stringify(await view().catch((x) => x.message))}`);
  });
const answers = (s, seconds) =>
  until(`the panel on ${s}`, seconds, async () => {
    t2.openPanel(s);
    return (await api('GET', '/apps').catch(() => ({}))).status === 200;
  });
const schema = (s) =>
  tryOn(s, 'docker', 'inspect', '-f', '{{.HostConfig.RestartPolicy.Name}} {{.State.Running}}', CORE);

/** A new version of an app, sent through the panel. */
async function deploy(slug, text) {
  const src = path.join(work, slug);
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'index.html'), text);
  const tgz = execFileSync('tar', ['czf', '-', '-C', src, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  await must('PUT', `/apps/${slug}/source/archive?deploy=1`, undefined, tgz);
  await sleep(1000);
  const d = await until(`the deploy of ${slug}`, 300, async () => {
    const x = (await must('GET', `/apps/${slug}`)).deployments[0];
    return ['live', 'failed', 'error', 'cancelled'].includes(x?.status) && x;
  });
  const [s, site] = [slug === 'one' ? MAIN : SECOND, SITES[slug]];
  await until(`${site} to answer`, 60, () => visit(s, site) === `${text} 200`).catch(() => {});
  check(`${slug} runs its new version: ${text}`, visit(s, site) === `${text} 200`, `${d.status} ${visit(s, site)}`);
}

// ---- never both ----
const seen = { looks: 0, both: 0 };
const stops = [];
function watch() {
  const state = new Map();
  for (const s of [MAIN, SECOND]) {
    let stop = false;
    const loop = () => {
      const c = spawn('docker', [
        ...['exec', s, 'sh', '-c'],
        `while :; do echo "$(date +%s) $(docker ps -q --filter name=^${CORE}$ | wc -l)"; sleep 0.5; done`,
      ]);
      c.stdout.on('data', (d) => {
        for (const line of String(d).trim().split('\n')) {
          const [at, n] = line.trim().split(/\s+/).map(Number);
          state.set(s, { at, n });
          const [a, b] = [state.get(MAIN), state.get(SECOND)];
          seen.looks++;
          if (a?.n && b?.n && Math.abs(a.at - b.at) <= 1) seen.both++;
        }
      });
      c.on('close', () => {
        state.delete(s);
        if (!stop) setTimeout(loop, 500);
      });
      stops.push(() => ((stop = true), c.kill()));
    };
    loop();
  }
}
const label = async (slug, name) => must('PATCH', `/apps/${slug}`, { name });
const nameOf = async (slug) => (await must('GET', `/apps/${slug}`)).app.name;

async function main() {
  await t2.setUp();
  const home = (await must('GET', '/servers')).main.name;

  step('an app on each server');
  for (const [slug, server] of [
    ['one', undefined],
    ['two', 'second'],
  ])
    await must('POST', '/apps', { name: slug, slug, domain: SITES[slug], ...(server ? { server } : {}) });
  await deploy('one', 'one-1');
  await deploy('two', 'two-1');

  step('pairing and protecting');
  await freshCode();
  await must('POST', '/failover/pairs', {
    a: 'main',
    b: 'second',
    hostA: 'panel.fopan.test',
    hostB: 'second.fopan.test',
  });
  const before = await must('GET', '/failover/panel');
  check('the panel can be protected', before.paired && !before.obstacle, JSON.stringify(before));
  await must('PUT', '/failover/panel', {});
  watch();
  await ready(home);
  check('it runs here only', running(MAIN) && !running(SECOND));
  check('Docker does not start it by itself', schema(MAIN) === 'no true' && schema(SECOND) === 'no false');
  const secret = '/opt/hangar/failover/core.env';
  check('its settings there are closed', on(SECOND, 'stat', '-c', '%a %u', secret) === '600 0');

  step('./hangar while it is protected');
  await long(MAIN, 'restart', 'cd /opt/hangar/src && ./hangar restart');
  await answers(MAIN, 60);
  await long(MAIN, 'up', 'cd /opt/hangar/src && HANGAR_YES=1 ./hangar up');
  await answers(MAIN, 60);
  check('it still runs here only', running(MAIN) && !running(SECOND) && schema(MAIN) === 'no true', schema(MAIN));
  await ready(home);

  step('a planned switch');
  await label('one', 'Renamed just before');
  await must('POST', '/failover/panel/switch', {});
  await until('the panel on the second server', 120, () => running(SECOND));
  await answers(SECOND, 60);
  check('the same session goes on, with the last change', (await nameOf('one')) === 'Renamed just before');
  check('nothing of it runs at home', !running(MAIN));
  await until('the main server to connect', 60, async () => !!(await must('GET', '/servers')).main.host);
  await deploy('one', 'one-2');
  await deploy('two', 'two-2');
  await ready('second');
  const g = await view();
  check('written down as planned', g.moves[0].planned === true && !g.atHome, JSON.stringify(g.moves));
  t2.openPanel(MAIN);
  check('it is reached through the main server too', (await api('GET', '/apps')).status === 200);
  t2.openPanel(SECOND);
  await freshCode();
  for (const [what, r] of [
    ['updated', await api('POST', '/system/update', {})],
    ['left without failover', await api('DELETE', '/failover/panel')],
  ])
    check(`Hangar cannot be ${what} from there`, r.code === 'FAILOVER_PANEL_AWAY', JSON.stringify(r));
  await must('POST', '/backups/run-nightly', {});
  const saved = await until('the backup of Hangar', 240, async () => {
    const h = (await must('GET', '/backup-settings')).hangar;
    return h && h.status !== 'running' && h;
  });
  check('a backup from there', saved.status === 'ok', JSON.stringify(saved));

  step('./hangar on the main server while the panel is away');
  await long(MAIN, 'up-away', 'cd /opt/hangar/src && HANGAR_YES=1 ./hangar up');
  await sleep(5000);
  check('it does not start here', !running(MAIN) && running(SECOND));
  await ready('second');

  step('and back');
  await label('one', 'Renamed over there');
  await must('POST', '/failover/panel/switch', {});
  await until('the panel at home', 120, () => running(MAIN));
  await answers(MAIN, 60);
  check('with the last change', (await nameOf('one')) === 'Renamed over there');
  await ready(home);

  step('the main server dies');
  await label('two', 'Renamed before the crash');
  await sleep(20_000);
  docker('kill', MAIN);
  const died = Date.now();
  await until('the second server to take over', 300, () => running(SECOND));
  await answers(SECOND, 60);
  console.log(`  answers after ${Math.round((Date.now() - died) / 1000)} s`);
  check('the same session, and what was changed', (await nameOf('two')) === 'Renamed before the crash');
  await deploy('two', 'two-3');
  check('an app there never stopped', visit(SECOND, SITES.two) === 'two-3 200');
  const s = await must('GET', '/servers');
  check('the main server is shown as lost', !s.main.host && s.servers[0].online, JSON.stringify(s).slice(0, 300));
  await must('POST', '/backups/run-nightly', {});
  await sleep(3000);
  const alone = await until('a backup without the main server', 240, async () => {
    const h = (await must('GET', '/backup-settings')).hangar;
    return h && h.status !== 'running' && h.started_at !== saved.started_at && h;
  });
  check('a backup without the main server', alone.status !== 'error', JSON.stringify(alone));

  step('the main server comes back');
  docker('start', MAIN);
  await until('Docker on the main server', 120, () => !tryOn(MAIN, 'docker', 'info').startsWith('error'));
  await until('it to connect', 240, async () => !!(await must('GET', '/servers')).main.host);
  await ready('second');
  check('it stands by', !running(MAIN) && running(SECOND));
  check('written down as a takeover', (await view()).moves[0].planned === false);
  await deploy('one', 'one-3');
  await must('POST', '/failover/panel/switch', {});
  await until('the panel at home', 120, () => running(MAIN));
  await answers(MAIN, 60);
  await ready(home);
  check('everything done there is here', (await must('GET', '/apps/two')).deployments.length === 3);

  step('ending it');
  await must('DELETE', '/failover/panel');
  await until('the copy to go, with its data', 120, () => {
    const left = tryOn(SECOND, 'sh', '-c', `docker ps -aq --filter name=^${CORE}$; ls /opt/hangar/data/*.db ${secret}`);
    return !/\.db\b|^[0-9a-f]{12}$/m.test(left.replace(/^.*No such file.*$/gm, '')) && !left.includes(`\n${secret}\n`);
  });
  check('an ordinary panel again', schema(MAIN) === 'unless-stopped true', schema(MAIN));
  await long(MAIN, 'restart-2', 'cd /opt/hangar/src && ./hangar restart');
  await answers(MAIN, 60);
  stops.forEach((stop) => stop());
  check('never on both servers', seen.looks > 500 && !seen.both, `${seen.both} of ${seen.looks}`);
}

await t2.run(main, {
  logs: [
    [MAIN, 'hangar-guard'],
    [SECOND, 'hangar-guard'],
    [SECOND, CORE],
  ],
});
