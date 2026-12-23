// Failover, and Storage files in a bucket.

import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import assert from 'node:assert/strict';
import { dir } from './state.ts';
import { admin, member } from './sign-in.ts';
import { call, waitFor } from './harness.ts';

test('failover: only admins, only between paired servers, and a protected app is left alone', async () => {
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'));
  const adminId = (reg.prepare(`SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`).get() as { id: number })
    .id;
  reg
    .prepare(
      `INSERT INTO apps (slug, name, owner_id, repo_url, domain, port_a, port_b, status) VALUES ('fo-app', 'FO', ?, '', 'fo.example.org', 54920, 54921, 'live')`,
    )
    .run(adminId);
  const get = (p: string, cookie = admin) => call(`/api${p}`, { cookie });
  assert.deepEqual((await get('/failover')).json, { defaultPort: 7443, pairs: [] });
  assert.equal((await get('/failover', member)).status, 403);
  assert.equal((await get('/apps/fo-app/failover', member)).status, 404);
  assert.deepEqual((await get('/apps/fo-app/failover')).json, {
    paired: false,
    standby: null,
    obstacle: null,
    together: [],
    group: null,
    filesOnDisk: [],
    folders: [],
  });
  assert.equal((await get('/failover/servers', member)).status, 403);
  const free = (await get('/failover/servers')).json.servers;
  assert.deepEqual([free[0].name, free[0].online], ['main', true]);
  const send = (method: string, p: string, body: unknown = {}, cookie = admin) =>
    call(`/api${p}`, { method, cookie, body });
  assert.equal((await send('PUT', '/apps/fo-app/failover', {}, member)).status, 403);
  assert.equal((await get('/failover/panel', member)).status, 403);
  for (const [method, p] of [
    ['PUT', '/failover/panel'],
    ['DELETE', '/failover/panel'],
    ['POST', '/failover/panel/switch'],
  ])
    assert.equal((await send(method, p, {}, member)).status, 403, `${method} ${p}`);
  assert.equal((await send('PUT', '/failover/panel')).json.code, 'FAILOVER_NOT_PAIRED');
  assert.equal((await send('PUT', '/apps/fo-app/failover')).json.code, 'FAILOVER_NOT_PAIRED');
  assert.equal((await send('POST', '/apps/fo-app/failover/switch')).json.code, 'FAILOVER_NOT_PROTECTED');
  assert.equal((await send('POST', '/failover/pairs', { a: 'main', b: 'main' })).json.code, 'FAILOVER_SAME_SERVER');

  // A pair whose other server is away: the app stays protected and cannot be taken out from under it.
  reg.exec(`
    INSERT INTO servers (id, name, token_hash) VALUES (990, 'fo-node', 'fo');
    INSERT INTO failover_pairs (id, tag, server_a, server_b, host_a, host_b, port, key_enc) VALUES (99, 'pfo', NULL, 990, '192.0.2.1', '192.0.2.2', 7443, 'x');
    INSERT INTO failover_groups (id, tag, pair_id, home) VALUES (99, 'gfo', 99, NULL);
    INSERT INTO failover_members (group_id, kind, slug) VALUES (99, 'app', 'fo-app');
  `);
  assert.ok(
    !(await get('/failover/servers')).json.servers.some((s: { name: string }) => ['main', 'fo-node'].includes(s.name)),
  );
  const g = (await get('/apps/fo-app/failover')).json.group;
  assert.equal(g.standby, 'fo-node');
  assert.ok(g.problems.includes('standby-unreachable'), JSON.stringify(g));
  const refused = async (method: string, p: string, body?: unknown) => (await send(method, p, body)).json.code;
  assert.equal(await refused('DELETE', '/apps/fo-app', { confirm: 'fo-app' }), 'FAILOVER_PROTECTED');
  assert.equal(await refused('POST', '/apps/fo-app/move', { server: 'fo-node' }), 'FAILOVER_PROTECTED');
  assert.equal(await refused('PATCH', '/apps/fo-app', { catchAll: true }), 'FAILOVER_PROTECTED');
  assert.equal(await refused('DELETE', '/servers/990'), 'SERVER_IN_FAILOVER_PAIR');
  assert.equal(await refused('DELETE', '/failover/pairs/99'), 'FAILOVER_PAIR_IN_USE');
  // Its records in the backup storage: no keys of their own to renew.
  const keys = { accessKeyId: 'trial-key-1', secretAccessKey: 'trial-secret' };
  assert.equal((await get('/failover')).json.pairs[0].bucket, null);
  assert.equal((await send('PUT', '/failover/pairs/99/keys', keys, member)).status, 403);
  assert.equal(await refused('PUT', '/failover/pairs/98/keys', keys), 'FAILOVER_PAIR_NOT_FOUND');
  assert.equal(await refused('PUT', '/failover/pairs/99/keys', keys), 'FAILOVER_BUCKET_NOT_OWN');
  reg.exec(`
    DELETE FROM failover_members; DELETE FROM failover_groups; DELETE FROM failover_pairs;
    DELETE FROM servers WHERE id = 990; DELETE FROM apps WHERE slug = 'fo-app';
  `);
  reg.close();
});

test("a project's Storage files: admins move them to a bucket and back", async () => {
  const made = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Files', slug: 'filesproj', domain: 'files.example.com' },
  });
  assert.ok(made.status < 300, made.text);
  await waitFor(
    async () => (await call('/api/projects/filesproj', { cookie: admin })).json.project.status === 'running',
  );
  const url = '/api/projects/filesproj/files';
  const move = (body: unknown, cookie = admin) => call(`${url}/move`, { method: 'POST', cookie, body });
  const bucket = { to: 'bucket', endpoint: 'https://s3.example.com', bucket: 'demo-files', accessKeyId: 'key' };
  assert.equal((await call(url, { cookie: member })).json.code, 'ADMIN_REQUIRED');
  assert.equal((await move({ to: 'disk' }, member)).json.code, 'ADMIN_REQUIRED');
  assert.equal((await call(url, { cookie: admin })).json.backend, 'disk');
  assert.equal((await move({ to: 'moon' })).json.code, 'STORAGE_WHERE');
  const no = await move({ ...bucket, secretAccessKey: 'wrong' });
  assert.deepEqual([no.status, no.json.code], [400, 'STORAGE_BUCKET_REFUSED']);
  assert.equal((await move({ ...bucket, secretAccessKey: 'right' })).status, 202);
  await waitFor(async () => !(await call(url, { cookie: admin })).json.moving);
  const now = (await call(url, { cookie: admin })).json;
  assert.deepEqual([now.backend, now.last.copied, now.last.error], ['bucket', 3, null]);
  assert.ok(!(await call('/api/audit', { cookie: admin })).text.includes('right'));
  await move({ to: 'disk' });
  await waitFor(async () => (await call(url, { cookie: admin })).json.backend === 'disk');
});
