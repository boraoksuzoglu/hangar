// Quotas.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, cookieOf, waitApp, waitFor, mcp } from './harness.ts';
import { member, admin } from './sign-in.ts';
import { appDeploys, fakeServices, projectBodies, fake, CORE_PORT } from './state.ts';

test('quotas: counts, memory, CPU ceiling, allowed servers and domains, soft disk, admin unrestricted, MCP', async () => {
  // Defaults for new members; a member cannot set them.
  assert.equal(
    (await call('/api/quota-defaults', { method: 'PUT', cookie: member, body: { quota: null } })).status,
    403,
  );
  let r = await call('/api/quota-defaults', {
    method: 'PUT',
    cookie: admin,
    body: { quota: { preset: 'small', cpuTotal: 2, domains: ['*.friends.example.com'] } },
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(
    [
      r.json.defaults.preset,
      r.json.defaults.apps,
      r.json.defaults.memoryMb,
      r.json.defaults.cpuMax,
      r.json.defaults.cpuTotal,
    ],
    ['custom', 2, 1024, 1, 2],
  );
  assert.equal(
    (await call('/api/quota-defaults', { method: 'PUT', cookie: admin, body: { quota: { apps: -1 } } })).status,
    400,
  );
  assert.equal(
    (await call('/api/quota-defaults', { method: 'PUT', cookie: admin, body: { quota: { cpuMax: 0.01 } } })).status,
    400,
  );
  assert.equal(
    (
      await call('/api/quota-defaults', {
        method: 'PUT',
        cookie: admin,
        body: { quota: { domains: ['not a domain'] } },
      })
    ).status,
    400,
  );
  // A new member gets them; existing members stay unlimited; admins are never limited.
  const inv = await call('/api/users/invite', { method: 'POST', cookie: admin, body: { email: 'friend@example.com' } });
  const acc = await call('/api/invites/accept', {
    method: 'POST',
    body: { token: inv.json.url.split('#token=')[1], password: 'friend-password-1' },
  });
  assert.equal(acc.status, 200, acc.text);
  const friend = cookieOf(acc.setCookie);
  let mine = (await call('/api/me/quota', { cookie: friend })).json;
  assert.deepEqual(
    [mine.unlimited, mine.quota.preset, mine.quota.memoryMb, mine.cpuDefault, mine.usage.apps],
    [false, 'custom', 1024, 1, 0],
  );
  assert.equal((await call('/api/me/quota', { cookie: member })).json.unlimited, true);
  assert.equal((await call('/api/me/quota', { cookie: admin })).json.unlimited, true);
  const listed = (await call('/api/users', { cookie: admin })).json;
  const friendRow = listed.users.find((u: { email: string }) => u.email === 'friend@example.com');
  assert.equal(friendRow.quota.apps, 2);
  assert.deepEqual(Object.keys(listed.presets), ['small', 'medium', 'large']);
  assert.equal(listed.users.find((u: { role: string }) => u.role === 'admin').unlimited, true);
  const adminId = listed.users.find((u: { role: string }) => u.role === 'admin').id;
  assert.equal(
    (await call(`/api/users/${adminId}/quota`, { method: 'PUT', cookie: admin, body: { quota: { preset: 'small' } } }))
      .status,
    400,
    'admins have no quota',
  );

  // Domains: only under the allowed suffixes, for main and redirect domains.
  const appBody = { name: 'F1', slug: 'fapp1', repoUrl: 'acme/web' };
  r = await call('/api/apps', { method: 'POST', cookie: friend, body: { ...appBody, domain: 'fapp1.example.com' } });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'QUOTA_DOMAIN_NOT_ALLOWED');
  assert.deepEqual(r.json.params, {
    owner: 'friend@example.com',
    domain: 'fapp1.example.com',
    allowed: '*.friends.example.com',
  });
  r = await call('/api/apps', {
    method: 'POST',
    cookie: friend,
    body: { ...appBody, domain: 'fapp1.friends.example.com', redirectDomains: ['www.fapp1.example.com'] },
  });
  assert.equal(r.status, 403, 'redirect domain outside the suffix');
  r = await call('/api/apps', {
    method: 'POST',
    cookie: friend,
    body: { ...appBody, domain: 'fapp1.friends.example.com', redirectDomains: ['www.fapp1.friends.example.com'] },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.app.cpus, 1, 'the CPU ceiling is the default');
  await waitApp('fapp1', friend, (j) => j.app.status === 'live');
  assert.equal((appDeploys.at(-1) as any).cpus, 1, 'sent to the agent');
  assert.equal(
    (
      await call('/api/apps/fapp1', {
        method: 'PATCH',
        cookie: friend,
        body: { redirectDomains: ['fapp1.example.org'] },
      })
    ).status,
    403,
  );
  assert.equal(
    (await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { domain: 'friends.example.com' } }))
      .status,
    403,
    '*.x does not cover x',
  );

  // CPU: at most the ceiling, never without a limit.
  r = await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { cpus: 2 } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_CPU_PER_RESOURCE');
  assert.equal(r.json.params.max, 1);
  assert.equal(
    (await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { cpus: null } })).json.code,
    'QUOTA_CPU_LIMIT_REQUIRED',
  );
  assert.equal((await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { cpus: '0,5' } })).status, 200);
  assert.equal(
    (await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { cpus: 'lots' } })).status,
    400,
  );
  // Memory: the total of the running resources.
  r = await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { memory: '2g' } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_MEMORY_LIMIT');
  assert.deepEqual(r.json.params, { owner: 'friend@example.com', limit: '1 GB', used: '0 MB', requested: '2 GB' });
  assert.equal(
    (await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { memory: '512m', name: 'F1 again' } }))
      .status,
    200,
    'unchanged memory is no change',
  );
  // A worker counts too.
  r = await call('/api/apps/fapp1/jobs', {
    method: 'POST',
    cookie: friend,
    body: { kind: 'worker', name: 'big', command: 'node w.js', memory: '768m' },
  });
  assert.equal(r.status, 403, r.text);
  r = await call('/api/apps', {
    method: 'POST',
    cookie: friend,
    body: { name: 'F2', slug: 'fapp2', repoUrl: 'acme/web', domain: 'fapp2.friends.example.com', memory: '256m' },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.app.cpus, 1);
  await waitApp('fapp2', friend, (j) => j.app.status === 'live');
  // Count: at most 2 apps.
  r = await call('/api/apps', {
    method: 'POST',
    cookie: friend,
    body: { name: 'F3', slug: 'fapp3', repoUrl: 'acme/web', domain: 'fapp3.friends.example.com', memory: '64m' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_APPS_LIMIT');
  assert.equal(r.json.params.max, 2);

  // Services: no unlimited size with a memory quota; size within the memory left.
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: friend,
        body: { template: 'postgres', slug: 'fcache', size: 'unlimited' },
      })
    ).json.code,
    'QUOTA_UNLIMITED_SIZE_NOT_ALLOWED',
  );
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: friend,
        body: { template: 'redis', slug: 'fcache', size: 'large' },
      })
    ).json.code,
    'QUOTA_MEMORY_LIMIT',
  );
  r = await call('/api/services', { method: 'POST', cookie: friend, body: { template: 'redis', slug: 'fcache' } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.service.cpus, 0.5, 'what is left of the CPU total (2): 0.5 + 1 used');
  await waitFor(() => fakeServices.get('fcache')?.cpus === '0.5');
  await waitFor(async () => (await call('/api/services/fcache', { cookie: friend })).json.service.status === 'running');
  assert.equal(
    (await call('/api/services/fcache/size', { method: 'PUT', cookie: friend, body: { size: 'large' } })).json.code,
    'QUOTA_MEMORY_LIMIT',
  );
  const cpuTotal = (
    await call('/api/services/fcache/size', { method: 'PUT', cookie: friend, body: { size: 'small', cpus: 1 } })
  ).json;
  assert.equal(cpuTotal.code, 'QUOTA_CPU_TOTAL_LIMIT');
  assert.equal(cpuTotal.params.total, 2);
  // Supabase project: its estimate (370 MB with the default components) does not fit next to 512 + 256 + 128 MB...
  r = await call('/api/projects', {
    method: 'POST',
    cookie: friend,
    body: { name: 'FP', slug: 'fproj', domain: 'fproj.friends.example.com' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_MEMORY_LIMIT');
  assert.deepEqual(r.json.params, { owner: 'friend@example.com', limit: '1 GB', used: '896 MB', requested: '370 MB' });
  // ...until an app stops (stopped resources take no memory).
  assert.equal((await call('/api/apps/fapp2/actions/stop', { method: 'POST', cookie: friend })).status, 200);
  r = await call('/api/projects', {
    method: 'POST',
    cookie: friend,
    body: { name: 'FP', slug: 'fproj', domain: 'fproj.friends.example.com' },
  });
  assert.equal(r.status, 201, r.text);
  await waitFor(() => projectBodies.some((x) => x.slug === 'fproj'));
  assert.equal(projectBodies.find((x) => x.slug === 'fproj')!.body.cpus, '1', 'the CPU cap goes to the agent');
  await waitFor(async () => (await call('/api/projects/fproj', { cookie: friend })).json.project.status === 'running');
  assert.equal(
    (await call('/api/apps/fapp2/actions/start', { method: 'POST', cookie: friend })).json.code,
    'QUOTA_MEMORY_LIMIT',
  );
  assert.equal(
    (
      await call('/api/projects', {
        method: 'POST',
        cookie: friend,
        body: { name: 'FP2', slug: 'fproj2', domain: 'fproj2.friends.example.com', components: {} },
      })
    ).json.code,
    'QUOTA_PROJECTS_LIMIT',
  );
  assert.equal(
    (
      await call('/api/projects/fproj/clone', {
        method: 'POST',
        cookie: friend,
        body: { name: 'FPc', slug: 'fprojc', domain: 'fprojc.friends.example.com' },
      })
    ).json.code,
    'QUOTA_PROJECTS_LIMIT',
  );
  const notAllowed = (
    await call('/api/projects/fproj/domains', {
      method: 'POST',
      cookie: friend,
      body: { domain: 'fproj.example.net' },
    })
  ).json;
  assert.equal(notAllowed.code, 'QUOTA_DOMAIN_NOT_ALLOWED');
  assert.equal(notAllowed.params.domain, 'fproj.example.net');
  assert.equal(
    (
      await call('/api/projects/fproj/domains', {
        method: 'POST',
        cookie: friend,
        body: { domain: 'db.fproj.friends.example.com' },
      })
    ).status,
    201,
  );
  assert.equal(
    (await call('/api/projects/fproj/features', { method: 'PUT', cookie: friend, body: { realtime: true } })).json.code,
    'QUOTA_MEMORY_LIMIT',
    'more components, more memory',
  );
  mine = (await call('/api/me/quota', { cookie: friend })).json;
  assert.deepEqual(
    [mine.usage.projects, mine.usage.apps, mine.usage.services, mine.usage.memoryMb, mine.usage.cpuTotal],
    [1, 2, 1, 1010, 2],
  );

  // The quota is the owner's: an admin changing the member's app stays inside it...
  r = await call('/api/apps/fapp1', { method: 'PATCH', cookie: admin, body: { memory: '2g' } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_MEMORY_LIMIT');
  assert.equal(r.json.params.owner, 'friend@example.com');
  // ...while the admin's own resources are unlimited (any domain, CPU, size).
  r = await call('/api/services', {
    method: 'POST',
    cookie: admin,
    body: { template: 'postgres', slug: 'admbig', size: 'unlimited', cpus: 8 },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.service.cpus, 8);
  // A bigger quota lets it through; changes are audited.
  const friendId = friendRow.id;
  r = await call(`/api/users/${friendId}/quota`, {
    method: 'PUT',
    cookie: admin,
    body: { quota: { preset: 'medium', domains: ['*.friends.example.com'] } },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.quota.memoryMb, 4096);
  assert.equal((await call('/api/apps/fapp1', { method: 'PATCH', cookie: admin, body: { memory: '1g' } })).status, 200);
  assert.equal((await call('/api/apps/fapp2/actions/start', { method: 'POST', cookie: friend })).status, 200);
  const auditRows = (await call('/api/audit?kind=quota&limit=200', { cookie: admin })).json.entries as {
    action: string;
    target: string;
    detail: string;
  }[];
  assert.ok(
    auditRows.some((e) => e.action === 'quota.set' && e.target === 'friend@example.com' && /^Medium/.test(e.detail)),
    JSON.stringify(auditRows.slice(0, 3)),
  );
  assert.ok(auditRows.some((e) => e.action === 'quota.defaults'));
  assert.ok(
    auditRows.some(
      (e) => e.action === 'quota.denied' && e.target === 'friend@example.com' && /at most 2 apps/.test(e.detail),
    ),
  );

  // Soft disk limit: over it, no new deploys or resources (an admin's are not affected).
  fake.disk = { 'app:fapp1': 50e9, 'service:fcache': 1e9, 'app:web': 99e9 };
  assert.equal((await call('/api/quota/disk/refresh', { method: 'POST', cookie: friend })).status, 403);
  assert.equal((await call('/api/quota/disk/refresh', { method: 'POST', cookie: admin })).status, 200);
  mine = (await call('/api/me/quota', { cookie: friend })).json;
  assert.equal(mine.usage.diskBytes, 51e9);
  r = await call('/api/apps/fapp1/deploy', { method: 'POST', cookie: friend });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_DISK_LIMIT');
  assert.deepEqual(r.json.params, { owner: 'friend@example.com', used: 51, limit: 40 });
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: friend, body: { template: 'postgres', slug: 'fpg' } })).json
      .code,
    'QUOTA_DISK_LIMIT',
  );
  const firstLive = (await call('/api/apps/fapp1', { cookie: friend })).json.deployments.find(
    (d: { status: string }) => d.status === 'live',
  );
  assert.equal(
    (await call(`/api/apps/fapp1/rollback/${firstLive.id}`, { method: 'POST', cookie: friend })).status,
    202,
    'a rollback needs no new disk',
  );
  await waitApp(
    'fapp1',
    friend,
    (j) =>
      j.deployments[0].trigger === 'rollback' &&
      j.deployments[0].status !== 'queued' &&
      j.deployments[0].status !== 'building',
  );
  fake.disk = {};
  await call('/api/quota/disk/refresh', { method: 'POST', cookie: admin });
  assert.equal((await call('/api/apps/fapp1/deploy', { method: 'POST', cookie: friend })).status, 202);
  await waitApp('fapp1', friend, (j) => j.deployments[0].trigger === 'manual' && j.deployments[0].status === 'live');

  // Allowed servers: pickers, creation (default and explicit) and moves.
  const add = await call('/api/servers', { method: 'POST', cookie: admin, body: { name: 'qnode' } });
  assert.equal(add.status, 200, add.text);
  const seenQ: string[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${CORE_PORT}/api/nodes/connect`);
  const welcome = new Promise<void>((ok) => {
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.t === 'welcome') ok();
      if (m.t !== 'req') return;
      seenQ.push(`${m.method} ${m.path}`);
      const body = m.path.startsWith('/ports/')
        ? { free: true }
        : m.path === '/services'
          ? { services: [] }
          : m.path === '/disk/usage'
            ? { bytes: {} }
            : m.path.endsWith('/folders')
              ? { folders: [] }
              : {};
      ws.send(JSON.stringify({ t: 'res', id: m.id, status: 200, body }));
    };
  });
  ws.onopen = () =>
    ws.send(
      JSON.stringify({
        t: 'hello',
        token: add.json.token,
        info: {
          hostname: 'q',
          arch: 'arm64',
          cpus: 2,
          memTotal: 4e9,
          commit: 'x',
          proxyMode: 'nginx',
          ipv4: '198.51.100.20',
          ipv6: null,
        },
      }),
    );
  await welcome;
  assert.deepEqual((await call('/api/servers/choices', { cookie: friend })).json, {
    main: 'Main server',
    mainNamed: false,
    mainAllowed: true,
    servers: [{ name: 'qnode', online: true, arch: 'arm64' }],
  });
  assert.equal(
    (
      await call(`/api/users/${friendId}/quota`, {
        method: 'PUT',
        cookie: admin,
        body: { quota: { preset: 'medium', domains: ['*.friends.example.com'], servers: ['qnode'] } },
      })
    ).status,
    200,
  );
  const choices = (await call('/api/servers/choices', { cookie: friend })).json;
  assert.deepEqual([choices.mainAllowed, choices.servers.map((x: { name: string }) => x.name)], [false, ['qnode']]);
  assert.equal(
    (await call('/api/servers/choices', { cookie: member })).json.mainAllowed,
    true,
    'other members see every server',
  );
  r = await call('/api/services', {
    method: 'POST',
    cookie: friend,
    body: { template: 'redis', slug: 'fq1', server: 'main' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_SERVER_NOT_ALLOWED');
  assert.equal(r.json.params.allowed, 'qnode');
  r = await call('/api/services', { method: 'POST', cookie: friend, body: { template: 'redis', slug: 'fq1' } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.service.serverName, 'qnode', 'no choice: the first allowed server');
  await waitFor(() => seenQ.includes('POST /services/fq1'));
  // Moving the member's app (admin only) follows the owner's servers too.
  const qid = (await call('/api/servers', { cookie: admin })).json.servers.find(
    (x: { name: string }) => x.name === 'qnode',
  ).id;
  assert.equal(
    (
      await call(`/api/users/${friendId}/quota`, {
        method: 'PUT',
        cookie: admin,
        body: { quota: { preset: 'medium', domains: ['*.friends.example.com'], servers: [0] } },
      })
    ).status,
    200,
  );
  r = await call('/api/apps/fapp2/move', { method: 'POST', cookie: admin, body: { server: 'qnode' } });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'QUOTA_SERVER_NOT_ALLOWED');
  assert.equal(r.json.params.server, 'qnode');

  // MCP: the member's quota in hangar_status, tools refused over it; admins read and set quotas.
  const ftok = (await call('/api/mcp/tokens', { method: 'POST', cookie: friend, body: { name: 'quota' } })).json.token;
  let res = (await mcp(ftok, 'tools/call', { name: 'hangar_status', arguments: {} })).json.result;
  const st = JSON.parse(res.content[0].text);
  assert.equal(st.quota.apps, '2 of 5');
  assert.equal(st.quota.cpu_per_resource, 2);
  assert.deepEqual(st.quota.servers, ['Main server']);
  assert.deepEqual(st.quota.domains.allowed, ['*.friends.example.com']);
  res = (
    await mcp(ftok, 'tools/call', {
      name: 'app_create',
      arguments: { slug: 'fmcp', repo_url: 'acme/web', domain: 'fmcp.example.com' },
    })
  ).json.result;
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /\[QUOTA_DOMAIN_NOT_ALLOWED\].*fmcp\.example\.com is not allowed/);
  res = (await mcp(ftok, 'tools/call', { name: 'app_update', arguments: { app: 'fapp2', cpus: 3 } })).json.result;
  assert.match(res.content[0].text, /\[QUOTA_CPU_PER_RESOURCE\].*at most 2 CPU cores per resource/);
  res = (
    await mcp(ftok, 'tools/call', {
      name: 'service_create',
      arguments: { type: 'redis', slug: 'fmcpsvc', server: 'qnode' },
    })
  ).json.result;
  assert.match(res.content[0].text, /\[QUOTA_SERVER_NOT_ALLOWED\].*the server qnode is not allowed/);
  const ftools = (await mcp(ftok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(!ftools.includes('hangar_user_quota'), 'admin only');
  const atok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'quota-admin' } })).json
    .token;
  res = (await mcp(atok, 'tools/call', { name: 'hangar_status', arguments: {} })).json.result;
  assert.equal(JSON.parse(res.content[0].text).quota, 'unlimited');
  res = (
    await mcp(atok, 'tools/call', {
      name: 'hangar_user_quota',
      arguments: { action: 'get', user: 'friend@example.com' },
    })
  ).json.result;
  const got = JSON.parse(res.content[0].text);
  assert.equal(got.quota.limits.preset, 'medium');
  assert.equal(got.quota.usage.services, '2 of 5');
  res = (
    await mcp(atok, 'tools/call', {
      name: 'hangar_user_quota',
      arguments: {
        action: 'set',
        user: 'friend@example.com',
        quota: { preset: 'large', servers: null, domains: null },
      },
    })
  ).json.result;
  assert.equal(res.isError, undefined, res.content[0].text);
  assert.equal(JSON.parse(res.content[0].text).quota.limits.apps, 10);
  assert.equal((await call('/api/servers/choices', { cookie: friend })).json.mainAllowed, true);
  res = (await mcp(atok, 'tools/call', { name: 'hangar_user_quota', arguments: { action: 'list' } })).json.result;
  assert.ok(
    JSON.parse(res.content[0].text).members.some(
      (m: { email: string; quota: string }) => m.email === 'member@example.com' && m.quota === 'unlimited (no quota)',
    ),
  );
  assert.ok(
    (await call('/api/audit?kind=quota&limit=5', { cookie: admin })).json.entries.some(
      (e: { action: string; detail: string }) => e.action === 'quota.set' && /^Large/.test(e.detail),
    ),
  );

  // Clean-up (the server goes last).
  for (const t of (await call('/api/mcp/tokens', { cookie: friend })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: friend });
  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens.filter(
    (x: { name: string }) => x.name === 'quota-admin',
  ))
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  for (const a of ['fapp1', 'fapp2'])
    assert.equal(
      (await call(`/api/apps/${a}`, { method: 'DELETE', cookie: friend, body: { confirm: a } })).status,
      200,
    );
  for (const x of ['fcache', 'fq1'])
    assert.equal(
      (await call(`/api/services/${x}`, { method: 'DELETE', cookie: friend, body: { confirm: x } })).status,
      200,
    );
  assert.equal(
    (await call('/api/services/admbig', { method: 'DELETE', cookie: admin, body: { confirm: 'admbig' } })).status,
    200,
  );
  assert.equal(
    (await call('/api/projects/fproj', { method: 'DELETE', cookie: friend, body: { confirm: 'fproj' } })).status,
    200,
  );
  await waitFor(
    async () =>
      !(await call('/api/services', { cookie: admin })).json.services.some((x: { slug: string }) =>
        ['fq1', 'fcache', 'admbig'].includes(x.slug),
      ),
  );
  assert.equal((await call(`/api/servers/${qid}`, { method: 'DELETE', cookie: admin })).status, 200);
  ws.close();
  assert.equal(
    (await call('/api/quota-defaults', { method: 'PUT', cookie: admin, body: { quota: null } })).status,
    200,
  );
});
