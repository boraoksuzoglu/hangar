// One-click services.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, mcp, waitApp, waitFor } from './harness.ts';
import { member, admin } from './sign-in.ts';
import {
  fakeServices,
  sizeCalls,
  proxyState,
  appDeploys,
  fake,
  agentCalls,
  serviceBackupFails,
  serviceBackupBodies,
} from './state.ts';

test('services: create, connection, link to an app, public port, backup, delete', async () => {
  const tpl = (await call('/api/service-templates', { cookie: member })).json.templates;
  assert.deepEqual(
    tpl.map((t: { id: string }) => t.id),
    ['postgres', 'redis', 'umami'],
  );
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'nope', slug: 'x1x' } })).status,
    400,
  );
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'postgres', slug: 'demo' } }))
      .status,
    409,
    'slug of a project',
  );
  // Sizes: checked against the template; Redis also takes a mode.
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: member,
        body: { template: 'postgres', slug: 'bigdb', size: 'huge' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: member,
        body: { template: 'postgres', slug: 'bigdb', mode: 'cache' },
      })
    ).status,
    400,
    'no modes for postgres',
  );
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: member,
        body: { template: 'umami', slug: 'bigdb', domain: 'b.example.com', size: 'small' },
      })
    ).status,
    400,
    'umami has no sizes here',
  );
  const c = await call('/api/services', {
    method: 'POST',
    cookie: member,
    body: { template: 'postgres', slug: 'maindb', name: 'Main DB', size: 'medium' },
  });
  assert.equal(c.status, 201, c.text);
  assert.equal(c.json.service?.domain, null, 'databases get no address');
  await call('/api/services', {
    method: 'POST',
    cookie: member,
    body: { template: 'redis', slug: 'cache', mode: 'cache' },
  });
  const web = await call('/api/services', {
    method: 'POST',
    cookie: member,
    body: { template: 'umami', slug: 'stats', domain: 'stats.example.com' },
  });
  assert.equal(web.json.service?.domain, 'stats.example.com', web.text);
  // Umami is a ready-made web app (category app; the panel lists it with the apps, under /apps/ready/<slug>).
  assert.equal(web.json.service.category, 'app');
  assert.equal(c.json.service.category, 'database');
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: member,
        body: { template: 'umami', slug: 'ready', domain: 'r.example.com' },
      })
    ).status,
    409,
    '"ready" is kept for the panel route',
  );
  const waitSvc = async (slug: string) => {
    for (let i = 0; i < 50; i++) {
      const j = (await call(`/api/services/${slug}`, { cookie: member })).json;
      if (j.service.status === 'running') return j;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`service ${slug} did not start`);
  };
  const maindb = await waitSvc('maindb');
  await waitSvc('cache');
  const stats = await waitSvc('stats');
  // The size reaches the agent (with the main container's limit, for agents that do not know sizes).
  assert.deepEqual([fakeServices.get('maindb')!.size, fakeServices.get('maindb')!.memory], ['medium', '512m']);
  assert.deepEqual(maindb.size, { size: 'medium', mode: null, memory: '512m' });
  assert.deepEqual(
    [fakeServices.get('cache')!.size, fakeServices.get('cache')!.mode, fakeServices.get('cache')!.memory],
    ['small', 'cache', '128m'],
    'default size: small',
  );
  assert.equal(fakeServices.get('stats')!.size, null, 'templates without sizes get none');
  assert.equal(fakeServices.get('stats')!.memory, '512m');

  // Change the size later (data kept: the agent recreates the containers).
  assert.equal((await call('/api/services/maindb/size', { method: 'PUT', cookie: member, body: {} })).status, 400);
  assert.equal(
    (await call('/api/services/maindb/size', { method: 'PUT', cookie: member, body: { size: 'xl' } })).status,
    400,
  );
  assert.equal(
    (await call('/api/services/stats/size', { method: 'PUT', cookie: member, body: { size: 'large' } })).status,
    400,
  );
  const rs = await call('/api/services/maindb/size', { method: 'PUT', cookie: member, body: { size: 'large' } });
  assert.equal(rs.status, 202, rs.text);
  const resized = await waitSvc('maindb');
  assert.deepEqual(sizeCalls.at(-1), { slug: 'maindb', body: { size: 'large' } });
  assert.deepEqual(resized.size, { size: 'large', mode: null, memory: '1024m' });
  assert.match(resized.service.statusMessage, /Size: large/);
  assert.equal(
    (await call('/api/services/cache/size', { method: 'PUT', cookie: member, body: { size: 'medium', mode: 'data' } }))
      .status,
    202,
  );
  await waitSvc('cache');
  assert.deepEqual(sizeCalls.at(-1), { slug: 'cache', body: { size: 'medium', mode: 'data' } });
  assert.equal(fakeServices.get('cache')!.mode, 'data');
  // MCP: types list their sizes; create and resize with size / mode.
  const st = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'svc' } })).json.token;
  const types = JSON.parse(
    (await mcp(st, 'tools/call', { name: 'service_list_types', arguments: {} })).json.result.content[0].text,
  );
  assert.deepEqual(
    types
      .find((x: { type: string }) => x.type === 'redis')
      .sizes.map((x: { size: string; ram_limit_mb: number }) => `${x.size}:${x.ram_limit_mb}`),
    ['small:128', 'medium:256', 'large:1024'],
  );
  assert.equal(types.find((x: { type: string }) => x.type === 'redis').default_mode, 'data');
  const mc = await mcp(st, 'tools/call', {
    name: 'service_create',
    arguments: { type: 'redis', slug: 'mcpcache', size: 'large', mode: 'cache' },
  });
  assert.ok(!mc.json.result.isError, mc.text);
  await waitSvc('mcpcache');
  assert.deepEqual(
    [fakeServices.get('mcpcache')!.size, fakeServices.get('mcpcache')!.mode, fakeServices.get('mcpcache')!.memory],
    ['large', 'cache', '1024m'],
  );
  const mu = await mcp(st, 'tools/call', { name: 'service_update', arguments: { service: 'mcpcache', size: 'small' } });
  assert.ok(!mu.json.result.isError, mu.text);
  assert.deepEqual(sizeCalls.at(-1), { slug: 'mcpcache', body: { size: 'small' } });
  const mg = JSON.parse(
    (await mcp(st, 'tools/call', { name: 'service_get', arguments: { service: 'mcpcache' } })).json.result.content[0]
      .text,
  );
  assert.deepEqual([mg.size, mg.mode], ['small', 'cache'], 'the mode is kept');
  // An older caller's memory limit becomes the preset that fits it.
  await call('/api/services', {
    method: 'POST',
    cookie: member,
    body: { template: 'postgres', slug: 'memdb', memory: '400m' },
  });
  await waitSvc('memdb');
  assert.deepEqual([fakeServices.get('memdb')!.size, fakeServices.get('memdb')!.memory], ['medium', '512m']);
  for (const slug of ['mcpcache', 'memdb'])
    await call(`/api/services/${slug}`, { method: 'DELETE', cookie: member, body: { confirm: slug } });
  for (let i = 0; i < 50 && (fakeServices.has('mcpcache') || fakeServices.has('memdb')); i++)
    await new Promise((r) => setTimeout(r, 50));
  await call(
    `/api/mcp/tokens/${(await call('/api/mcp/tokens', { cookie: member })).json.tokens.find((t: { name: string }) => t.name === 'svc').id}`,
    { method: 'DELETE', cookie: member },
  );

  assert.equal(stats.service.url, 'https://stats.example.com');
  assert.equal(proxyState['stats.example.com']?.state, 'ok', 'web services get a proxy site');
  assert.equal(fakeServices.get('stats')!.url, 'https://stats.example.com');
  assert.equal((await call('/api/services/maindb', { cookie: admin })).status, 200, 'admin sees all');

  const conn = (await call('/api/services/maindb/connection', { cookie: member })).json;
  assert.match(conn.internalUrl, /hangar-svc-maindb:5432/);
  assert.equal((await call('/api/services/stats/connection', { cookie: member })).json.login.user, 'admin');

  // Link to an app: env and networks reach the deploy.
  const before = appDeploys.length;
  const a = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { slug: 'svcapp', repoUrl: 'acme/web', domain: 'svcapp.example.com', services: ['maindb', 'cache'] },
  });
  assert.equal(a.status, 201, a.text);
  await waitApp('svcapp', member, (j) => j.app.status === 'live');
  const dep = appDeploys[before];
  assert.deepEqual(dep.networks!.sort(), ['hangar-svc-cache', 'hangar-svc-maindb']);
  assert.match(dep.extraEnv.DATABASE_URL, /hangar-svc-maindb/);
  assert.match(dep.extraEnv.REDIS_URL, /hangar-svc-cache/);
  assert.match(dep.extraEnv.MAINDB_URL, /hangar-svc-maindb/);
  const envNames = (await call('/api/apps/svcapp/env', { cookie: member })).json.generated;
  for (const n of ['DATABASE_URL', 'POSTGRES_URL', 'MAINDB_URL', 'REDIS_URL', 'CACHE_URL'])
    assert.ok(envNames.includes(n), n);
  // Where each comes from (names only, never values).
  const envSources = (await call('/api/apps/svcapp/env', { cookie: member })).json.sources;
  assert.deepEqual(envSources, [
    {
      kind: 'service',
      slug: 'maindb',
      name: envSources[0].name,
      names: ['MAINDB_URL', 'DATABASE_URL', 'POSTGRES_URL'],
    },
    { kind: 'service', slug: 'cache', name: envSources[1].name, names: ['CACHE_URL', 'REDIS_URL'] },
  ]);
  assert.ok(!JSON.stringify(envSources).includes('hangar-svc'), 'no connection URLs');
  assert.equal(
    (await call('/api/apps/svcapp', { method: 'PATCH', cookie: member, body: { services: ['stats'] } })).status,
    400,
    'web services cannot be linked',
  );
  assert.deepEqual(
    (await call('/api/services/maindb', { cookie: member })).json.linkedApps.map((x: { slug: string }) => x.slug),
    ['svcapp'],
  );

  // Linked services cannot be deleted.
  const del = await call('/api/services/maindb', { method: 'DELETE', cookie: member, body: { confirm: 'maindb' } });
  assert.equal(del.status, 409);
  await call('/api/apps/svcapp', { method: 'PATCH', cookie: member, body: { services: [] } });

  // Public port toggle (databases only).
  assert.equal(
    (await call('/api/services/maindb/public', { method: 'PUT', cookie: member, body: { public: true } })).json.service
      .public,
    true,
  );
  assert.equal(fakeServices.get('maindb')!.public, true);
  assert.equal(
    (await call('/api/services/stats/public', { method: 'PUT', cookie: member, body: { public: true } })).status,
    400,
  );

  const b = await call('/api/services/maindb/backups', { method: 'POST', cookie: member });
  assert.equal(b.json.backup.status, 'ok', b.text);
  assert.equal((await call('/api/services/maindb/backups', { cookie: member })).json.history[0].trigger, 'manual');

  // Overview counts them; the projects' restore list does not show them.
  assert.equal((await call('/api/overview', { cookie: admin })).json.counts.services, 3);
  for (const slug of ['maindb', 'cache', 'stats']) {
    assert.equal(
      (await call(`/api/services/${slug}`, { method: 'DELETE', cookie: member, body: { confirm: slug } })).status,
      200,
    );
  }
  for (let i = 0; i < 50 && fakeServices.size; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fakeServices.size, 0);
  assert.equal((await call('/api/services/maindb', { cookie: member })).status, 404);
  await call('/api/apps/svcapp', { method: 'DELETE', cookie: member, body: { confirm: 'svcapp' } });
});

test('services: a retried delete still takes the last backup; skipping it is explicit; unknown status stops it', async () => {
  fake.backupConfigured = true;
  const make = async (slug: string) => {
    const r = await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug } });
    assert.equal(r.status, 201, r.text);
    await waitFor(() => fakeServices.has(slug));
    await waitFor(
      async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running',
    );
  };
  const status = async (slug: string) => (await call(`/api/services/${slug}`, { cookie: member })).json.service;
  const del = (slug: string, body: Record<string, unknown> = {}) =>
    call(`/api/services/${slug}`, { method: 'DELETE', cookie: member, body: { confirm: slug, ...body } });
  const backupsOf = (slug: string) => agentCalls.filter((c) => c === `POST /services/${slug}/backup`).length;
  try {
    await make('keepdb');
    serviceBackupFails.add('keepdb');
    assert.equal((await del('keepdb')).status, 200);
    await waitFor(async () => (await status('keepdb'))?.status === 'error');
    assert.match((await status('keepdb')).statusMessage, /last backup failed/);
    assert.equal(backupsOf('keepdb'), 1);
    // The retry of an errored service tries the backup again and keeps the data.
    assert.equal((await del('keepdb')).status, 200);
    await waitFor(() => backupsOf('keepdb') === 2);
    await waitFor(async () => (await status('keepdb'))?.status === 'error');
    assert.ok(fakeServices.has('keepdb'), 'not deleted without its last backup');
    assert.ok(!agentCalls.includes('DELETE /services/keepdb'));
    // The last backup stops its app first; not deleted, it is started again, each time.
    assert.deepEqual(serviceBackupBodies.at(-1), { slug: 'keepdb', body: { freeze: true } });
    assert.equal(agentCalls.filter((c) => c === 'POST /services/keepdb/actions/start').length, 2);
    // Once the backup works, the retry deletes it after the backup.
    serviceBackupFails.delete('keepdb');
    assert.equal((await del('keepdb')).status, 200);
    await waitFor(() => !fakeServices.has('keepdb'));
    assert.equal(backupsOf('keepdb'), 3);

    // Explicitly without a last backup: no backup call, and the audit log says so.
    await make('brokendb');
    serviceBackupFails.add('brokendb');
    await del('brokendb');
    await waitFor(async () => (await status('brokendb'))?.status === 'error');
    assert.equal((await del('brokendb', { skipBackup: true })).status, 200);
    await waitFor(() => !fakeServices.has('brokendb'));
    assert.equal(backupsOf('brokendb'), 1);
    const rows = (await call('/api/audit?limit=200', { cookie: admin })).json.entries as {
      action: string;
      target: string;
      detail: string;
    }[];
    assert.ok(
      rows.some(
        (r) => r.action === 'service.delete' && r.target === 'brokendb' && /without a last backup/.test(r.detail),
      ),
    );

    // The agent cannot say whether backups are set up: nothing is deleted.
    await make('unsuredb');
    fake.backupStatusDown = true;
    assert.equal((await del('unsuredb')).status, 200);
    await waitFor(async () => (await status('unsuredb'))?.status === 'error');
    const st = await status('unsuredb');
    assert.match(st.statusMessage, /Could not read whether backups are set up/);
    assert.ok(fakeServices.has('unsuredb'));
    assert.equal(backupsOf('unsuredb'), 0);
    fake.backupStatusDown = false;
    await del('unsuredb');
    await waitFor(() => !fakeServices.has('unsuredb'));
    assert.equal(backupsOf('unsuredb'), 1);

    // Settings that are there but cannot be used (an incomplete storage
    // configuration, a malformed key), or an answer that is not understood:
    // nothing is deleted, as when the status cannot be read.
    for (const [slug, body, msg] of [
      [
        'halfdb',
        {
          configured: false,
          state: 'invalid',
          problem: 'the storage settings are incomplete (BACKUP_S3_SECRET_ACCESS_KEY not set)',
          bucket: null,
        },
        /cannot be used \(the storage settings are incomplete \(BACKUP_S3_SECRET_ACCESS_KEY not set\)\)/,
      ],
      ['oddanswerdb', { configured: 'yes' }, /Could not read whether backups are set up/],
    ] as const) {
      await make(slug);
      fake.backupStatusBody = body;
      assert.equal((await del(slug)).status, 200);
      await waitFor(async () => (await status(slug))?.status === 'error');
      assert.match((await status(slug)).statusMessage, msg);
      assert.ok(fakeServices.has(slug));
      assert.equal(backupsOf(slug), 0);
      // Explicitly without a last backup: it goes.
      assert.equal((await del(slug, { skipBackup: true })).status, 200);
      await waitFor(() => !fakeServices.has(slug));
      fake.backupStatusBody = null;
    }
  } finally {
    fake.backupConfigured = false;
    fake.backupStatusDown = false;
    fake.backupStatusBody = null;
    serviceBackupFails.clear();
  }
});
