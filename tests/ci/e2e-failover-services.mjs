// Failover of what keeps files and other databases, between two real servers:
// WordPress (MariaDB and its files), Uptime Kuma (a SQLite file) and an app
// with Redis and a persistent folder. Writers note down what was confirmed:
// after each switch and crash it has to be there.
//
//   node tests/ci/e2e-failover-services.mjs [--keep]
//
// Both servers are containers (two-servers.mjs), removed at the end (--keep
// leaves them). The committed state (HEAD) is tested. Needs: Docker, Node 24,
// ~9 GB disk. Takes about 20 minutes: the waiting times are the real ones.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { twoServers } from './two-servers.mjs';

const t2 = twoServers('fosvc');
const { MAIN, SECOND, work, step, check, sleep, docker, on, tryOn, until, api, must, freshCode } = t2;
const [BLOG, WATCH, BOX] = ['blog.fosvc.test', 'watch.fosvc.test', 'box.fosvc.test'];
const [WEB, DB] = ['hangar-svc-blog', 'hangar_svc_blog-db-1'];

// Only what is needed to write and count, on every request the same way.
const PLUGIN = `<?php
add_action('init', function () {
  if (!isset($_GET['zz'])) return;
  global $wpdb;
  $n = (int) $_GET['zz'];
  $wpdb->query("CREATE TABLE IF NOT EXISTS zz (n BIGINT PRIMARY KEY)");
  $ok = $wpdb->query($wpdb->prepare('INSERT INTO zz VALUES (%d)', $n));
  if (isset($_GET['file'])) {
    $dir = wp_upload_dir()['basedir'] . '/zz';
    wp_mkdir_p($dir);
    $ok = $ok && file_put_contents("$dir/$n.txt", "file $n") !== false;
  }
  status_header($ok ? 200 : 500);
  exit($ok ? "$n" : 'no');
});
`;
// busybox and redis-cli are all it needs.
const APP = {
  Dockerfile: `FROM redis:8-alpine
COPY run.sh answer.sh /
RUN mkdir /data2 && chown redis /data2
USER redis
ENTRYPOINT ["sh", "/run.sh"]
`,
  'run.sh': `exec nc -lk -p "\${PORT:-3000}" -e sh /answer.sh
`,
  'answer.sh': `read -r _ path _
while read -r h && [ "$h" != "$(printf '\\r')" ]; do :; done
q() { redis-cli -u "$REDIS_URL" "$@" 2>/dev/null; }
case $path in
  /add/*) n=\${path#/add/}; [ "$(q SADD notes "$n")" = 1 ] && echo "$n" > "/data2/$n" && body=$n ;;
  *) [ "$(q PING)" = PONG ] && body=ok ;;
esac
[ -n "$body" ] && code=200 || { code=500; body=no; }
printf 'HTTP/1.1 %s x\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s' "$code" "\${#body}" "$body"
`,
};

const visit = (s, site, at = '/') =>
  tryOn(
    s,
    'curl',
    ...['-sk', '-m', '70', '-w', ' %{http_code}', '--resolve', `${site}:443:127.0.0.1`, `https://${site}${at}`],
  );
const running = (s, container) =>
  tryOn(s, 'docker', 'ps', '-q', '--filter', `name=^${container}$`).replace(/^error.*/s, '') !== '';
const sql = (s, q) =>
  on(
    s,
    ...['docker', 'exec', DB, 'sh', '-c'],
    `MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb --user=root -N -e "${q}" wordpress`,
  );
const KINDS = { blog: 'services', watch: 'services', box: 'apps' };
const view = async (slug) => (await must('GET', `/${KINDS[slug]}/${slug}/failover`)).group;
const ready = (slug, where, seconds = 420) =>
  until(`the copy of ${slug} to be complete (on ${where})`, seconds, async () => {
    const g = await view(slug).catch(() => null);
    return g?.server === where && g.state === 'ready' && !g.problems.some((p) => p !== 'dns-by-hand') && g;
  }).catch(async (e) => {
    throw new Error(`${e.message}: ${JSON.stringify(await view(slug).catch((x) => x.message))}`);
  });
const allReady = (where) => Promise.all(Object.keys(KINDS).map((slug) => ready(slug, where)));

// ---- a writer on each site ----
const confirmed = { blog: [], box: [] };
const errors = [];
const stops = [];
let next = 0;
function write(s, slug, site, url) {
  let stop = false;
  const loop = () => {
    const c = spawn('docker', [
      ...['exec', s, 'sh', '-c'],
      `i=${++next * 1_000_000}; while :; do i=$((i+1)); r=$(curl -sk -m 90 -w ' %{http_code}' --resolve ${site}:443:127.0.0.1 "https://${site}${url}"); echo "$i $r" | tr '\\n' ' '; echo; sleep 0.2; done`,
    ]);
    let rest = '';
    c.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        const [n, body, code] = line.trim().split(' ');
        if (code === '200' && body === n) confirmed[slug].push({ n: Number(n), at: Date.now() });
        else errors.push(`${slug}: ${line.trim().slice(0, 120)}`);
      }
    });
    c.on('close', () => !stop && setTimeout(loop, 1000));
    stops.push(() => ((stop = true), c.kill()));
  };
  loop();
}
const goOn = (slug, seconds) => {
  const from = confirmed[slug].length;
  return until(`writes to ${slug}`, seconds, () => confirmed[slug].length > from + 5);
};
const folderOf = (s, volume) => on(s, 'docker', 'volume', 'inspect', '-f', '{{.Mountpoint}}', volume);
const boxVolume = (s) => on(s, 'docker', 'volume', 'ls', '-q', '--filter', 'label=hangar.appfolder=box');
const names = (s, dir) =>
  new Set(
    on(s, 'ls', dir)
      .split('\n')
      .map((x) => Number.parseInt(x, 10)),
  );
/** `until`: only what was confirmed before that moment has to be there. */
function there(what, list, has, before = Infinity) {
  const mine = list.filter((x) => x.at < before);
  const gone = mine.filter((x) => !has.has(x.n)).map((x) => x.n);
  check(`${what} (${mine.length} confirmed)`, mine.length > 0 && !gone.length, gone.slice(0, 20).join(' '));
}
const posts = (s) => new Set(sql(s, 'SELECT n FROM zz').split('\n').map(Number));
const uploads = (s) => names(s, `${folderOf(s, 'hangar_svc_blog_html')}/wp-content/uploads/zz`);
const notes = (s) =>
  new Set(on(s, 'docker', 'exec', 'hangar-svc-cache', 'redis-cli', 'SMEMBERS', 'notes').split('\n').map(Number));
const boxFiles = (s) => names(s, folderOf(s, boxVolume(s)));
const kuma = (s) =>
  on(
    s,
    ...['docker', 'exec', 'hangar-svc-watch', 'node', '-e'],
    `const D=require('node:sqlite').DatabaseSync;const d=new D('/app/data/kuma.db',{readOnly:true});console.log(d.prepare('PRAGMA integrity_check').get().integrity_check, d.prepare("SELECT count(*) n FROM setting").get().n)`,
  );

// ---- never both ----
const seen = { looks: 0, both: [] };
function watch() {
  const state = new Map();
  for (const s of [MAIN, SECOND]) {
    let stop = false;
    const loop = () => {
      const c = spawn('docker', [
        ...['exec', s, 'sh', '-c'],
        `while :; do echo "$(date +%s) $(docker ps --format '{{.Names}}' | grep -E '^(${WEB}|hangar-svc-watch|hangar-app-box-[0-9]+)$' | tr '\\n' ' ')"; sleep 0.5; done`,
      ]);
      c.stdout.on('data', (d) => {
        for (const line of String(d).trim().split('\n')) {
          const [at, ...up] = line.trim().split(' ');
          state.set(s, { at: Number(at), up: up.map((x) => x.replace(/-\d+$/, '')) });
          const [a, b] = [state.get(MAIN), state.get(SECOND)];
          seen.looks++;
          if (a && b && Math.abs(a.at - b.at) <= 1) seen.both.push(...a.up.filter((x) => b.up.includes(x)));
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

async function main() {
  await t2.setUp();
  const home = (await must('GET', '/servers')).main.name;

  step('WordPress, Uptime Kuma, and an app with Redis and a persistent folder');
  await must('POST', '/services', { template: 'wordpress', name: 'Blog', slug: 'blog', domain: BLOG });
  await must('POST', '/services', { template: 'uptime-kuma', name: 'Watch', slug: 'watch', domain: WATCH });
  await must('POST', '/services', { template: 'redis', name: 'Cache', slug: 'cache' });
  for (const slug of ['blog', 'watch', 'cache'])
    await until(slug, 600, async () => {
      const { service } = await must('GET', `/services/${slug}`);
      if (service.status === 'error') throw new Error(`${slug}: ${service.statusMessage}`);
      return service.status === 'running';
    });
  await must('POST', '/apps', { name: 'Box', slug: 'box', domain: BOX, services: ['cache'], folders: ['/data2'] });
  const src = path.join(work, 'app');
  fs.mkdirSync(src, { recursive: true });
  for (const [name, text] of Object.entries(APP)) fs.writeFileSync(path.join(src, name), text);
  await must(
    'PUT',
    '/apps/box/source/archive?deploy=1',
    undefined,
    execFileSync('tar', ['czf', '-', '-C', src, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } }),
  );
  await sleep(1000);
  const d = await until('the deploy', 600, async () => {
    const x = (await must('GET', '/apps/box')).deployments[0];
    return ['live', 'failed', 'error', 'cancelled'].includes(x?.status) && x;
  });
  check('deployed', d.status === 'live', JSON.stringify(d));
  const html = folderOf(MAIN, 'hangar_svc_blog_html');
  fs.writeFileSync(path.join(work, 'zz.php'), PLUGIN);
  on(MAIN, 'mkdir', '-p', `${html}/wp-content/mu-plugins`);
  docker('cp', path.join(work, 'zz.php'), `${MAIN}:${html}/wp-content/mu-plugins/zz.php`);
  on(MAIN, 'chown', '-R', '33:33', `${html}/wp-content/mu-plugins`);
  await until('WordPress to answer', 90, () => visit(MAIN, BLOG, '/?zz=1&file=1') === '1 200');
  await until('the app to answer', 60, () => visit(MAIN, BOX).endsWith(' 200'));

  step('pairing and protecting');
  await freshCode();
  await must('POST', '/failover/pairs', {
    a: 'main',
    b: 'second',
    hostA: 'panel.fosvc.test',
    hostB: 'second.fosvc.test',
  });
  const before = await must('GET', '/services/blog/failover');
  check('WordPress can be protected', !before.obstacle && before.folders.join() === 'Blog', JSON.stringify(before));
  const box = await must('GET', '/apps/box/failover');
  check('Redis moves along with the app', !box.obstacle && box.together.join() === 'Cache', JSON.stringify(box));
  for (const [slug, kind] of Object.entries(KINDS)) await must('PUT', `/${kind}/${slug}/failover`, {});
  watch();
  await allReady(home);
  check('the copy has the plugin', on(SECOND, 'cat', `${html}/wp-content/mu-plugins/zz.php`).trim() === PLUGIN.trim());
  check('the copy of WordPress does not run', !running(SECOND, WEB) && running(SECOND, DB));
  for (const [what, r] of [
    ['stopped', await api('POST', '/services/blog/actions/stop')],
    ['moved to another address', await api('PATCH', '/services/blog', { domain: 'other.fosvc.test' })],
  ])
    check(`it cannot be ${what} by hand`, r.code === 'FAILOVER_SERVICE_PROTECTED', JSON.stringify(r));

  step('a planned switch and back, while both servers get writes');
  for (const s of [MAIN, SECOND]) {
    write(s, 'blog', BLOG, '/?zz=$i&file=1');
    write(s, 'box', BOX, '/add/$i');
  }
  await Promise.all([goOn('blog', 60), goOn('box', 60)]);
  for (const [to, s] of [
    ['second', SECOND],
    [home, MAIN],
  ]) {
    for (const [slug, kind] of Object.entries(KINDS)) await must('POST', `/${kind}/${slug}/failover/switch`, {});
    await allReady(to);
    await Promise.all([goOn('blog', 60), goOn('box', 60)]);
    there(`every post is on ${to}`, [...confirmed.blog], posts(s));
    there(`every upload is on ${to}`, [...confirmed.blog], uploads(s));
    there(`everything in Redis is on ${to}`, [...confirmed.box], notes(s));
    there(`every file of the app is on ${to}`, [...confirmed.box], boxFiles(s));
    check(`Uptime Kuma's database is whole on ${to}`, kuma(s).startsWith('ok '), kuma(s));
    check('it answers', / (200|302)$/.test(visit(s, WATCH)));
  }
  console.log(`  ${errors.length} writes with an error: ${errors.slice(0, 6).join(' | ')}`);

  step('the main server dies');
  docker('kill', MAIN);
  const died = Date.now();
  await until('the second server to take over', 300, () => running(SECOND, WEB) && running(SECOND, 'hangar-svc-watch'));
  await Promise.all([goOn('blog', 120), goOn('box', 120)]);
  console.log(`  takes writes after ${Math.round((Date.now() - died) / 1000)} s`);
  const old = [...confirmed.blog].filter((x) => x.at < died);
  there('every post is there', old, posts(SECOND));
  // Files and Redis are copied a moment later (failover.mdx says so).
  there('uploads, up to a minute before', old, uploads(SECOND), died - 60_000);
  there('Redis, up to a few seconds before', confirmed.box, notes(SECOND), died - 5_000);
  there('files of the app, up to a minute before', confirmed.box, boxFiles(SECOND), died - 60_000);
  check("Uptime Kuma's database is whole", kuma(SECOND).startsWith('ok '));

  step('the main server comes back');
  docker('start', MAIN);
  await until('Docker on the main server', 120, () => !tryOn(MAIN, 'docker', 'info').startsWith('error'));
  t2.openPanel();
  await until('the panel', 180, async () => (await api('GET', '/apps').catch(() => ({}))).status === 200);
  await allReady('second');
  there('the last uploads were fetched', old, uploads(SECOND));
  check('nothing of it runs twice', !running(MAIN, WEB) && !running(MAIN, 'hangar-svc-watch'));
  for (const [slug, kind] of Object.entries(KINDS)) await must('POST', `/${kind}/${slug}/failover/switch`, {});
  await allReady(home);
  await Promise.all([goOn('blog', 60), goOn('box', 60)]);
  there('every post is back home', [...confirmed.blog], posts(MAIN));
  there('every upload is back home', [...confirmed.blog], uploads(MAIN));

  step('ending it');
  stops.splice(0, 4).forEach((stop) => stop());
  await sleep(1000);
  for (const [slug, kind] of Object.entries(KINDS)) await must('DELETE', `/${kind}/${slug}/failover`);
  const gone = () => {
    const left = tryOn(SECOND, 'sh', '-c', 'docker ps -aq --filter name=svc; docker volume ls -q');
    return left.split('\n').filter((x) => /svc|hangar_app_/.test(x) || /^[0-9a-f]{12}$/.test(x)).length === 0;
  };
  await until('the copies to go, with their data', 180, gone);
  await until('WordPress', 90, () => / 200$/.test(visit(MAIN, BLOG)));
  there('every post is still there', [...confirmed.blog], posts(MAIN));
  const rules = [WEB, DB, 'hangar-svc-watch', 'hangar-svc-cache'].map((c) =>
    on(MAIN, 'docker', 'inspect', '-f', '{{.HostConfig.RestartPolicy.Name}}', c),
  );
  check(
    'ordinary services again',
    rules.every((r) => r === 'unless-stopped'),
    rules.join(),
  );
  const closed = sql(MAIN, 'SELECT @@read_only, @@log_bin, @@rpl_semi_sync_master_enabled').replace(/\s+/g, ' ');
  check('MariaDB without what failover added', closed === '0 0 0', closed);
  await must('POST', '/services/blog/actions/restart');
  await until('a restart by hand', 120, async () => (await must('GET', '/services/blog')).service.status === 'running');
  stops.forEach((stop) => stop());
  check('never on both servers', seen.looks > 500 && !seen.both.length, `${seen.both.length} of ${seen.looks}`);
}

await t2.run(main, {
  logs: [
    [MAIN, 'hangar-guard'],
    [SECOND, 'hangar-guard'],
  ],
});
