// Restoring a whole server, and persistent folders.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { call, waitFor, drMarker, cli, waitApp, stopCore, startCore } from './harness.ts';
import { member, admin } from './sign-in.ts';
import {
  dir,
  noServiceBackups,
  fakeServices,
  bucketOnly,
  serviceListFails,
  agentCalls,
  appDeploys,
  proxySyncs,
  workerSyncs,
  appFolderData,
  fake,
  appFolderCalls,
  serviceBackupTimes,
} from './state.ts';

test('restore-all: a service without a backup is created empty but not counted as restored', async () => {
  for (const slug of ['drkept', 'drlost']) {
    assert.equal(
      (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug } })).status,
      201,
    );
    await waitFor(
      async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running',
    );
  }
  // As after the agent's install step: the main server's rows are "restoring".
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE services SET status = 'restoring' WHERE slug IN ('drkept', 'drlost')`).run();
  drMarker(rdb);
  rdb.close();
  noServiceBackups.add('drlost');
  try {
    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /service drkept: ok from _services\/drkept\//);
    assert.match(r.out, /service drlost: NO BACKUP, created EMPTY and stopped \(not counted as restored\)/);
    assert.match(r.out, /services 1\/2 \(1 without a backup, created empty\)/);
    const lost = (await call('/api/services/drlost', { cookie: member })).json.service;
    assert.equal(lost.status, 'error', 'kept out of the scheduled backups until someone looks');
    assert.match(lost.statusMessage, /created EMPTY/);
    assert.equal((await call('/api/services/drkept', { cookie: member })).json.service.status, 'running');
  } finally {
    noServiceBackups.clear();
    for (const slug of ['drkept', 'drlost']) {
      await call(`/api/services/${slug}`, { method: 'DELETE', cookie: member, body: { confirm: slug } });
      await waitFor(() => !fakeServices.has(slug));
    }
  }
});

test('without the registry backup: admins see and restore project backups only the bucket has', async () => {
  bucketOnly.set('lostproj', ['2026-12-11/003000Z', '2026-12-10/003000Z']);
  try {
    const sources = (await call('/api/backups/sources', { cookie: admin })).json.sources;
    assert.deepEqual(
      sources.find((x: { slug: string }) => x.slug === 'lostproj'),
      { slug: 'lostproj', n: 2, last: '2026-12-11 00:30:00', bucket: true },
    );
    assert.ok(
      !(await call('/api/backups/sources', { cookie: member })).json.sources.some(
        (x: { slug: string }) => x.slug === 'lostproj',
      ),
      'admins only',
    );
    assert.equal((await call('/api/backups/source/lostproj', { cookie: member })).status, 404);
    const list = (await call('/api/backups/source/lostproj', { cookie: admin })).json.backups;
    assert.deepEqual(
      list.map((b: { prefix: string; trigger: string; bytes: number }) => [b.prefix, b.trigger, b.bytes]),
      [
        ['lostproj/2026-12-11/003000Z', 'bucket', 101],
        ['lostproj/2026-12-10/003000Z', 'bucket', 101],
      ],
    );
    // A backup the bucket does not have is still refused.
    const missing = await cli(
      ['backup', 'restore', 'admin', 'lostproj/2026-12-01/003000Z', 'Lost', 'lostback', 'lost.example.com'],
      'AGE-SECRET-KEY-1LOST\n',
    );
    assert.equal(missing.code, 1, missing.out);
    assert.match(missing.out, /backup not found/i);
    const r = await cli(
      ['backup', 'restore', 'admin', 'lostproj/2026-12-10/003000Z', 'Lost', 'lostback', 'lost.example.com'],
      'AGE-SECRET-KEY-1LOST\n',
    );
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /project lostback: running/);
  } finally {
    bucketOnly.clear();
    await call('/api/projects/lostback', { method: 'DELETE', cookie: admin, body: { confirm: 'lostback' } });
  }
});

test('restore-all: one failure never stops the rest; the staged plan is used; apps wait for what they need', async () => {
  for (const slug of ['drfail', 'drok', 'drplan']) {
    assert.equal(
      (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug } })).status,
      201,
    );
    await waitFor(
      async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running',
    );
  }
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'drdep', slug: 'drdep', repoUrl: 'acme/drdep', domain: 'drdep.example.com', services: ['drfail'] },
  });
  assert.equal(c.status, 201, c.text);
  await waitApp('drdep', member, (j) => j.app.status === 'live');
  // As after the agent's install step: rows "restoring", the plan chosen at
  // stage time and what was stopped, in the restore_all marker.
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE services SET status = 'restoring' WHERE slug IN ('drfail', 'drok', 'drplan')`).run();
  rdb
    .prepare(`UPDATE apps SET status = 'restoring', active_port = NULL, live_deployment_id = NULL WHERE slug = 'drdep'`)
    .run();
  rdb
    .prepare(
      `INSERT INTO kv (key, value) VALUES ('restore_all', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(
      JSON.stringify({
        since: new Date().toISOString(),
        booted: new Date().toISOString(),
        plan: { projects: {}, services: { drplan: '_services/drplan/2026-12-01/000000Z' } },
        stopped: { services: ['drok'] },
      }),
    );
  rdb.close();
  serviceListFails.add('drfail');
  const calls = agentCalls.length;
  const deploys = appDeploys.length;
  try {
    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /service drfail: FAILED, its backups could not be listed/);
    assert.match(r.out, /service drok: ok from _services\/drok\//, 'the next one went on');
    assert.match(r.out, /service drplan: ok from _services\/drplan\/2026-12-01\/000000Z/, 'the staged choice');
    assert.match(r.out, /app drdep: NOT STARTED, waiting for service drfail \(error\)/);
    const mine = agentCalls.slice(calls);
    assert.ok(!mine.includes('POST /services/drfail'), 'not created before its backup is known');
    assert.ok(!mine.includes('GET /service-backups/drplan'), 'the bucket is not listed again');
    assert.ok(mine.includes('POST /services/drok/actions/stop'), 'stopped before the disaster: stopped again');
    assert.equal(appDeploys.length, deploys, 'the app is not deployed');
    const svc = async (slug: string) => (await call(`/api/services/${slug}`, { cookie: member })).json.service;
    assert.equal((await svc('drfail')).status, 'error');
    assert.match((await svc('drfail')).statusMessage, /could not be listed.*not created/);
    assert.equal((await svc('drok')).status, 'stopped');
    assert.equal((await svc('drplan')).status, 'running');
    const app = (await call('/api/apps/drdep', { cookie: member })).json;
    assert.equal(app.app.status, 'failed');
  } finally {
    serviceListFails.clear();
    await call('/api/apps/drdep', { method: 'DELETE', cookie: member, body: { confirm: 'drdep' } });
    for (const slug of ['drfail', 'drok', 'drplan']) {
      await call(`/api/services/${slug}`, {
        method: 'DELETE',
        cookie: member,
        body: { confirm: slug, skipBackup: true },
      });
      await waitFor(() => !fakeServices.has(slug));
    }
  }
});

test('restore-all: databases stay on 127.0.0.1 until their data is back; no deploy starts against one that is not', async () => {
  for (const slug of ['drpub', 'drpubempty']) {
    assert.equal(
      (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'postgres', slug } })).status,
      201,
    );
    await waitFor(
      async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running',
    );
  }
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'drgate', slug: 'drgate', repoUrl: 'acme/drgate', domain: 'drgate.example.com', services: ['drpub'] },
  });
  assert.equal(c.status, 201, c.text);
  await waitApp('drgate', member, (j) => j.app.status === 'live');
  // As after the install step: both were open to the internet.
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE services SET status = 'restoring', public = 1 WHERE slug IN ('drpub', 'drpubempty')`).run();
  drMarker(rdb);
  rdb.close();
  noServiceBackups.add('drpubempty');
  const calls = agentCalls.length;
  try {
    // A deploy while its service is being restored does not start.
    const deploys = appDeploys.length;
    const d = await call('/api/apps/drgate/deploy', { method: 'POST', cookie: member });
    assert.equal(d.status, 202, d.text);
    const j = await waitApp('drgate', member, (x) => x.deployments[0].status === 'cancelled');
    assert.match(j.deployments[0].error, /service drpub \(restoring\) is not back yet/);
    assert.equal(appDeploys.length, deploys);

    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.match(r.out, /service drpub: open to the internet again/);
    assert.match(r.out, /service drpubempty: was open to the internet; kept on 127\.0\.0\.1/);
    const mine = agentCalls.slice(calls);
    const idx = (x: string) => mine.indexOf(x);
    assert.ok(idx('POST /services/drpub/restore') >= 0);
    assert.ok(
      idx('PUT /services/drpub/public') > idx('POST /services/drpub/restore'),
      'opened only after its data is back',
    );
    assert.ok(!mine.includes('PUT /services/drpubempty/public'), 'an empty one stays private');
    const svc = async (slug: string) => (await call(`/api/services/${slug}`, { cookie: member })).json.service;
    assert.equal((await svc('drpub')).public, true);
    assert.equal((await svc('drpubempty')).public, false, 'the registry says what is true');
  } finally {
    noServiceBackups.clear();
    await call('/api/apps/drgate', { method: 'DELETE', cookie: member, body: { confirm: 'drgate' } });
    for (const slug of ['drpub', 'drpubempty']) {
      await call(`/api/services/${slug}`, {
        method: 'DELETE',
        cookie: member,
        body: { confirm: slug, skipBackup: true },
      });
      await waitFor(() => !fakeServices.has(slug));
    }
  }
});

test('restore-all: what did not come back is held: no proxy route, not opened, no deploy or job until accepted', async () => {
  for (const [template, slug, domain] of [
    ['postgres', 'drholddb', undefined],
    ['umami', 'drholdweb', 'drholdweb.example.com'],
  ]) {
    const r = await call('/api/services', { method: 'POST', cookie: member, body: { template, slug, domain } });
    assert.equal(r.status, 201, r.text);
    await waitFor(
      async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running',
    );
  }
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: {
      name: 'drholdapp',
      slug: 'drholdapp',
      repoUrl: 'acme/web',
      domain: 'drholdapp.example.com',
      services: ['drholddb'],
    },
  });
  assert.equal(c.status, 201, c.text);
  await waitApp('drholdapp', member, (j) => j.app.status === 'live');
  const job = await call('/api/apps/drholdapp/jobs', {
    method: 'POST',
    cookie: member,
    body: { kind: 'cron', name: 'nightly', command: 'npm run cleanup', schedule: '0 3 * * *' },
  });
  assert.equal(job.status, 201, job.text);
  const jobId = (await call('/api/apps/drholdapp/jobs', { cookie: member })).json.jobs[0].id;
  // Restored by restore-all, but neither has a backup: created empty.
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE services SET status = 'restoring', public = 1 WHERE slug = 'drholddb'`).run();
  rdb.prepare(`UPDATE services SET status = 'restoring' WHERE slug = 'drholdweb'`).run();
  drMarker(rdb);
  rdb.close();
  noServiceBackups.add('drholddb');
  noServiceBackups.add('drholdweb');
  const svc = async (slug: string) => (await call(`/api/services/${slug}`, { cookie: member })).json.service;
  try {
    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(r.code, 1, r.out);
    assert.equal((await svc('drholddb')).status, 'error');
    assert.ok(
      !proxySyncs.at(-1)!.some((x: { domain: string }) => x.domain === 'drholdweb.example.com'),
      'an empty service is not served',
    );
    // Its workers do not run against it either: a worker added now is synced as none.
    const wk = await call('/api/apps/drholdapp/jobs', {
      method: 'POST',
      cookie: member,
      body: { kind: 'worker', name: 'queue', command: 'node worker.js' },
    });
    assert.equal(wk.status, 201, wk.text);
    assert.deepEqual(workerSyncs.filter((x) => x.slug === 'drholdapp').at(-1)?.body, { workers: [] });
    // Whatever its status says, nothing reaches it yet.
    const open = await call('/api/services/drholddb/public', { method: 'PUT', cookie: member, body: { public: true } });
    assert.equal(open.status, 409, open.text);
    assert.equal(open.json.code, 'SERVICE_RECOVERY_INCOMPLETE');
    const ran = await call(`/api/apps/drholdapp/jobs/${jobId}/run`, { method: 'POST', cookie: member });
    assert.equal(ran.status, 409, ran.text);
    assert.equal(ran.json.code, 'APP_RECOVERY_INCOMPLETE');
    assert.equal((await call('/api/apps/drholdapp/actions/stop', { method: 'POST', cookie: member })).status, 200);
    const start = await call('/api/apps/drholdapp/actions/start', { method: 'POST', cookie: member });
    assert.equal(start.status, 409, start.text);
    assert.equal(start.json.code, 'APP_RECOVERY_INCOMPLETE');
    const deploys = appDeploys.length;
    assert.equal((await call('/api/apps/drholdapp/deploy', { method: 'POST', cookie: member })).status, 202);
    const j = await waitApp('drholdapp', member, (x) => x.deployments[0].status === 'cancelled');
    assert.match(j.deployments[0].error, /disaster recovery did not bring back service drholddb/);
    assert.equal(appDeploys.length, deploys, 'a manual deploy does not start against it either');
    // A sync for any other reason (a new address) leaves it out too.
    const syncs = proxySyncs.length;
    const other = await call('/api/services/drholdweb', {
      method: 'PATCH',
      cookie: member,
      body: { domain: 'drheldweb.example.com' },
    });
    assert.equal(other.status, 200, other.text);
    assert.ok(proxySyncs.length > syncs);
    assert.ok(!proxySyncs.at(-1)!.some((x: { domain: string }) => x.domain === 'drheldweb.example.com'));

    // Started by hand: accepted as it is, served and openable again.
    for (const slug of ['drholddb', 'drholdweb']) {
      assert.equal((await call(`/api/services/${slug}/actions/start`, { method: 'POST', cookie: member })).status, 200);
      await waitFor(async () => (await svc(slug)).status === 'running');
    }
    await waitFor(() => proxySyncs.at(-1)!.some((x: { domain: string }) => x.domain === 'drheldweb.example.com'));
    assert.equal(
      (await call('/api/services/drholddb/public', { method: 'PUT', cookie: member, body: { public: true } })).status,
      200,
    );
    const ok = await call(`/api/apps/drholdapp/jobs/${jobId}/run`, { method: 'POST', cookie: member });
    assert.equal(ok.json.status, 'ok', ok.text);
    assert.equal((await call('/api/apps/drholdapp/actions/start', { method: 'POST', cookie: member })).status, 200);
    assert.deepEqual(
      workerSyncs
        .filter((x) => x.slug === 'drholdapp')
        .at(-1)
        ?.body.workers.map((w: { name: string }) => w.name),
      ['queue'],
      'accepted: its workers run',
    );
  } finally {
    noServiceBackups.clear();
    await call('/api/apps/drholdapp', { method: 'DELETE', cookie: member, body: { confirm: 'drholdapp' } });
    for (const slug of ['drholddb', 'drholdweb']) {
      await call(`/api/services/${slug}`, {
        method: 'DELETE',
        cookie: member,
        body: { confirm: slug, skipBackup: true },
      });
      await waitFor(() => !fakeServices.has(slug));
    }
  }
});

test('restore-all: the core restart between install and dr apply keeps what is to be restored', async () => {
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug: 'drboot' } }))
      .status,
    201,
  );
  await waitFor(
    async () => (await call('/api/services/drboot', { cookie: member })).json.service?.status === 'running',
  );
  // ./hangar restore-all: the core stops, the agent's install step puts the
  // registry in place (rows "restoring", the restore_all marker), the core starts.
  await stopCore();
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE services SET status = 'restoring' WHERE slug = 'drboot'`).run();
  rdb
    .prepare(`INSERT INTO kv (key, value) VALUES ('restore_all', ?)`)
    .run(JSON.stringify({ since: new Date().toISOString() }));
  rdb.close();
  await startCore();
  // Started once more before dr apply (a --resume, a crash): still waiting.
  await stopCore();
  await startCore();
  try {
    const svc = (await call('/api/services/drboot', { cookie: member })).json.service;
    assert.equal(svc.status, 'restoring', `the boot reset must not undo the staged restore: ${svc.statusMessage}`);
    assert.equal((await cli(['dr', 'pending'])).out.trim(), 'waiting');
    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /service drboot: ok from _services\/drboot\//);
    assert.match(r.out, /done: projects 0\/0, services 1\/1/);
    assert.equal((await call('/api/services/drboot', { cookie: member })).json.service.status, 'running');
    const check = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    assert.equal(
      check.prepare(`SELECT value FROM kv WHERE key = 'restore_all'`).get(),
      undefined,
      'dr apply removes the marker',
    );
    check.close();
    // Nothing waits any more: a second dr apply refuses (no "0/0, done").
    assert.equal((await cli(['dr', 'pending'])).out.trim(), 'no');
    const again = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(again.code, 1, again.out);
    assert.match(again.out, /no restore-all is waiting to be applied/);
  } finally {
    await call('/api/services/drboot', { method: 'DELETE', cookie: member, body: { confirm: 'drboot' } });
    await waitFor(() => !fakeServices.has('drboot'));
  }
});

test('persistent folders: the setting, their data, backups, restore and deletion', async () => {
  const slug = 'keeps';
  const at = `/api/apps/${slug}`;
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: {
      name: 'Keeps',
      slug,
      repoUrl: 'acme/keeps',
      domain: 'keeps.example.com',
      folders: ['/app/uploads/', '/app/uploads', '/data'],
    },
  });
  assert.equal(c.status, 201, c.text);
  await waitApp(slug, member, (j) => j.app.status === 'live');
  assert.deepEqual((appDeploys.at(-1) as any).folders, ['/app/uploads', '/data']);
  const patch = (folders: unknown) => call(at, { method: 'PATCH', cookie: member, body: { folders } });
  for (const [folders, code] of [
    [['/app'], 'APP_FOLDER_INVALID'],
    [null, 'APP_FOLDER_INVALID'],
    [[1], 'APP_FOLDER_INVALID'],
    [['/etc'], 'APP_FOLDER_INVALID'],
    [['/app/../x'], 'APP_FOLDER_INVALID'],
    [['uploads'], 'APP_FOLDER_INVALID'],
    [['/data', '/data/sub'], 'APP_FOLDER_NESTED'],
    [Array.from({ length: 11 }, (_, i) => `/d${i}`), 'APP_FOLDERS_TOO_MANY'],
  ] as const) {
    const r = await patch(folders);
    assert.deepEqual([r.status, r.json.code], [400, code], r.text);
  }

  appFolderData.set(slug, [
    { path: '/app/uploads', bytes: 2048, used: true },
    { path: '/old', bytes: 1024, used: false },
  ]);
  assert.deepEqual((await patch(['/app/uploads', '/new'])).json.app.folders, ['/app/uploads', '/new']);
  const listed = (await call(`${at}/folders`, { cookie: member })).json;
  assert.deepEqual(listed.folders, [
    { path: '/app/uploads', bytes: 2048, used: true, pending: false },
    { path: '/new', bytes: null, used: false, pending: true },
    { path: '/old', bytes: 1024, used: false, pending: false },
  ]);

  // Only data the app does not use, and only by its name.
  const del = (path: string, confirm = path) =>
    call(`${at}/folders`, { method: 'DELETE', cookie: member, body: { path, confirm } });
  assert.equal((await del('/app/uploads')).json.code, 'APP_FOLDER_IN_USE');
  assert.equal((await del('/old', 'old')).json.code, 'APP_FOLDER_CONFIRM_MISMATCH');
  assert.equal((await del('/nope')).json.code, 'APP_FOLDER_NOT_FOUND');
  assert.equal((await del('/old')).status, 200);

  const b = await call(`${at}/folders/backups`, { method: 'POST', cookie: member });
  assert.deepEqual([b.json.backup.status, b.json.backup.bytes], ['ok', 2048], b.text);
  const source = b.json.backup.prefix as string;
  const restore = (body: object, cookie = member) => call(`${at}/folders/restore`, { method: 'POST', cookie, body });
  const identity = 'AGE-SECRET-KEY-1TEST';
  assert.equal((await restore({ source })).json.code, 'BACKUP_KEY_REQUIRED');
  assert.equal((await restore({ source: '_services/x/2026-12-20/003000Z', identity })).json.code, 'BACKUP_INVALID');
  // Another app's backup only for someone who can open that app.
  assert.equal((await restore({ source: '_apps/notmine/2026-12-20/003000Z', identity })).json.code, 'BACKUP_NOT_FOUND');
  fake.appFoldersFail = 'restore';
  assert.equal((await restore({ source, identity })).status, 400);
  fake.appFoldersFail = null;
  const last = async () => (await call(`${at}/folders`, { cookie: member })).json.restore;
  assert.match(JSON.stringify(await last()), /"error".*damaged/);
  assert.equal((await restore({ source, identity })).status, 200);
  assert.equal((await last()).state, 'ok');
  assert.deepEqual(appFolderCalls.at(-1)!.body.folders, ['/app/uploads', '/new']);
  // A backup an earlier app of this name left behind: neither listed nor restored for a member.
  const old = '_apps/keeps/2020-01-01/003000Z';
  const odb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  odb
    .prepare(`INSERT INTO backups (project_slug, status, trigger, prefix, started_at) VALUES (?, 'ok', 'manual', ?, ?)`)
    .run(`app:${slug}`, old, '2020-01-01 00:30:00');
  odb.close();
  assert.ok(!(await call(`${at}/folders`, { cookie: member })).text.includes(old));
  assert.equal((await restore({ source: old, identity })).json.code, 'BACKUP_NOT_FOUND');
  assert.equal((await restore({ source: old, identity }, admin)).status, 200);
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const trail = rdb.prepare(`SELECT target, detail FROM audit WHERE action = 'app.restore'`).all();
  rdb.close();
  assert.ok(trail.length && !JSON.stringify(trail).includes('AGE-SECRET'), 'the key is not in the audit log');

  const settings = (await call('/api/backup-settings', { cookie: admin })).json;
  assert.equal(settings.items.find((i: any) => i.key === `app:${slug}`).last.status, 'ok');
  assert.equal(
    (await call('/api/backups/sources', { cookie: admin })).text.includes(`app:${slug}`),
    false,
    'not a project to restore',
  );

  // The last backup fails: the app stays, until that is accepted.
  const was = fake.backupConfigured;
  fake.backupConfigured = true;
  fake.appFoldersFail = 'backup';
  try {
    const no = await call(at, { method: 'DELETE', cookie: member, body: { confirm: slug } });
    assert.deepEqual([no.status, no.json.code], [502, 'APP_LAST_BACKUP_FAILED'], no.text);
    assert.equal((await call(at, { cookie: member })).status, 200);
    assert.equal(appFolderCalls.at(-1)!.body.all, true, 'also what is off the list');
    const yes = await call(at, { method: 'DELETE', cookie: member, body: { confirm: slug, skipBackup: true } });
    assert.equal(yes.status, 200, yes.text);
  } finally {
    fake.appFoldersFail = null;
    fake.backupConfigured = was;
    appFolderData.delete(slug);
  }
});

test('restore-all: persistent folders come back before the app starts; without them it does not', async () => {
  for (const slug of ['drkeep', 'drlost', 'drnone']) {
    const body = { name: slug, slug, repoUrl: `acme/${slug}`, domain: `${slug}.example.com`, folders: ['/data'] };
    const c = await call('/api/apps', { method: 'POST', cookie: admin, body });
    assert.equal(c.status, 201, c.text);
    await waitApp(slug, admin, (j) => j.app.status === 'live');
  }
  const run = async (slug: string) => {
    const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    rdb
      .prepare(`UPDATE apps SET status = 'restoring', live_deployment_id = NULL, active_port = NULL WHERE slug = ?`)
      .run(slug);
    drMarker(rdb);
    rdb.close();
    return cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
  };
  const kept = [{ path: '/data', bytes: 10, used: true }];
  try {
    appFolderData.set('drkeep', kept);
    const calls = agentCalls.length;
    const ok = await run('drkeep');
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /app drkeep: persistent folders from _apps\/drkeep\/2026-12-20\/003000Z/);
    const mine = agentCalls.slice(calls);
    const [data, deploy] = ['/folders/restore', '/deploy'].map((x) => mine.indexOf(`POST /apps/drkeep${x}`));
    assert.ok(data >= 0 && deploy > data, mine.join('\n'));
    const j = (await call('/api/apps/drkeep', { cookie: admin })).json;
    assert.equal(j.app.status, 'live');
    assert.ok(!j.deployments.some((d: any) => /persistent folders/.test(d.error ?? '')), 'no failure left behind');

    appFolderData.set('drlost', kept);
    fake.appFoldersFail = 'restore';
    const deploys = appDeploys.length;
    const lost = await run('drlost');
    assert.equal(lost.code, 1, lost.out);
    assert.match(lost.out, /app drlost: NOT STARTED, its persistent folders were not restored: .*damaged/);
    assert.match(lost.out, /apps 0\/1/);
    assert.equal(appDeploys.length, deploys, 'not started with empty folders');
    const l = (await call('/api/apps/drlost', { cookie: admin })).json;
    assert.equal(l.app.status, 'failed');
    assert.match(l.deployments[0].error, /damaged.*Folders page/);
    fake.appFoldersFail = null;
    // Held: no deploy by itself, no backup of what is there now; restored, it is free again.
    const held = () => {
      const h = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
      const r = h.prepare(`SELECT folders_hold FROM apps WHERE slug = 'drlost'`).get() as { folders_hold: number };
      h.close();
      return r.folders_hold;
    };
    assert.equal(held(), 1);
    await call('/api/apps/drlost/env', { method: 'PUT', cookie: admin, body: { values: { A: '1' }, redeploy: true } });
    await waitApp('drlost', admin, (x) => x.deployments[0].status === 'cancelled');
    assert.equal(appDeploys.length, deploys, 'an automatic deploy does not start it');
    const source = '_apps/drlost/2026-12-20/003000Z';
    const fixed = await call('/api/apps/drlost/folders/restore', {
      method: 'POST',
      cookie: admin,
      body: { source, identity: 'AGE-SECRET-KEY-1DRTEST' },
    });
    assert.equal(fixed.status, 200, fixed.text);
    assert.equal(held(), 0);

    const none = await run('drnone');
    assert.equal(none.code, 1, none.out);
    assert.match(none.out, /app drnone: NOT STARTED, there is NO BACKUP of its persistent folders \(\/data\)/);
    await call('/api/apps/drnone/deploy', { method: 'POST', cookie: admin });
    await waitApp('drnone', admin, (x) => x.app.status === 'live'); // accepted by hand
  } finally {
    fake.appFoldersFail = null;
    appFolderData.clear();
    for (const slug of ['drkeep', 'drlost', 'drnone'])
      await call(`/api/apps/${slug}`, { method: 'DELETE', cookie: admin, body: { confirm: slug } });
  }
});

test('restore-all --rehearsal: restored apps are held, not built or started', async () => {
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'DR held', slug: 'drheld', repoUrl: 'acme/web', domain: 'drheld.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('drheld', admin, (j) => j.app.status === 'live');
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb
    .prepare(
      `UPDATE apps SET status = 'restoring', live_deployment_id = NULL, active_port = NULL WHERE slug = 'drheld'`,
    )
    .run();
  rdb
    .prepare(`INSERT INTO kv (key, value) VALUES ('rehearsal', ?)`)
    .run(JSON.stringify({ since: new Date().toISOString() }));
  drMarker(rdb);
  try {
    const deploys = appDeploys.length;
    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /app drheld: held \(rehearsal mode\)/);
    assert.match(r.out, /apps 0\/1 \(1 held until rehearsal mode is ended\)/);
    assert.equal(appDeploys.length, deploys, 'nothing was built');
    assert.equal((await call('/api/apps/drheld', { cookie: admin })).json.app.status, 'restoring');
  } finally {
    rdb.prepare(`DELETE FROM kv WHERE key = 'rehearsal'`).run();
    rdb.close();
    await call('/api/apps/drheld', { method: 'DELETE', cookie: admin, body: { confirm: 'drheld' } });
  }
});

test('restore-all --at: every service from its backup at or before that moment; apps from the commit that was live', async () => {
  const LIVE = 'c'.repeat(40);
  const GONE = 'd'.repeat(40);
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug: 'drat' } })).status,
    201,
  );
  await waitFor(async () => (await call('/api/services/drat', { cookie: member })).json.service?.status === 'running');
  for (const [slug, repoUrl] of [
    ['drapp', 'acme/drapp'],
    ['drgone', 'acme/gonecommit'],
  ]) {
    const c = await call('/api/apps', {
      method: 'POST',
      cookie: member,
      body: { name: slug, slug, repoUrl, domain: `${slug}.example.com` },
    });
    assert.equal(c.status, 201, c.text);
    await waitApp(slug, member, (j) => j.app.status === 'live');
  }
  // As in the restored registry: the live deployments' commits, everything "restoring".
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  for (const [slug, sha] of [
    ['drapp', LIVE],
    ['drgone', GONE],
  ])
    rdb
      .prepare(
        `UPDATE deployments SET commit_sha = ? WHERE status = 'live' AND app_id = (SELECT id FROM apps WHERE slug = ?)`,
      )
      .run(sha, slug);
  rdb.prepare(`UPDATE services SET status = 'restoring' WHERE slug = 'drat'`).run();
  rdb
    .prepare(
      `UPDATE apps SET status = 'restoring', active_port = NULL, live_deployment_id = NULL WHERE slug IN ('drapp', 'drgone')`,
    )
    .run();
  drMarker(rdb);
  rdb.close();
  serviceBackupTimes.set('drat', ['2026-12-11/003000Z', '2026-12-10/003000Z', '2026-12-09/003000Z']);
  const deploys = appDeploys.length;
  try {
    assert.equal((await cli(['dr', 'apply', '--at', 'nonsense'], 'AGE-SECRET-KEY-1DRTEST\n')).code, 1);
    const r = await cli(['dr', 'apply', '--at', '2026-12-10/003012Z'], 'AGE-SECRET-KEY-1DRTEST\n');
    // drgone's live commit is gone, and its branch is newer than --at: not built.
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /point in time: 2026-12-10\/003012Z/);
    assert.match(r.out, /service drat: ok from _services\/drat\/2026-12-10\/003000Z/, 'not the newer one of the 11th');
    const mine = appDeploys.slice(deploys);
    const drapp = mine.filter((d) => d.repoUrl.endsWith('/drapp'));
    assert.equal(drapp.length, 1);
    assert.equal((drapp[0] as any).commit, LIVE);
    assert.match((drapp[0] as any).notes[0], /disaster recovery: building the commit that was live/);
    assert.match(r.out, /app drapp: live \(commit cccccccccccc\)/);
    // The live commit is gone from the repository: with --at the branch (newer
    // than that moment) is not built in its place, and the log says so.
    const gone = mine.filter((d) => d.repoUrl.includes('gonecommit'));
    assert.deepEqual(
      gone.map((d) => (d as any).commit),
      [GONE],
    );
    assert.match(
      r.out,
      /app drgone: the live commit dddddddddddd is gone from the repository; not building main \(newer than 2026-12-10\/003012Z\)/,
    );
    // The cutoff stays for a joined server rebuilt later.
    const kv = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    const cut = JSON.parse((kv.prepare(`SELECT value FROM kv WHERE key = 'restore_all_cutoff'`).get() as any).value);
    kv.close();
    assert.equal(cut.at, '2026-12-10/003012Z');
    assert.match(cut.applied, /^\d{4}-\d{2}-\d{2}\/\d{6}Z$/);
  } finally {
    serviceBackupTimes.clear();
    const kv = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    kv.prepare(`DELETE FROM kv WHERE key = 'restore_all_cutoff'`).run();
    kv.close();
    await call('/api/services/drat', { method: 'DELETE', cookie: member, body: { confirm: 'drat' } });
    await waitFor(() => !fakeServices.has('drat'));
    for (const slug of ['drapp', 'drgone'])
      await call(`/api/apps/${slug}`, { method: 'DELETE', cookie: member, body: { confirm: slug } });
  }
});
