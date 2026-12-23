import test from 'node:test';
import assert from 'node:assert/strict';
import { configureLog, log, redact } from '../../src/lib/log.ts';

function capture(fn: () => void): string {
  const out: string[] = [];
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => (out.push(s), true)) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
  return out.join('');
}

test('token-like strings are redacted', () => {
  const cases: [string, RegExp][] = [
    ['token hgr_abcdefgh12345678 used', /hgr_\[redacted\]/],
    ['Authorization: Bearer abcdefghijklmnop', /Bearer \[redacted\]/],
    ['key AGE-SECRET-KEY-1QQQQQQQQQQQQQQQ', /AGE-SECRET-KEY-1\[redacted\]/],
    ['https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/send', /123456789:\[redacted\]/],
    ['git clone https://x-access-token:ghs_secret123@github.com/a/b', /x-access-token:\[redacted\]@/],
    ['GET /hook?token=abc123&x=1', /token=\[redacted\]&x=1/],
    ['ghp_0123456789abcdef and sbp_0123456789abcdef', /ghp_\[redacted\] and sbp_\[redacted\]/],
  ];
  for (const [input, want] of cases) assert.match(redact(input), want, input);
  assert.equal(redact('nothing secret here: 12:30'), 'nothing secret here: 12:30');
});

test('text and JSON lines, levels, redacted fields', () => {
  configureLog({ level: 'info', format: 'text' });
  assert.equal(
    capture(() => log.info('deploy', 'web is live', 3)),
    'INFO  deploy: web is live 3\n',
  );
  assert.equal(
    capture(() => log.debug('deploy', 'hidden')),
    '',
  );
  configureLog({ format: 'json' });
  const line = JSON.parse(
    capture(() => log.error('pitr', 'failed', { token: 'hgr_x', n: 1 }, new Error('boom hgn_abcdefgh1234'))),
  );
  assert.equal(line.level, 'error');
  assert.equal(line.scope, 'pitr');
  assert.equal(line.msg, 'failed {"token":"[redacted]","n":1} boom hgn_[redacted]');
  assert.match(line.stack, /boom hgn_\[redacted\]/);
  assert.ok(Date.parse(line.time));
  configureLog({ level: 'warn', format: 'text' });
  assert.equal(
    capture(() => log.info('x', 'quiet')),
    '',
  );
  configureLog({ level: 'info' });
});

test('publicDetail: no diagnostics section, no secrets, capped', async () => {
  const { publicDetail } = await import('../../src/lib/log.ts');
  const raw = [
    'database restore failed: pg_restore: error: could not connect (PGPASSWORD=SYNTHETIC-SECRET-1)',
    '--- db log ---',
    'FATAL: password authentication failed; POSTGRES_PASSWORD: SYNTHETIC-SECRET-2',
    'LOG: connection received: host=10.0.0.5',
  ].join('\n');
  const out = publicDetail(raw);
  assert.equal(out, 'database restore failed: pg_restore: error: could not connect (PGPASSWORD=[redacted])');
  assert.doesNotMatch(out, /SYNTHETIC-SECRET|db log|10\.0\.0\.5/);
  assert.equal(
    publicDetail('clone of https://user:SYNTHETIC-SECRET-3@example.com/r.git failed; JWT_SECRET="SYNTHETIC SECRET 4"'),
    'clone of https://user:[redacted]@example.com/r.git failed; JWT_SECRET=[redacted]',
  );
  assert.equal(publicDetail('x'.repeat(5000)).length, 1001);
  assert.equal(publicDetail('the app did not become healthy in 90s'), 'the app did not become healthy in 90s');
});

test('named secrets in any letter case, JSON keys too; counts and redactions stay', async () => {
  const { publicDetail, scrub } = await import('../../src/lib/log.ts');
  for (const [input, want] of [
    ['pg_restore: connection "host=db password=SYNTH-LOWER-1 user=x"', 'password=[redacted] user=x'],
    ['db_password: SYNTH-LOWER-2', 'db_password: [redacted]'],
    ['{"password": "SYNTH-LOWER-3", "user": "x"}', '"password": [redacted], "user": "x"'],
    ["Secret_Key='SYNTH MIXED 4'", 'Secret_Key=[redacted]'],
    ['pin password=123456', 'password=[redacted]'],
  ] as [string, string][]) {
    const out = publicDetail(input);
    assert.ok(out.includes(want), `${input} -> ${out}`);
    assert.doesNotMatch(out, /SYNTH|123456/);
  }
  // Not values: a small count, and text already redacted (cleaning twice changes nothing).
  assert.equal(scrub('API tokens: 3, secrets: 12'), 'API tokens: 3, secrets: 12');
  const once = publicDetail('PGPASSWORD=SYNTH-5 and JWT_SECRET: "x y"');
  assert.equal(publicDetail(once), once);
  assert.equal(once, 'PGPASSWORD=[redacted] and JWT_SECRET: [redacted]');
});

test('publicResult cleans the text fields of a successful result, and only those', async () => {
  const { publicResult } = await import('../../src/lib/log.ts');
  const raw = {
    slug: 'shop',
    anonKey: 'eyJ-not-touched',
    report: ['database restored', 'retried (first attempt: password=SYNTH-6)'],
    warnings: ['pg_restore: warning: role "x" SECRET_TOKEN=SYNTH-7'],
    checks: [{ name: 'database', ok: false, detail: 'not restored\n--- db log ---\nFATAL: SYNTH-8' }],
    pitr: { lastError: 'rclone: https://user:SYNTH-9@s3.example.com failed', pending: 2 },
    count: 3,
    when: null,
  };
  const out = publicResult(raw);
  assert.doesNotMatch(JSON.stringify(out), /SYNTH-/);
  assert.equal(out.anonKey, 'eyJ-not-touched');
  assert.equal(out.slug, 'shop');
  assert.equal(out.report[0], 'database restored');
  assert.equal(out.checks[0].detail, 'not restored');
  assert.equal(out.checks[0].name, 'database');
  assert.equal(out.pitr.pending, 2);
  assert.equal(out.count, 3);
  assert.equal(out.when, null);
});

test('data results leave the agent byte for byte: env files, settings, values, rows (only reports are cleaned)', async () => {
  const { routeResult, REPORT_ROUTES } = await import('../../src/lib/log.ts');
  // Slugs, env names and columns that are also diagnostic field names, values
  // that look like secrets and diagnostics, longer than the 1000-character cap.
  const env = (name: string) =>
    `  POSTGRES_PASSWORD=SYNTH-DATA-${name}\nJWT_SECRET="keep me"\nDATABASE_URL=postgres://u:SYNTH-URL@db/x\n` +
    `--- not a log tail ---\nSMTP_PASS=${'x'.repeat(1200)}\n`;
  const names = ['report', 'error', 'message', 'detail', 'warnings', 'lastError', 'problems'];
  const files = Object.fromEntries(names.map((n) => [n, env(n)]));
  const cases: [string, unknown][] = [
    ['POST /backup/env-files', { apps: files, services: files }],
    ['PUT /restore/env-files', { services: Object.fromEntries(names.map((n) => [n, 'staged'])) }],
    ['GET /restore/server-env', { servers: [{ name: 'report', apps: files, services: files }] }],
    ['POST /restore/server-env/from-backup', { servers: [{ name: 'error', apps: files, services: files }] }],
    ['GET /apps/:slug/env', { values: { message: 'password=SYNTH-1', error: env('app'), report: ' x ' } }],
    ['GET /apps/:slug/secret-files', { files: [{ path: 'report', content: env('file') }] }],
    ['GET /backup/target/file', { text: env('target'), message: env('target') }],
    ['POST /projects/:slug/values', { values: { detail: env('values'), message: 'token=SYNTH-2' } }],
    ['GET /projects/:slug/functions-secrets/values', { values: { error: env('fn') } }],
    [
      'POST /projects/:slug/sql',
      { rows: [{ message: env('row'), error: 'password=SYNTH-3', detail: 'y'.repeat(5000) }] },
    ],
    ['GET /services/:slug/connection', { password: 'SYNTH-4', url: 'postgres://u:SYNTH-5@h/db', message: env('c') }],
  ];
  for (const [route, value] of cases) {
    assert.ok(!REPORT_ROUTES.has(route), route);
    const [method, pattern] = route.split(' ');
    const before = structuredClone(value);
    assert.deepEqual(routeResult(method, pattern, value), before, route);
  }
});

test('report results are cleaned; every report route exists in the agent', async () => {
  const { routeResult, REPORT_ROUTES } = await import('../../src/lib/log.ts');
  const out = routeResult('POST', '/projects/:slug/restore', {
    slug: 'report',
    report: ['restored', 'retried (password=SYNTH-6)'],
    warnings: 'pg_restore: warning\n--- db log ---\nFATAL: SYNTH-7',
  });
  assert.doesNotMatch(JSON.stringify(out), /SYNTH-/);
  assert.equal(out.slug, 'report');
  assert.equal(out.report[0], 'restored');
  // A route name that is not registered would leave its report uncleaned.
  const fs = await import('node:fs/promises');
  const main = await fs.readFile(new URL('../../src/main.ts', import.meta.url), 'utf8');
  for (const r of REPORT_ROUTES) {
    const [method, pattern] = r.split(' ');
    assert.ok(main.includes(`route('${method}', '${pattern}',`), `${r} is a route in main.ts`);
  }
});
