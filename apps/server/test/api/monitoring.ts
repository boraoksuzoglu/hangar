// DNS, uptime, limits, jobs and stats.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, waitFor, waitApp } from './harness.ts';
import { member, admin } from './sign-in.ts';
import { CF_TOKEN, fake, GITHUB_PORT, features, agentCalls, jobRuns, workerSyncs } from './state.ts';

test('dns: check, Cloudflare records follow the addresses, user records untouched', async () => {
  const c0 = (await call('/api/dns/check?domain=nowhere.example.net', { cookie: member })).json;
  assert.equal(c0.state, 'missing');
  assert.equal(c0.zone, 'example.net');
  assert.equal(c0.name, 'nowhere');
  assert.equal(c0.ips.v4, '203.0.113.7');
  assert.equal((await call('/api/dns/check?domain=bad..name', { cookie: member })).status, 400);

  assert.equal(
    (await call('/api/dns/cloudflare', { method: 'PUT', cookie: member, body: { token: CF_TOKEN } })).status,
    403,
  );
  assert.equal(
    (await call('/api/dns/cloudflare', { method: 'PUT', cookie: admin, body: { token: 'x'.repeat(40) } })).status,
    400,
  );
  const saved = await call('/api/dns/cloudflare', {
    method: 'PUT',
    cookie: admin,
    body: { token: CF_TOKEN, proxied: true },
  });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(saved.json.zones, ['example.org']);
  assert.doesNotMatch(JSON.stringify((await call('/api/dns', { cookie: admin })).json), /cf_good_token/);

  const c1 = (await call('/api/dns/check?domain=shop.example.org', { cookie: member })).json;
  assert.equal(c1.state, 'auto');
  assert.equal(c1.cloudflare.zone, 'example.org');

  // A new project on that name: Hangar adds the record.
  assert.equal(
    (
      await call('/api/projects', {
        method: 'POST',
        cookie: member,
        body: { name: 'Shop', slug: 'shop', domain: 'shop.example.org' },
      })
    ).status,
    201,
  );
  for (let i = 0; i < 50 && !fake.cfRecords.some((r) => r.name === 'shop.example.org'); i++)
    await new Promise((x) => setTimeout(x, 100));
  const rec = fake.cfRecords.find((r) => r.name === 'shop.example.org')!;
  assert.ok(rec, 'record created');
  assert.equal(rec.type, 'A');
  assert.equal(rec.content, '203.0.113.7');
  assert.equal(rec.proxied, true);

  // The user's own record for an extra address is left alone.
  fake.cfRecords.push({ id: 'mine', type: 'A', name: 'mine.example.org', content: '198.51.100.1', proxied: false });
  for (
    let i = 0;
    i < 50 && (await call('/api/projects/shop', { cookie: member })).json.project.status !== 'running';
    i++
  )
    await new Promise((x) => setTimeout(x, 100));
  assert.equal(
    (await call('/api/projects/shop/domains', { method: 'POST', cookie: member, body: { domain: 'mine.example.org' } }))
      .status,
    201,
  );
  assert.deepEqual(
    fake.cfRecords.filter((r) => r.name === 'mine.example.org').map((r) => r.content),
    ['198.51.100.1'],
  );
  assert.equal((await call('/api/dns/check?domain=mine.example.org', { cookie: member })).json.state, 'wrong');

  // Deleting the project removes only Hangar's record.
  assert.equal(
    (await call('/api/projects/shop', { method: 'DELETE', cookie: member, body: { confirm: 'shop' } })).status,
    200,
  );
  for (let i = 0; i < 50 && fake.cfRecords.some((r) => r.name === 'shop.example.org'); i++)
    await new Promise((x) => setTimeout(x, 100));
  assert.ok(!fake.cfRecords.some((r) => r.name === 'shop.example.org'), 'hangar record removed');
  assert.ok(
    fake.cfRecords.some((r) => r.id === 'mine'),
    'user record kept',
  );
  assert.equal((await call('/api/dns/cloudflare', { method: 'DELETE', cookie: admin })).status, 200);
});

test('uptime, limits, app jobs (cron + workers), stats, backup verify settings', async () => {
  // Uptime: a monitor of the core itself; the public page shows names only.
  assert.equal((await call('/api/uptime', { method: 'POST', cookie: member, body: { url: 'http://x' } })).status, 403);
  assert.equal((await call('/api/uptime', { method: 'POST', cookie: admin, body: { url: 'ftp://x' } })).status, 400);
  // Private addresses only with HANGAR_UPTIME_ALLOW_PRIVATE (here: 127.0.0.1 only).
  for (const url of [
    'http://10.0.0.1/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://localhost:3000/',
    'https://example.com:25/',
  ]) {
    const r = await call('/api/uptime', { method: 'POST', cookie: admin, body: { url } });
    assert.equal(r.status, 400, url);
    assert.match(r.json.code, /^UPTIME_URL_(LOCAL_BLOCKED|PORT_NOT_ALLOWED)$/, url);
  }
  const mon = await call('/api/uptime', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Panel', url: `http://127.0.0.1:${GITHUB_PORT}/ok`, interval: 60 },
  });
  assert.equal(mon.status, 201, mon.text);
  for (let i = 0; i < 30 && (await call('/api/uptime', { cookie: admin })).json.monitors[0].state === 'unknown'; i++)
    await new Promise((r) => setTimeout(r, 100));
  const up = (await call('/api/uptime', { cookie: admin })).json.monitors[0];
  assert.equal(up.state, 'up');
  assert.ok(Array.isArray((await call('/api/uptime', { cookie: admin })).json.suggestions));
  // New monitors are private; with nothing public the status page is closed.
  assert.equal(up.public, 0);
  const closed = await call('/api/public/status');
  assert.equal(closed.status, 404);
  // Not cacheable: a cached "closed" answer would hide a monitor marked public right after.
  assert.match(closed.headers.get('cache-control') ?? '', /no-store/);
  const shown = await call(`/api/uptime/${up.id}`, { method: 'PATCH', cookie: admin, body: { public: true } });
  assert.equal(shown.json.monitor.public, 1);
  assert.equal((await call('/api/uptime', { cookie: admin })).json.monitors[0].public, 1, 'stored');
  const pub = await call('/api/public/status');
  assert.equal(pub.status, 200, 'no session needed');
  assert.match(pub.headers.get('cache-control') ?? '', /no-store/);
  assert.equal(pub.json.items[0].name, 'Panel');
  assert.doesNotMatch(pub.text, /127\.0\.0\.1|\/ok/, 'no URLs on the public page');
  // Hidden again: the page closes at once.
  await call(`/api/uptime/${up.id}`, { method: 'PATCH', cookie: admin, body: { public: false } });
  assert.equal((await call('/api/public/status')).status, 404);
  await call(`/api/uptime/${up.id}`, { method: 'DELETE', cookie: admin });
  // Automatic monitors (off by default): a new project gets a private one; deleting it removes it.
  assert.equal((await call('/api/uptime', { cookie: admin })).json.auto, false);
  assert.equal(
    (await call('/api/uptime/auto', { method: 'PUT', cookie: member, body: { enabled: true } })).status,
    403,
  );
  assert.equal(
    (await call('/api/uptime/auto', { method: 'PUT', cookie: admin, body: { enabled: true } })).json.auto,
    true,
  );
  await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Watched', slug: 'watched', domain: 'watched.example.com' },
  });
  await waitFor(async () =>
    (await call('/api/uptime', { cookie: admin })).json.monitors.some(
      (m: { target: string }) => m.target === 'project:watched',
    ),
  );
  const auto = (await call('/api/uptime', { cookie: admin })).json.monitors.find(
    (m: { target: string }) => m.target === 'project:watched',
  );
  // Components may come as JSON text (some MCP clients); a database-only project.
  const lean = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'Lean',
      slug: 'leanproj',
      domain: 'lean.example.com',
      components: '{"auth":false,"rest":false,"storage":false}',
    },
  });
  assert.ok(lean.status < 300, lean.text);
  assert.deepEqual(lean.json.project.components, {
    auth: false,
    rest: false,
    storage: false,
    imgproxy: false,
    realtime: false,
  });
  await call('/api/projects/leanproj', { method: 'DELETE', cookie: admin, body: { confirm: 'leanproj' } });
  // Realtime is off unless asked for, and can be turned on later.
  assert.equal(features.get('watched'), false);
  assert.equal((await call('/api/projects/watched/features', { cookie: admin })).json.realtime, false);
  assert.equal(
    (await call('/api/projects/watched/features', { method: 'PUT', cookie: admin, body: { realtime: true } })).json
      .realtime,
    true,
  );
  assert.equal(features.get('watched'), true);
  assert.equal(auto.public, 0);
  assert.equal(auto.url, 'https://watched.example.com/auth/v1/health');
  await call('/api/uptime/auto', { method: 'PUT', cookie: admin, body: { enabled: false } });
  await call('/api/projects/watched', { method: 'DELETE', cookie: admin, body: { confirm: 'watched' } });
  await waitFor(async () =>
    (await call('/api/uptime', { cookie: admin })).json.monitors.every(
      (m: { target: string }) => m.target !== 'project:watched',
    ),
  );

  // Limits: everyone with access reads, admins change.
  assert.equal((await call('/api/projects/demo/limits', { cookie: member })).status, 200);
  assert.equal(
    (await call('/api/projects/demo/limits', { method: 'PUT', cookie: member, body: { cpus: '1' } })).status,
    403,
  );
  assert.equal(
    (
      await call('/api/projects/demo/limits', {
        method: 'PUT',
        cookie: admin,
        body: { memory: { db: '2g' }, cpus: '1.5' },
      })
    ).status,
    200,
  );
  assert.equal(fake.limits.db, '2g');

  // Stats: collected per minute from the agent (nginx mode).
  for (
    let i = 0;
    i < 20 && (await call('/api/projects/demo/stats?range=24h', { cookie: member })).json.total.n === 0;
    i++
  )
    await new Promise((r) => setTimeout(r, 500));
  const st = (await call('/api/projects/demo/stats?range=24h', { cookie: member })).json;
  assert.ok(
    st.total.n >= 10,
    JSON.stringify(st.total) + ' calls: ' + agentCalls.filter((c) => c.includes('stats')).join(','),
  );
  assert.ok(st.api.rest >= 7);

  // App jobs.
  await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'Jobs', slug: 'jobsapp', repoUrl: 'acme/web', domain: 'jobsapp.example.com' },
  });
  await waitApp('jobsapp', member, (j) => j.app.status === 'live');
  assert.equal(
    (
      await call('/api/apps/jobsapp/jobs', {
        method: 'POST',
        cookie: member,
        body: { kind: 'cron', name: 'Bad Name', command: 'x', schedule: '* * * * *' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('/api/apps/jobsapp/jobs', {
        method: 'POST',
        cookie: member,
        body: { kind: 'cron', name: 'gece', command: 'npm run cleanup', schedule: '61 * * * *' },
      })
    ).status,
    400,
  );
  const cron = await call('/api/apps/jobsapp/jobs', {
    method: 'POST',
    cookie: member,
    body: { kind: 'cron', name: 'gece', command: 'npm run cleanup', schedule: '0 3 * * *', tz: 'Europe/Istanbul' },
  });
  assert.equal(cron.status, 201, cron.text);
  const listed = (await call('/api/apps/jobsapp/jobs', { cookie: member })).json.jobs[0];
  assert.match(listed.next[0], /T00:00:00/, '03:00 Istanbul = 00:00 UTC');
  const ran = await call(`/api/apps/jobsapp/jobs/${listed.id}/run`, { method: 'POST', cookie: member });
  assert.equal(ran.json.status, 'ok', ran.text);
  assert.match(jobRuns.at(-1).image, /^hangar-app\/jobsapp:/);
  assert.equal(jobRuns.at(-1).command, 'npm run cleanup');
  const w = await call('/api/apps/jobsapp/jobs', {
    method: 'POST',
    cookie: member,
    body: { kind: 'worker', name: 'kuyruk', command: 'node worker.js', memory: '256m' },
  });
  assert.equal(w.status, 201, w.text);
  const sync = workerSyncs.filter((x) => x.slug === 'jobsapp').at(-1)!;
  assert.deepEqual(sync.body.workers, [{ name: 'kuyruk', command: 'node worker.js', memory: '256m' }]);
  assert.match(sync.body.image, /^hangar-app\/jobsapp:/);
  // A new deploy moves the workers to the new image.
  const n = workerSyncs.length;
  await call('/api/apps/jobsapp/deploy', { method: 'POST', cookie: member });
  for (let i = 0; i < 50 && workerSyncs.length === n; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(workerSyncs.length > n, 'workers synced after deploy');
  assert.equal(
    (await call('/api/cron/preview?expr=*/15%20*%20*%20*%20*&tz=UTC', { cookie: member })).json.next.length,
    3,
  );
  await call('/api/apps/jobsapp', { method: 'DELETE', cookie: member, body: { confirm: 'jobsapp' } });

  // Backup verification: weekly needs the key stored; a run without a key is refused.
  assert.equal(
    (await call('/api/backup-verify/settings', { method: 'PUT', cookie: admin, body: { weekly: true } })).status,
    400,
  );
  // Without backup storage that comes first: there is nothing to verify, key or not.
  for (const body of [{}, { identity: 'AGE-SECRET-KEY-1VERIFYTESTKEYQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ' }]) {
    const r = await call('/api/backup-verify/run', { method: 'POST', cookie: admin, body });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'BACKUPS_NOT_CONFIGURED');
  }
  fake.backupConfigured = true;
  const noKey = await call('/api/backup-verify/run', { method: 'POST', cookie: admin, body: {} });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.json.code, 'BACKUP_KEY_REQUIRED');
  fake.backupConfigured = false;
  assert.equal((await call('/api/backup-verify', { cookie: admin })).json.hasKey, false);

  // PITR switch reaches the agent.
  assert.equal(
    (await call('/api/projects/demo/pitr', { method: 'PUT', cookie: member, body: { enabled: true } })).status,
    200,
  );
  assert.equal(fake.pitrOn, true);
  assert.equal(
    (await call('/api/projects/demo/pitr/restore', { method: 'POST', cookie: member, body: { time: 'nope' } })).status,
    400,
  );
  // Recovery runs to the millisecond: a finer moment is refused, not cut to an earlier one.
  const fine = await call('/api/projects/demo/pitr/restore', {
    method: 'POST',
    cookie: member,
    body: { time: '2026-12-09T10:39:27.123456Z' },
  });
  assert.equal(fine.json.code, 'PITR_TIME_PRECISION');
  const period = await call('/api/projects/demo/pitr/restore', {
    method: 'POST',
    cookie: member,
    body: { time: '2026-12-09T10:39:27.123000Z', generation: '../x' },
  });
  assert.equal(period.json.code, 'PITR_GENERATION_INVALID', 'trailing zeros are fine; the period is checked');
});
