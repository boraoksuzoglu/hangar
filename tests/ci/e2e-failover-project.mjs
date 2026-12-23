// Failover of a whole Supabase project between two real servers: sign-in,
// the Data API, Storage (files in a bucket, with --disk on
// the servers' disks) and Vault have to work on the
// other server after a switch and after a crash, with every confirmed write.
// Without --disk it also has point-in-time recovery, which has to go on there.
//
//   node tests/ci/e2e-failover-project.mjs [--disk] [--keep]
//
// Both servers are containers (two-servers.mjs), removed at the end (--keep
// leaves them). The committed state (HEAD) is tested. Needs: Docker, Node 24,
// ~15 GB disk. Takes about 20 minutes: the waiting times are the real ones.

import { spawn } from 'node:child_process';
import { twoServers } from './two-servers.mjs';

const DISK = process.argv.includes('--disk');
const NAME = DISK ? 'fodisk' : 'foproj';
const t2 = twoServers(NAME);
const { S3, MAIN, SECOND, step, check, sleep, docker, on, tryOn, long, until, api, must, freshCode } = t2;
const SITE = `shop.${NAME}.test`;
const DB = 'hangar-shop-db-1';

const sql = (s, q) => on(s, 'docker', 'exec', DB, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-Atc', q);
/** Containers of the project that run on a server, its database apart. */
const running = (s) => {
  const r = tryOn(
    s,
    'docker',
    'ps',
    '--filter',
    'label=com.docker.compose.project=hangar-shop',
    '--format',
    '{{.Names}}',
  );
  return r.startsWith('error') ? [] : r.split('\n').filter((n) => n && n !== DB);
};
const view = async () => (await must('GET', '/projects/shop/failover')).group;
const ready = (where) =>
  until(`the copy to be complete (project on ${where})`, 600, async () => {
    const g = await view().catch(() => null);
    return (
      g?.server === where &&
      g.state === 'ready' &&
      g.data === 'complete' &&
      !g.problems.some((p) => p !== 'dns-by-hand') &&
      g
    );
  });

let key = '';
/** A request to the project's address, through the proxy of server `s`. */
function visit(s, path, { method = 'GET', body, token, type = 'application/json' } = {}) {
  const out = tryOn(
    s,
    'curl',
    ...['-sk', '-m', '60', '-w', '\n%{http_code}', '-X', method, '--resolve', `${SITE}:443:127.0.0.1`],
    ...['-H', `apikey: ${key}`, ...(token ? ['-H', `Authorization: Bearer ${token}`] : [])],
    ...(body === undefined ? [] : ['-H', `Content-Type: ${type}`, '-d', body]),
    `https://${SITE}${path}`,
  );
  const lines = out.split('\n');
  const code = Number(lines.pop());
  const text = lines.join('\n');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { code, text, json };
}

// ---- a writer: every number the Data API confirmed is noted down ----
const confirmed = new Set();
let errors = 0;
const stops = [];
function write(s, from) {
  let stop = false;
  const loop = () => {
    from += 1_000_000;
    const c = spawn('docker', [
      ...['exec', '-e', `K=${key}`, s, 'sh', '-c'],
      `i=${from}; while :; do i=$((i+1)); r=$(curl -sk -m 90 -o /dev/null -w '%{http_code}' --resolve ${SITE}:443:127.0.0.1 -H "apikey: $K" -H 'Content-Type: application/json' -d "{\\"n\\":$i}" https://${SITE}/rest/v1/notes); echo "$i $r"; sleep 0.1; done`,
    ]);
    let rest = '';
    c.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        const [n, code] = line.split(' ');
        if (code === '201') confirmed.add(Number(n));
        else errors++;
      }
    });
    c.on('close', () => !stop && setTimeout(loop, 1000));
    stops[s === MAIN ? 0 : 1] = () => ((stop = true), c.kill());
  };
  loop();
}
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

const EMAIL = 'someone@example.com';
const PASS = `p-${Math.random().toString(36).slice(2)}-A1`;
const FILES = '/storage/v1/object/authenticated/papers';
const signIn = async (s, when = '') =>
  (
    await until(`sign-in ${when}`, 90, () => {
      const r = visit(s, '/auth/v1/token?grant_type=password', {
        method: 'POST',
        body: JSON.stringify({ email: EMAIL, password: PASS }),
      });
      return r.code === 200 && r;
    })
  ).json.access_token;
const upload = (s, name, body, token) =>
  visit(s, `/storage/v1/object/papers/${name}`, { method: 'POST', token, type: 'text/plain', body });
/** Everything a visitor uses. */
async function works(s, when) {
  const token = await signIn(s, when);
  const file = visit(s, `${FILES}/hello.txt`, { token });
  check(`the file is there ${when}`, file.code === 200 && file.text === 'hello', `${file.code} ${file.text}`);
  const name = `from-${Date.now()}.txt`;
  const up = upload(s, name, 'new', token);
  const back = visit(s, `${FILES}/${name}`, { token });
  check(`uploads work ${when}`, up.code === 200 && back.text === 'new', `${up.code} ${up.text} ${back.text}`);
  const secret = sql(s, `SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'zz'`);
  check(`Vault can be read ${when}`, secret === 'vault works', secret);
}

/** Goes back to a moment between two rows that were written on server `s`. */
async function recovery(s, slug, identity, since) {
  const state = () => must('GET', '/projects/shop/pitr');
  // Newer moments need the full copy that is made after a switch.
  await until('the full copy after the switch', 600, async () => {
    const x = await state().catch(() => null);
    return x?.lastBase && Date.parse(x.lastBase) > since;
  }).catch(async (e) => {
    throw new Error(`${e.message}: ${JSON.stringify(await state().catch((x) => x.message))}`);
  });
  sql(s, `INSERT INTO notes VALUES (-1)`);
  await sleep(3000);
  const time = new Date().toISOString();
  await sleep(3000);
  sql(s, `INSERT INTO notes VALUES (-2)`);
  sql(s, 'SELECT pg_switch_wal()');
  await until('that moment to be in the archive', 420, async () => {
    const x = await state().catch(() => null);
    return x?.windows?.some((w) => w.current && w.bases > 0 && w.to && w.to > time);
  }).catch(async (e) => {
    throw new Error(`${e.message}: ${JSON.stringify(await state().catch((x) => x.message))}`);
  });
  const now = await state();
  check('point-in-time recovery goes on there', now.enabled && !now.issues.length, JSON.stringify(now));
  await freshCode();
  await must('POST', '/projects/shop/pitr/restore', {
    time,
    identity,
    name: slug,
    slug,
    domain: `${slug}.${NAME}.test`,
  });
  const r = await until('the restored project', 900, async () => {
    const { project } = await must('GET', `/projects/${slug}`);
    return project.status !== 'restoring' && project;
  });
  check('a new project from that moment', r.status === 'running', JSON.stringify(r));
  const psql = ['psql', '-U', 'supabase_admin', '-d', 'postgres', '-Atc'];
  const there = (q) => on(s, 'docker', 'exec', `hangar-${slug}-db-1`, ...psql, q);
  check('with what was there then, and nothing later', there('SELECT n FROM notes WHERE n < 0') === '-1');
  const people = there('SELECT count(*) FROM auth.users');
  check('and its people', people === '1', people);
  ordinary(there);
  await must('DELETE', `/projects/${slug}`, { confirm: slug });
  sql(s, 'DELETE FROM notes WHERE n < 0');
}

/** A project made of a protected one has no copy, and waits for none. */
function ordinary(there) {
  const left = there(`SELECT (SELECT count(*) FROM pg_roles WHERE rolname = 'hangar_failover'),
    current_setting('synchronous_standby_names'), current_setting('hba_file') LIKE '%hangar%'`);
  check('an ordinary project, without failover', left === '0||f', left);
  check('that takes writes', there('INSERT INTO notes VALUES (-3) RETURNING n').startsWith('-3'));
}

/** A backup of the protected project, restored with its keys as a new one. */
async function backup(s, slug, identity) {
  const all = async () => (await must('GET', '/projects/shop/backups')).backups;
  // Not the one Hangar makes by itself soon after its start: that can be from before there was anything in it.
  const before = Math.max(0, ...(await all()).map((b) => b.id));
  await must('POST', '/projects/shop/backups', {});
  const { prefix } = await until('a backup', 300, async () =>
    (await all()).find((b) => b.id > before && b.status === 'ok' && b.prefix),
  );
  await freshCode();
  await must('POST', '/restore', {
    source: prefix,
    identity,
    name: slug,
    slug,
    domain: `${slug}.${NAME}.test`,
    keepKeys: true,
  });
  const r = await until('the restored project', 900, async () => {
    const { project } = await must('GET', `/projects/${slug}`);
    return project.status !== 'restoring' && project;
  });
  check('a new project from a backup', r.status === 'running', JSON.stringify(r));
  const psql = ['psql', '-U', 'supabase_admin', '-d', 'postgres', '-Atc'];
  const there = (q) => on(s, 'docker', 'exec', `hangar-${slug}-db-1`, ...psql, q);
  check('with its people', there('SELECT count(*) FROM auth.users') === '1');
  ordinary(there);
  await must('DELETE', `/projects/${slug}`, { confirm: slug });
}

async function main() {
  const { second, key: identity } = await t2.setUp();
  const names = (await must('GET', '/servers')).main.name;

  step('a project on the main server');
  await must('POST', '/projects', { name: 'Shop', slug: 'shop', domain: SITE });
  await until('the project', 900, async () => {
    const { project } = await must('GET', '/projects/shop');
    if (project.status === 'error') throw new Error(`the project: ${project.statusMessage ?? 'error'}`);
    return project.status === 'running';
  });
  key = (await must('GET', '/projects/shop/keys')).publishable;
  sql(
    MAIN,
    `CREATE TABLE public.notes (n bigint PRIMARY KEY); GRANT ALL ON public.notes TO anon, authenticated, service_role;
     INSERT INTO storage.buckets (id, name) VALUES ('papers', 'papers');
     CREATE POLICY papers ON storage.objects TO authenticated USING (bucket_id = 'papers') WITH CHECK (bucket_id = 'papers');
     SELECT vault.create_secret('vault works', 'zz');
     NOTIFY pgrst, 'reload schema'`,
  );
  await until('its address', 90, () => visit(MAIN, '/rest/v1/notes').code === 200);
  const signup = visit(MAIN, '/auth/v1/signup', {
    method: 'POST',
    body: JSON.stringify({ email: EMAIL, password: PASS }),
  });
  check('someone signs up', signup.code === 200, signup.text);

  step('pairing');
  await freshCode();
  await must('POST', '/failover/pairs', {
    a: 'main',
    b: 'second',
    hostA: `panel.${NAME}.test`,
    hostB: `second.${NAME}.test`,
  });
  if (!DISK) {
    // Through the panel only an https address is allowed, which this store does
    // not have; moving files has its own tests (storage-bucket.test.ts).
    t2.makeBucket('shop-files');
    const at = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', S3);
    const settings = {
      BACKEND: 's3',
      ENDPOINT: `http://${at}:9000`,
      REGION: 'us-east-1',
      BUCKET: 'shop-files',
      ACCESS_KEY_ID: t2.s3.user,
      SECRET_ACCESS_KEY: t2.s3.pass,
      FOLDER: 'shop-test',
    };
    const lines = Object.entries(settings).map(([k, v]) => `HANGAR_STORAGE_${k}=${v}`);
    await long(
      MAIN,
      'bucket',
      `cd /opt/hangar/projects/shop && sed -i '/^HANGAR_STORAGE_/d' .env && printf '%s\\n' ${lines.join(' ')} >> .env && docker compose up -d --wait`,
    );
  }
  const files = await must('GET', '/projects/shop/files');
  check(`its files are kept ${DISK ? 'on the disk' : 'in a bucket'}`, files.backend === (DISK ? 'disk' : 'bucket'));
  const card = await must('GET', '/projects/shop/failover');
  check('the panel says so before', card.filesOnDisk.length > 0 === DISK, JSON.stringify(card));
  const first = upload(MAIN, 'hello.txt', 'hello', signup.json.access_token);
  check('someone uploads a file', first.code === 200, first.text);

  if (!DISK) {
    await freshCode();
    await must('PUT', '/projects/shop/pitr', { enabled: true });
  }

  step('protecting');
  await must('PUT', '/projects/shop/failover', {});
  await ready(names);
  check('nothing of it runs on the second server but the copy', running(SECOND).length === 0);
  const stop = await api('POST', '/projects/shop/actions/stop');
  check('it cannot be stopped by hand', stop.code === 'FAILOVER_PROTECTED', JSON.stringify(stop));
  await works(MAIN, 'at home');

  step('a changed setting reaches the copy');
  await must('PUT', '/projects/shop/functions-verify-jwt', { verifyJwt: true });
  await until('the copy to have it', 180, () =>
    tryOn(SECOND, 'grep', '-c', '^FUNCTIONS_VERIFY_JWT=true', '/opt/hangar/projects/shop/.env').startsWith('1'),
  );
  await ready(names);

  if (!DISK) {
    step('a backup of it, as a new project');
    await backup(MAIN, 'again', identity);
  }

  step('a planned switch and back, with writes');
  write(MAIN, 0);
  write(SECOND, 500_000);
  await writesGoOn('writes', 60);
  await must('POST', '/projects/shop/failover/switch', {});
  await ready('second');
  check('it runs on the second server only', running(SECOND).length > 2 && running(MAIN).length === 0);
  await writesGoOn('writes there', 60);
  nothingLost(SECOND, 'by the switch');
  await works(SECOND, 'on the second server');
  await must('POST', '/projects/shop/failover/switch', {});
  await ready(names);
  await writesGoOn('writes at home', 60);
  nothingLost(MAIN, 'by the way back');

  // Seconds before: on the disk this one is not on the other server yet.
  const token = await signIn(MAIN);
  upload(MAIN, 'late.txt', 'late', token);
  step('the main server dies');
  docker('kill', MAIN);
  const t = Date.now();
  await until('the second server to take over', 240, () => running(SECOND).length > 2);
  await writesGoOn('writes there', 120);
  console.log(`  takes writes after ${Math.round((Date.now() - t) / 1000)} s`);
  nothingLost(SECOND, 'with the server');
  await works(SECOND, 'after the crash');

  const late = () => visit(SECOND, `${FILES}/late.txt`, { token: tokenThere });
  const tokenThere = await signIn(SECOND);
  if (!DISK) check('also the file from the last second', late().text === 'late');
  step('the main server comes back');
  docker('start', MAIN);
  await until('Docker on the main server', 120, () => !tryOn(MAIN, 'docker', 'info').startsWith('error'));
  t2.openPanel();
  await until('the panel', 180, async () => (await api('GET', '/apps').catch(() => ({}))).status === 200);
  await ready('second');
  const { project } = await must('GET', '/projects/shop');
  await until('the file from the last second', 60, () => late().text === 'late');
  // The door at the old server passes visitors on.
  const passed = visit(MAIN, `${FILES}/hello.txt`, { token: tokenThere });
  check('visitors at the main server are passed on', passed.text === 'hello', `${passed.code} ${passed.text}`);
  check('the panel followed', project.server === second, JSON.stringify(project));
  check('nothing of it runs on the main server', running(MAIN).length === 0, running(MAIN).join());
  if (!DISK) {
    step('on the second server, back to a moment after the crash');
    await recovery(SECOND, 'once', identity, t);
  }
  await must('POST', '/projects/shop/failover/switch', {});
  await ready(names);
  await works(MAIN, 'at home again');

  step('ending it');
  stops.forEach((end) => end());
  await sleep(1000);
  nothingLost(MAIN, 'at the end');
  await must('DELETE', '/projects/shop/failover');
  await until(
    'the copy to go',
    180,
    () => tryOn(SECOND, 'docker', 'ps', '-aq', '--filter', 'label=com.docker.compose.project=hangar-shop') === '',
  );
  check('with its folder', tryOn(SECOND, 'ls', '/opt/hangar/projects').includes('shop') === false);
  const rule = on(MAIN, 'docker', 'inspect', '-f', '{{.HostConfig.RestartPolicy.Name}}', DB);
  const left = sql(MAIN, `SELECT count(*) FROM pg_roles WHERE rolname = 'hangar_failover'`);
  const waits = sql(MAIN, 'SHOW synchronous_standby_names');
  check('an ordinary project again', `${rule} ${left} ${waits}` === 'unless-stopped 0 ', `${rule} ${left} ${waits}`);
  await works(MAIN, 'without failover');
  await must('POST', '/projects/shop/actions/restart');
  await until('a restart by hand', 180, async () => (await must('GET', '/projects/shop')).project.status === 'running');
  console.log(`  ${confirmed.size} writes confirmed, ${errors} with an error`);
}

await t2.run(main, {
  logs: [
    [MAIN, 'hangar-guard'],
    [SECOND, 'hangar-guard'],
  ],
});
