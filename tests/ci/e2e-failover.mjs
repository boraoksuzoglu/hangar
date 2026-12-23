// Failover between two real servers: a planned switch and back under load, a
// server that dies, one that is cut off, a storage outage. All the while both
// are watched: the app must never run on both.
//
//   node tests/ci/e2e-failover.mjs [--keep]
//
// Both servers are containers (two-servers.mjs), removed at the end (--keep
// leaves them, to look around). The committed state (HEAD) is tested. Needs:
// Docker, Node 24, ~6 GB disk. Takes about 25 minutes: the waiting times of a
// takeover are the real ones.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { twoServers } from './two-servers.mjs';

const t2 = twoServers('failover');
const { NET, S3, MAIN, SECOND, work, step, check, sleep, docker, on, tryOn, until, api, must, freshCode } = t2;
const SITE = 'shop.failover.test';

const DOCKERFILE = `FROM node:24-alpine
WORKDIR /app
COPY server.js .
USER node
CMD ["node", "server.js"]
`;
const server = (version) => `require('http').createServer((req, res) => {
  setTimeout(() => res.end('${version} on ' + process.env.WHERE), 20);
}).listen(process.env.PORT || 3000);
`;
async function deploy(version) {
  const src = path.join(work, 'app');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'Dockerfile'), DOCKERFILE);
  fs.writeFileSync(path.join(src, 'server.js'), server(version));
  await must(
    'PUT',
    '/apps/shop/source/archive?deploy=1',
    undefined,
    execFileSync('tar', ['czf', '-', '-C', src, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } }),
  );
  await sleep(1000);
  return until(`the deploy of ${version}`, 600, async () => {
    const d = (await must('GET', '/apps/shop')).deployments[0];
    return ['live', 'failed', 'error', 'cancelled'].includes(d?.status) && d;
  });
}
const visit = (on) =>
  tryOn(
    on,
    'curl',
    ...['-sk', '-m', '70', '-w', ' %{http_code}', '--resolve', `${SITE}:443:127.0.0.1`, `https://${SITE}/`],
  );
const running = (s) => {
  const r = tryOn(s, 'docker', 'ps', '-q', '--filter', 'label=hangar.app=shop');
  return !r.startsWith('error') && r !== '';
};
const view = async () => (await must('GET', '/apps/shop/failover')).group;
const ready = (where) =>
  until(`the copy to be ready (app on ${where})`, 420, async () => {
    const g = await view().catch(() => null);
    return g?.server === where && g.state === 'ready' && !g.problems.some((p) => p !== 'dns-by-hand') && g;
  });

// When its containers ran, to the millisecond, as Docker on each server says
// (asked inside each server, so a cut network does not hide anything).
const ran = { [MAIN]: [], [SECOND]: [] };
const watchers = [];
function watch() {
  const only = '--filter label=hangar.app=shop';
  for (const s of [MAIN, SECOND]) {
    let stop = false;
    const loop = () => {
      const c = spawn('docker', [
        'exec',
        s,
        'sh',
        '-c',
        `t=$(date +%s); docker ps -q --no-trunc ${only} | xargs -r docker inspect -f '{{.State.StartedAt}} start {{.Id}}'
         exec docker events --since "$t" ${only} --filter event=start --filter event=die --format '{{.TimeNano}} {{.Action}} {{.Actor.ID}}'`,
      ]);
      createInterface({ input: c.stdout }).on('line', (line) => {
        const [time, what, id] = line.split(' ');
        const at = time.includes('T') ? Date.parse(time) : Number(time) / 1e6;
        const open = ran[s].find((x) => x.id === id && x.to === Infinity);
        if (what === 'start' && !open) ran[s].push({ id, from: at, to: Infinity });
        if (what === 'die' && open) open.to = at;
      });
      c.on('close', () => {
        if (!stop) setTimeout(loop, 500);
      });
      watchers.push(() => ((stop = true), c.kill()));
    };
    loop();
  }
}
/** Docker there can no longer say when they ended. */
function died(s) {
  for (const x of ran[s]) if (x.to === Infinity) x.to = Date.now();
}
const onBoth = () =>
  ran[MAIN].flatMap((a) =>
    ran[SECOND].map((b) => Math.min(a.to, b.to) - Math.max(a.from, b.from)).filter((ms) => ms > 0),
  );

/** Visitors at both servers while `fn` runs: how many got an error. */
async function underLoad(fn) {
  let on = true;
  const got = { ok: 0, bad: [] };
  const people = [MAIN, SECOND].flatMap((s) =>
    [0, 1, 2].map(
      () =>
        new Promise((done) => {
          const c = spawn('docker', [
            'exec',
            s,
            'sh',
            '-c',
            `while [ ! -e /tmp/enough ]; do curl -sk -m 70 -o /dev/null -w "%{http_code}\\n" --resolve ${SITE}:443:127.0.0.1 https://${SITE}/; sleep 0.1; done`,
          ]);
          c.stdout.on('data', (d) => {
            for (const code of String(d).trim().split('\n'))
              if (code === '200') got.ok++;
              else got.bad.push(`${s === MAIN ? 'main' : 'second'}:${code}`);
          });
          c.on('close', done);
          if (!on) c.kill();
        }),
    ),
  );
  try {
    await fn();
    await sleep(3000);
  } finally {
    on = false;
    for (const s of [MAIN, SECOND]) tryOn(s, 'touch', '/tmp/enough');
    await Promise.all(people);
    for (const s of [MAIN, SECOND]) tryOn(s, 'rm', '-f', '/tmp/enough');
  }
  return got;
}

async function main() {
  const { second } = await t2.setUp();
  const names = (await must('GET', '/servers')).main.name;

  step('an app on the main server');
  await must('POST', '/apps', { name: 'Shop', slug: 'shop', domain: SITE });
  await must('PUT', '/apps/shop/env', { values: { WHERE: 'here' } });
  const first = await deploy('v1');
  check('deployed', first.status === 'live', JSON.stringify(first));
  await until('its address', 60, () => visit(MAIN).endsWith(' 200'));

  step('pairing');
  check(
    'not before the servers are paired',
    (await api('PUT', '/apps/shop/failover', {})).code === 'FAILOVER_NOT_PAIRED',
  );
  await freshCode();
  const refused = await api('POST', '/failover/pairs', { a: 'main', b: 'main' });
  check('two different servers', refused.code === 'FAILOVER_SAME_SERVER', JSON.stringify(refused));
  t2.makeBucket('hangar-records');
  const pair = await must('POST', '/failover/pairs', {
    a: 'main',
    b: 'second',
    hostA: 'panel.failover.test',
    hostB: 'second.failover.test',
    // As with a locked backup bucket: the records go to one of their own.
    bucket: { bucket: 'hangar-records' },
  });
  check('the records are in their own bucket', pair.pairs[0].bucket === 'hangar-records');
  check(
    'both guards work',
    pair.pairs[0].servers.every((s) => s.working && s.linked),
    JSON.stringify(pair),
  );

  step('protecting the app');
  watch();
  await must('PUT', '/apps/shop/failover', {});
  let g = await ready(names);
  check('a copy is ready on the second server', g.standby === 'second', JSON.stringify(g));
  check('and does not run there', running(MAIN) && !running(SECOND));
  check('a visitor at the second server is passed on', visit(SECOND) === 'v1 on here 200', visit(SECOND));
  check(
    'it cannot be deleted or moved by hand',
    (await api('POST', '/apps/shop/move', { server: 'second' })).code === 'FAILOVER_PROTECTED',
  );

  step('new access keys for the records');
  await freshCode();
  const keys = (accessKeyId, secretAccessKey) => ({ accessKeyId, secretAccessKey });
  const wrong = await api('PUT', `/failover/pairs/${pair.pairs[0].id}/keys`, keys('wrong-key', 'wrong-secret'));
  check('wrong ones are refused', wrong.code === 'FAILOVER_BUCKET_UNREACHABLE', JSON.stringify(wrong));
  await must('PUT', `/failover/pairs/${pair.pairs[0].id}/keys`, keys(t2.s3.user, t2.s3.pass));
  g = await ready(names);
  check('the app stays protected, where it was', g.standby === 'second' && running(MAIN) && !running(SECOND));

  step('a deploy reaches the copy');
  const two = await deploy('v2');
  check(
    'v2 is live',
    two.status === 'live' && visit(MAIN) === 'v2 on here 200',
    `${JSON.stringify(two)} ${visit(MAIN)}`,
  );
  await until('the copy of v2', 180, () =>
    tryOn(SECOND, 'docker', 'ps', '-a', '--format', '{{.Names}}').includes(`hangar-app-shop-${two.id}`),
  );
  await ready(names);

  step('a planned switch, with visitors');
  let got = await underLoad(() => must('POST', '/apps/shop/failover/switch', {}));
  console.log(`  ${got.ok} visits, errors: ${got.bad.join(' ') || 'none'}`);
  check('it runs on the second server', !running(MAIN) && running(SECOND));
  check('visitors noticed nothing (at most a few)', got.ok > 50 && got.bad.length <= 6, got.bad.join(' '));
  check('both addresses answer', visit(MAIN).endsWith(' 200') && visit(SECOND).endsWith(' 200'), visit(MAIN));
  const onSecond = await until(
    'the panel to follow',
    40,
    async () => (await must('GET', '/apps/shop')).app.server === second,
  );
  check('the panel knows', onSecond);
  await ready('second');

  step('and back');
  got = await underLoad(() => must('POST', '/apps/shop/failover/switch', {}));
  console.log(`  ${got.ok} visits, errors: ${got.bad.join(' ') || 'none'}`);
  check('it runs on the main server', running(MAIN) && !running(SECOND));
  check('visitors noticed nothing (at most a few)', got.ok > 50 && got.bad.length <= 6, got.bad.join(' '));
  await ready(names);

  step('the storage is away for longer than a takeover takes');
  docker('stop', '-t', '1', S3);
  await sleep(170_000);
  check('nothing stops, nothing moves', running(MAIN) && !running(SECOND));
  docker('start', S3);
  await sleep(30_000);

  step('the servers cannot reach each other for that long');
  for (const s of [MAIN, SECOND]) on(s, 'iptables', '-I', 'INPUT', '-p', 'tcp', '--dport', '7443', '-j', 'DROP');
  await sleep(170_000);
  check('nothing stops, nothing moves', running(MAIN) && !running(SECOND));
  for (const s of [MAIN, SECOND]) on(s, 'iptables', '-D', 'INPUT', '-p', 'tcp', '--dport', '7443', '-j', 'DROP');
  await ready(names);

  step('the main server dies');
  docker('kill', MAIN);
  died(MAIN);
  let t = Date.now();
  await until('the second server to take over', 240, () => running(SECOND));
  console.log(`  it runs there after ${Math.round((Date.now() - t) / 1000)} s`);
  await until('it answers there', 60, () => visit(SECOND) === 'v2 on here 200');
  console.log(`  and answers after ${Math.round((Date.now() - t) / 1000)} s`);
  check('the second server took over, without the panel', true);

  step('the main server comes back');
  docker('start', MAIN);
  await until('Docker on the main server', 120, () => !tryOn(MAIN, 'docker', 'info').startsWith('error'));
  t2.openPanel();
  await until('the panel', 180, async () => (await api('GET', '/apps').catch(() => ({}))).status === 200);
  g = await ready('second');
  check('the panel followed', !g.atHome && g.moves[0]?.planned === false, JSON.stringify(g));
  check('the app stays where it is', running(SECOND) && !running(MAIN));
  await until('visitors at the main server are passed on', 60, () => visit(MAIN) === 'v2 on here 200');

  step('the second server is cut off, but lives');
  docker('network', 'disconnect', NET, SECOND);
  t = Date.now();
  await until('it to stop the app by itself', 120, () => !running(SECOND));
  console.log(`  stopped there after ${Math.round((Date.now() - t) / 1000)} s`);
  await until('the main server to take over', 180, () => running(MAIN));
  console.log(`  runs on the main server after ${Math.round((Date.now() - t) / 1000)} s`);
  await until('it answers', 60, () => visit(MAIN) === 'v2 on here 200');
  check('the main server took over', !running(SECOND));
  docker('network', 'connect', '--alias', 'second.failover.test', NET, SECOND);
  g = await ready(names);
  check('it is home again, with a ready copy', g.atHome && !running(SECOND), JSON.stringify(g));

  step('ending it');
  await must('DELETE', '/apps/shop/failover');
  await until(
    'the copy to go',
    90,
    () => tryOn(SECOND, 'docker', 'ps', '-aq', '--filter', 'label=hangar.app=shop') === '',
  );
  check('the app still runs', running(MAIN) && visit(MAIN) === 'v2 on here 200');
  const policy = on(MAIN, 'docker', 'inspect', '-f', '{{.HostConfig.RestartPolicy.Name}}', `hangar-app-shop-${two.id}`);
  check('Docker starts it by itself again', policy === 'unless-stopped', policy);
  const id = (await must('GET', '/failover')).pairs[0].id;
  await freshCode();
  await must('DELETE', `/failover/pairs/${id}`);
  const guards = [MAIN, SECOND].map((s) => tryOn(s, 'docker', 'ps', '-aq', '--filter', 'name=hangar-guard'));
  check('no guard is left', guards.join('') === '', guards.join(' '));

  watchers.forEach((stop) => stop());
  const times = JSON.stringify(ran, (k, v) => (k === 'id' ? v.slice(0, 6) : v === Infinity ? 'now' : v));
  // Moved four times: a watch that saw less proves nothing.
  const seen = ran[MAIN].length >= 3 && ran[SECOND].length >= 2;
  check('it never ran on both servers', seen && !onBoth().length, `${onBoth().join(' ms, ')} ms ${times}`);
}

await t2.run(main, {
  logs: [
    [MAIN, 'hangar-guard'],
    [SECOND, 'hangar-guard'],
  ],
});
