// An app with a PostgreSQL database on two paired servers, and writers that
// note down every number it has confirmed: after each switch, crash and cut,
// every one of them has to be in the database. For the failover tests that
// use it (e2e-failover-data.mjs, -update.mjs, -faults.mjs).

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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

/** `t2`: the two servers (two-servers.mjs); `name`: of the test. */
export function notesApp(t2, name) {
  const { MAIN, SECOND, work, step, check, sleep, on, tryOn, until, must, freshCode } = t2;
  const SITE = `notes.${name}.test`;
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
  const ready = (where, seconds = 420) =>
    until(`the copy to be complete (app on ${where})`, seconds, async () => {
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
  /** The longest time without a confirmed write since the last question, in seconds. */
  const gap = () => {
    const s = Math.max(slowest, last ? Date.now() - last : 0) / 1000;
    slowest = 0;
    last = 0;
    return Math.round(s * 10) / 10;
  };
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

  /** The app and its database on the main server, with something to copy. */
  async function deploy(rows = 300_000) {
    step('an app with a database on the main server');
    await must('POST', '/services', { template: 'postgres', name: 'Notes DB', slug: 'notes-db' });
    await until(
      'the database',
      300,
      async () => (await must('GET', '/services/notes-db')).service.status === 'running',
    );
    await must('POST', '/apps', { name: 'Notes', slug: 'notes', domain: SITE, services: ['notes-db'] });
    const src = path.join(work, 'app');
    fs.mkdirSync(src, { recursive: true });
    for (const [file, text] of Object.entries(FILES)) fs.writeFileSync(path.join(src, file), text);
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
    sql(MAIN, `CREATE TABLE filler AS SELECT i, md5(i::text) FROM generate_series(1, ${rows}) i`);
    // Otherwise it happens by itself, at some moment of the test.
    sql(MAIN, 'VACUUM ANALYZE filler');
  }
  async function pair() {
    await freshCode();
    await must('POST', '/failover/pairs', {
      a: 'main',
      b: 'second',
      hostA: `panel.${name}.test`,
      hostB: `second.${name}.test`,
    });
  }
  const quiet = () => writers.splice(0).forEach((stop) => stop());
  const unwatch = () => watchers.splice(0).forEach((stop) => stop());
  return {
    ...{ DB, visit, running, sql, view, ready, deploy, pair, watch, unwatch, seen },
    ...{ write, quiet, writesGoOn, nothingLost, confirmed, errors, gap },
  };
}
