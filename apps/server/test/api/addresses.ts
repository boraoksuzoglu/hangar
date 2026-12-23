// Addresses and redirects.

import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import assert from 'node:assert/strict';
import { proxySyncs, dir, domainCalls } from './state.ts';
import { call, waitApp, waitFor, cookieOf, mcp } from './harness.ts';
import { member, admin } from './sign-in.ts';

test('addresses: one list grouped by host, add (main, redirect, path, path-only host), edit, remove, create with a path, access, quota, MCP', async () => {
  const sitesOf = (domain: string) => proxySyncs.at(-1)!.filter((x: any) => x.domain === domain);
  const list = async (cookie: string, q = '') => (await call(`/api/domains${q}`, { cookie })).json;
  const add = (cookie: string, body: unknown) => call('/api/domains', { method: 'POST', cookie, body });
  const edit = (cookie: string, body: unknown) => call('/api/domains', { method: 'PATCH', cookie, body });
  const remove = (cookie: string, address: string) =>
    call(`/api/domains?address=${encodeURIComponent(address)}`, { method: 'DELETE', cookie });
  const group = (j: any, host: string) => j.hosts.find((h: any) => h.host === host);
  const rowsOf = (g: any) => g.rows.map((r: any) => [r.address, r.type, `${r.target.kind}:${r.target.slug}`]);
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
  const count = (sql: string) => (rdb.prepare(sql).get() as { n: number }).n;

  // A Patio-like setup: the static website owns the host, the API app serves paths of it.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'PL web', slug: 'plweb', repoUrl: 'acme/static-site', domain: 'patio.example.com' },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'PL api', slug: 'plapi', repoUrl: 'acme/web', domain: 'plapi.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('plweb', member, (j) => j.app.status === 'live');
  await waitApp('plapi', member, (j) => j.app.status === 'live');
  const port = (await call('/api/apps/plapi', { cookie: member })).json.deployments[0].host_port;

  // Address parsing.
  for (const address of [
    '',
    'a b',
    'nodot',
    'example.com:8080/x',
    'example.com/a b',
    'example.com/api?x=1',
    'example.com/#x',
    'example.com/../x',
    'example.com/a;b',
    'https://',
  ])
    assert.equal((await add(member, { address, type: 'app', slug: 'plapi' })).status, 400, address);

  // Host + path, the host's root owned by another app on the same server: a route on it.
  let r = await add(member, {
    address: 'https://Patio.example.com/api',
    type: 'app',
    slug: 'plapi',
    stripPrefix: true,
    timeoutS: 120,
  });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(
    [r.json.action, r.json.address, r.json.host, r.json.dnsServer],
    ['path', 'patio.example.com/api/', 'patio.example.com', ''],
  );
  assert.match(r.json.message, /stays with the app "plweb"/);
  r = await add(member, { address: 'patio.example.com/socket.io/', type: 'app', slug: 'plapi', timeoutS: 86400 });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(sitesOf('patio.example.com')[0].routes, [
    { prefix: '/api/', strip: true, port, timeout: 120, slug: 'plapi' },
    { prefix: '/socket.io/', strip: false, port, timeout: 86400, slug: 'plapi' },
  ]);
  // A redirect domain of an app that has a main domain; a redirect to a main domain.
  r = await add(member, { address: 'www.patio.example.com', type: 'app', slug: 'plweb' });
  assert.equal(r.json.action, 'redirect', r.text);
  r = await add(member, { address: 'pl.example.com', type: 'redirect', to: 'patio.example.com' });
  assert.equal(r.json.action, 'redirect', r.text);
  assert.deepEqual(sitesOf('pl.example.com')[0], {
    domain: 'pl.example.com',
    kind: 'redirect',
    target: 'patio.example.com',
  });
  assert.deepEqual((await call('/api/apps/plweb', { cookie: member })).json.app.redirectDomains, [
    'pl.example.com',
    'www.patio.example.com',
  ]);
  // One list, grouped by host: the root first, then its paths.
  const j = await list(member);
  let g = group(j, 'patio.example.com');
  assert.deepEqual(rowsOf(g), [
    ['patio.example.com', 'main', 'app:plweb'],
    ['patio.example.com/api/', 'path', 'app:plapi'],
    ['patio.example.com/socket.io/', 'path', 'app:plapi'],
  ]);
  assert.deepEqual(
    g.rows.slice(1).map((x: any) => [x.strip, x.timeout, x.state]),
    [
      [true, 120, 'ok'],
      [false, 86400, 'ok'],
    ],
  );
  assert.deepEqual([g.pathOnly, g.tls.state, g.server, g.rootOwner.slug], [false, 'ok', null, 'plweb']);
  assert.deepEqual(rowsOf(group(j, 'www.patio.example.com')), [['www.patio.example.com', 'redirect', 'app:plweb']]);
  assert.equal(group(j, 'www.patio.example.com').rows[0].redirectTo, 'patio.example.com');
  assert.ok(
    j.targets.apps.some((a: any) => a.slug === 'plapi') && j.targets.projects.some((p: any) => p.slug === 'demo'),
  );
  assert.ok(!j.targets.projects.some((p: any) => p.slug === 'adminproj'), "someone else's project is not a target");
  // One resource's addresses (the read-only lists on resource pages).
  const own = await list(member, '?resource=app:plapi');
  assert.deepEqual(
    own.hosts.flatMap(rowsOf).map((x: string[]) => x[0]),
    ['patio.example.com/api/', 'patio.example.com/socket.io/', 'plapi.example.com'],
  );
  // Refusals: a path on a project, a path for a project, a taken path, a static site serving a path.
  assert.equal(
    (await add(member, { address: 'demo.example.com/api', type: 'app', slug: 'plapi' })).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
  );
  assert.equal(
    (await add(member, { address: 'patio.example.com/x', type: 'project', slug: 'demo' })).json.code,
    'ADDRESS_PATH_APP_ONLY_DETAIL',
  );
  assert.equal(
    (await add(member, { address: 'plapi.example.com/docs', type: 'app', slug: 'plweb' })).json.code,
    'ROUTE_STATIC_SITE',
  );
  assert.equal(
    (await add(member, { address: 'pl2.example.com', type: 'redirect', to: 'nope.example.com' })).status,
    400,
  );
  assert.equal(
    (await add(member, { address: 'patio.example.com', type: 'app', slug: 'plapi' })).status,
    409,
    'taken host',
  );

  // Host + path, nothing on the host yet: a path-only host (root 404, only the routes).
  r = await add(member, { address: 'hooks.example.com/v1', type: 'app', slug: 'plapi', stripPrefix: true });
  assert.equal(r.status, 201, r.text);
  assert.match(r.json.message, /is a new path-only address/);
  assert.deepEqual(sitesOf('hooks.example.com'), [
    {
      domain: 'hooks.example.com',
      kind: 'routes',
      routes: [{ prefix: '/v1/', strip: true, port, timeout: 60, slug: 'plapi' }],
    },
  ]);
  g = group(await list(member), 'hooks.example.com');
  assert.deepEqual(
    [g.pathOnly, g.rootOwner, rowsOf(g)],
    [true, null, [['hooks.example.com/v1/', 'path', 'app:plapi']]],
  );
  assert.equal(count(`SELECT COUNT(*) AS n FROM route_hosts WHERE domain = 'hooks.example.com'`), 1);
  // The host is taken for everything else; it is removed with its paths, not by itself.
  assert.equal(
    (await add(member, { address: 'hooks.example.com', type: 'app', slug: 'plweb' })).status,
    409,
    'not a redirect',
  );
  assert.equal(
    (await add(member, { address: 'hooks.example.com', type: 'project', slug: 'demo' })).status,
    409,
    'not a project address',
  );
  assert.equal((await remove(member, 'hooks.example.com')).json.code, 'ADDRESS_PATH_ONLY_HOST');
  // The app's own routes API takes an existing path-only host, but makes no new one.
  const own2 = (await call('/api/apps/plapi/routes', { cookie: member })).json.routes.map((x: any) => ({
    domain: x.domain,
    pathPrefix: x.pathPrefix,
    stripPrefix: x.stripPrefix,
    timeoutS: x.timeoutS,
  }));
  assert.equal(
    (
      await call('/api/apps/plapi/routes', {
        method: 'PUT',
        cookie: member,
        body: { routes: [...own2, { domain: 'fresh.example.com', pathPrefix: '/x/' }] },
      })
    ).json.code,
    'ROUTE_HOST_UNUSED',
  );
  assert.equal(
    (await call('/api/apps/plapi/routes', { method: 'PUT', cookie: member, body: { routes: own2 } })).status,
    200,
  );
  assert.equal(
    (await call('/api/apps/plapi/routes', { cookie: member })).json.routes.find(
      (x: any) => x.domain === 'hooks.example.com',
    ).state,
    'ok',
  );

  // Edit: prefix stripping and timeout; then another app serves the path.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'PL api 2', slug: 'plapi2', repoUrl: 'acme/web', domain: 'plapi2.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('plapi2', member, (x) => x.app.status === 'live');
  const port2 = (await call('/api/apps/plapi2', { cookie: member })).json.deployments[0].host_port;
  r = await edit(member, { address: 'hooks.example.com/v1/', stripPrefix: false, timeoutS: 300 });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('hooks.example.com')[0].routes, [
    { prefix: '/v1/', strip: false, port, timeout: 300, slug: 'plapi' },
  ]);
  assert.equal((await edit(member, { address: 'hooks.example.com/v1/', timeoutS: 5 })).status, 400);
  r = await edit(member, { address: 'hooks.example.com/v1', slug: 'plapi2' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('hooks.example.com')[0].routes, [
    { prefix: '/v1/', strip: false, port: port2, timeout: 300, slug: 'plapi2' },
  ]);
  // An app on the same server takes the root: it adopts the host, the path stays.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Hooks web', slug: 'hookweb', repoUrl: 'acme/web', domain: 'hooks.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('hookweb', member, (x) => x.app.status === 'live');
  assert.deepEqual(
    sitesOf('hooks.example.com').map((x: any) => [x.kind, x.slug, x.routes?.map((y: any) => y.slug)]),
    [['app', 'hookweb', ['plapi2']]],
  );
  assert.equal(count(`SELECT COUNT(*) AS n FROM route_hosts`), 0);
  assert.equal((await call('/api/apps/plapi2/routes', { cookie: member })).json.routes[0].state, 'ok');
  // Removing the owner's main address keeps the paths: the host is path-only again.
  r = await remove(member, 'hooks.example.com');
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.message, /the paths on it keep working/);
  assert.deepEqual(
    sitesOf('hooks.example.com').map((x: any) => [x.kind, x.routes.map((y: any) => y.slug)]),
    [['routes', ['plapi2']]],
  );
  assert.equal((await call('/api/apps/hookweb', { cookie: member })).json.app.domain, null);
  // Removing the last path removes the host.
  assert.equal((await remove(member, 'hooks.example.com/v1/')).status, 200);
  assert.deepEqual(sitesOf('hooks.example.com'), []);
  assert.equal(count(`SELECT COUNT(*) AS n FROM route_hosts`), 0);
  // An app's main address cannot go while its redirects point at it, nor with the catch-all.
  assert.equal((await remove(member, 'patio.example.com')).json.code, 'APP_DOMAIN_HAS_REDIRECTS');
  // Make a redirect the main address: the old main redirects to it, the paths on it stop (and say so).
  r = await edit(member, { address: 'pl.example.com', makeMain: true });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.message, /2 path\(s\) on patio\.example\.com no longer work/);
  assert.deepEqual(sitesOf('patio.example.com'), [
    { domain: 'patio.example.com', kind: 'redirect', target: 'pl.example.com' },
  ]);
  assert.equal((await edit(member, { address: 'patio.example.com', makeMain: true })).status, 200);
  assert.equal(sitesOf('patio.example.com')[0].routes.length, 2, 'back: the paths return');
  assert.equal((await remove(member, 'pl.example.com')).status, 200);

  // Creating an app with an address that has a path: no main domain, a route instead.
  r = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'PL ws', slug: 'plws', repoUrl: 'acme/web', domain: 'patio.example.com/ws' },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.app.domain, null);
  await waitApp('plws', member, (x) => x.app.status === 'live');
  const portWs = (await call('/api/apps/plws', { cookie: member })).json.deployments[0].host_port;
  assert.deepEqual(
    sitesOf('patio.example.com')[0].routes.find((x: any) => x.slug === 'plws'),
    { prefix: '/ws/', strip: false, port: portWs, timeout: 60, slug: 'plws' },
  );
  // On a host nothing uses yet (explicit address field): a path-only host.
  r = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'New', slug: 'plnew', repoUrl: 'acme/web', address: 'newhost.example.com/api' },
  });
  assert.equal(r.status, 201, r.text);
  assert.ok(
    proxySyncs.some((l) =>
      l.some(
        (x: any) =>
          x.domain === 'newhost.example.com' &&
          x.kind === 'routes' &&
          x.routes[0].prefix === '/api/' &&
          x.routes[0].port === null,
      ),
    ),
    '503 until deployed',
  );
  await waitApp('plnew', member, (x) => x.app.status === 'live');
  assert.ok(sitesOf('newhost.example.com')[0].routes[0].port > 0);
  // A taken path is refused before anything is made; no redirects without a main domain.
  r = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'Bad', slug: 'plbad', repoUrl: 'acme/web', domain: 'patio.example.com/api' },
  });
  assert.equal(r.status, 409, r.text);
  assert.equal((await call('/api/apps/plbad', { cookie: member })).status, 404);
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: {
          name: 'Bad',
          slug: 'plbad',
          repoUrl: 'acme/web',
          domain: 'x2.example.com/api',
          redirectDomains: ['y2.example.com'],
        },
      })
    ).status,
    400,
  );

  // Supabase: an extra address, made the main one and back; the main one cannot go; a redirect to it.
  r = await add(member, { address: 'demo2.example.com', type: 'project', slug: 'demo' });
  assert.equal(r.json.action, 'supabase', r.text);
  assert.ok(domainCalls.at(-1)?.extraHosts.includes('demo2.example.com'));
  assert.equal((await edit(member, { address: 'demo2.example.com', makeMain: true })).status, 200);
  assert.equal(domainCalls.at(-1)?.publicUrl, 'https://demo2.example.com');
  assert.equal((await edit(member, { address: 'demo.example.com', makeMain: true })).status, 200);
  assert.equal(domainCalls.at(-1)?.publicUrl, 'https://demo.example.com');
  assert.equal((await remove(member, 'demo.example.com')).json.code, 'PROJECT_PRIMARY_ADDRESS_REMOVE');
  assert.equal((await remove(member, 'demo2.example.com')).status, 200);
  r = await add(member, { address: 'go.example.com', type: 'redirect', to: 'demo.example.com' });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(sitesOf('go.example.com'), [
    { domain: 'go.example.com', kind: 'redirect', target: 'demo.example.com' },
  ]);
  assert.deepEqual(rowsOf(group(await list(member), 'go.example.com')), [
    ['go.example.com', 'redirect', 'project:demo'],
  ]);
  assert.equal((await remove(member, 'go.example.com')).status, 200);
  assert.deepEqual(sitesOf('go.example.com'), []);
  // A web service: a redirect, then made its address (the old one redirects to it).
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: member,
        body: { template: 'umami', slug: 'plstats', domain: 'plstats.example.com' },
      })
    ).status,
    201,
  );
  await waitFor(
    async () => (await call('/api/services/plstats', { cookie: member })).json.service.status === 'running',
  );
  r = await add(member, { address: 'st.example.com', type: 'service', slug: 'plstats' });
  assert.deepEqual([r.json.action, sitesOf('st.example.com')[0].target], ['redirect', 'plstats.example.com'], r.text);
  assert.equal((await edit(member, { address: 'st.example.com', makeMain: true })).status, 200);
  assert.equal((await call('/api/services/plstats', { cookie: member })).json.service.domain, 'st.example.com');
  assert.deepEqual(sitesOf('plstats.example.com'), [
    { domain: 'plstats.example.com', kind: 'redirect', target: 'st.example.com' },
  ]);
  assert.equal(group(await list(member), 'st.example.com').rows[0].type, 'service');
  assert.equal((await remove(member, 'st.example.com')).json.code, 'SERVICE_ADDRESS_REMOVE');

  // Access: admins see everything, members only their own; someone else's app is not a host for paths.
  assert.ok(group(await list(admin), 'adm.example.com'), 'admin sees the admin project');
  assert.ok(group(await list(admin), 'patio.example.com'), "and the member's addresses");
  assert.equal(group(await list(member), 'adm.example.com'), undefined);
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Adm web', slug: 'admweb2', repoUrl: 'acme/web', domain: 'admweb2.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('admweb2', admin, (x) => x.app.status === 'live');
  assert.equal(
    (await add(member, { address: 'admweb2.example.com/api', type: 'app', slug: 'plapi' })).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
  );
  assert.equal((await remove(member, 'admweb2.example.com')).status, 404);
  assert.equal(
    (await add(member, { address: 'x3.example.com', type: 'redirect', to: 'admweb2.example.com' })).status,
    400,
  );
  assert.equal((await add(member, { address: 'x3.example.com', type: 'app', slug: 'admweb2' })).status, 404);
  // The admin may add paths to anyone's hosts.
  assert.equal((await add(admin, { address: 'patio.example.com/admin', type: 'app', slug: 'admweb2' })).status, 201);
  assert.equal((await remove(admin, 'patio.example.com/admin/')).status, 200);

  // Quotas: a member's allowed domain patterns hold for paths and path-only hosts too.
  const inv = await call('/api/users/invite', { method: 'POST', cookie: admin, body: { email: 'addr@example.com' } });
  const acc = await call('/api/invites/accept', {
    method: 'POST',
    body: { token: inv.json.url.split('#token=')[1], password: 'addr-password-1' },
  });
  const addr = cookieOf(acc.setCookie);
  const addrId = (await call('/api/users', { cookie: admin })).json.users.find(
    (u: { email: string }) => u.email === 'addr@example.com',
  ).id;
  assert.equal(
    (
      await call(`/api/users/${addrId}/quota`, {
        method: 'PUT',
        cookie: admin,
        body: { quota: { domains: ['*.friends.example.com'] } },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: addr,
        body: { name: 'Fr', slug: 'fraddr', repoUrl: 'acme/web', domain: 'fraddr.friends.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('fraddr', addr, (x) => x.app.status === 'live');
  r = await add(addr, { address: 'elsewhere.example.com/api', type: 'app', slug: 'fraddr' });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'QUOTA_DOMAIN_NOT_ALLOWED');
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: addr,
        body: { name: 'Fr2', slug: 'fraddr2', repoUrl: 'acme/web', domain: 'elsewhere.example.com/api' },
      })
    ).status,
    403,
  );
  assert.equal((await add(addr, { address: 'api.friends.example.com/v1', type: 'app', slug: 'fraddr' })).status, 201);
  assert.deepEqual(
    (await list(addr)).hosts.map((h: any) => h.host),
    ['api.friends.example.com', 'fraddr.friends.example.com'],
  );
  // Another member cannot use that path-only host.
  assert.equal(
    (await add(member, { address: 'api.friends.example.com/x', type: 'app', slug: 'plapi' })).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
  );
  assert.equal((await remove(member, 'api.friends.example.com/v1/')).status, 404);

  // MCP: hangar_domains (list, add, update, remove); read-only tokens only list.
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'domains' } })).json.token;
  const ro = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'domains-ro', readOnly: true } })
  ).json.token;
  const tool = async (t: string, args: Record<string, unknown>) => {
    const res = (await mcp(t, 'tools/call', { name: 'hangar_domains', arguments: args })).json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };
  let m = await tool(ro, { action: 'list', resource: 'app:plapi' });
  assert.ok(!m.error, m.text);
  assert.deepEqual(
    m.json.hosts
      .find((h: any) => h.host === 'patio.example.com')
      .addresses.map((x: any) => [x.address, x.type, x.strip_prefix]),
    [
      ['patio.example.com/api/', 'path', true],
      ['patio.example.com/socket.io/', 'path', false],
    ],
  );
  assert.match(
    (await tool(ro, { action: 'add', address: 'mcp.example.com/a', target_type: 'app', target: 'plapi' })).text,
    /read-only/,
  );
  m = await tool(tok, {
    action: 'add',
    address: 'mcp.example.com/a',
    target_type: 'app',
    target: 'plapi',
    strip_prefix: true,
  });
  assert.ok(!m.error, m.text);
  assert.match(m.json.next, /hangar_check_domain/);
  assert.equal(sitesOf('mcp.example.com')[0].kind, 'routes');
  m = await tool(tok, { action: 'update', address: 'mcp.example.com/a/', timeout_s: 90 });
  assert.ok(!m.error, m.text);
  assert.equal(sitesOf('mcp.example.com')[0].routes[0].timeout, 90);
  assert.ok(!(await tool(tok, { action: 'remove', address: 'mcp.example.com/a' })).error);
  assert.deepEqual(sitesOf('mcp.example.com'), []);
  // app_create with a path.
  const mc = (
    await mcp(tok, 'tools/call', {
      name: 'app_create',
      arguments: { name: 'MCP path', slug: 'plmcp', repo_url: 'acme/web', domain: 'patio.example.com/mcp' },
    })
  ).json.result;
  assert.ok(!mc.isError, mc.content[0].text);
  await waitApp('plmcp', member, (x) => x.app.status === 'live');
  assert.ok(sitesOf('patio.example.com')[0].routes.some((x: any) => x.prefix === '/mcp/' && x.slug === 'plmcp'));

  // Clean-up: apps (their paths and path-only hosts go with them), the service, tokens.
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  for (const s of ['plmcp', 'plws', 'plnew', 'plapi', 'plapi2', 'hookweb', 'plweb'])
    assert.equal(
      (await call(`/api/apps/${s}`, { method: 'DELETE', cookie: member, body: { confirm: s } })).status,
      200,
      s,
    );
  assert.equal(
    (await call('/api/apps/fraddr', { method: 'DELETE', cookie: addr, body: { confirm: 'fraddr' } })).status,
    200,
  );
  assert.equal(
    (await call('/api/apps/admweb2', { method: 'DELETE', cookie: admin, body: { confirm: 'admweb2' } })).status,
    200,
  );
  assert.equal(
    (await call('/api/services/plstats', { method: 'DELETE', cookie: member, body: { confirm: 'plstats' } })).status,
    200,
  );
  await waitFor(() => count('SELECT COUNT(*) AS n FROM resource_redirects') === 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM route_hosts'), 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM app_routes'), 0);
  for (const d of ['patio.example.com', 'newhost.example.com', 'api.friends.example.com', 'plstats.example.com'])
    assert.deepEqual(sitesOf(d), [], d);
  rdb.close();
});

test('addresses: redirects to any URL (host and path), validation, keep_path, 301/302, edit, access, quota, domainTaken, MCP', async () => {
  const sitesOf = (domain: string) => proxySyncs.at(-1)!.filter((x: any) => x.domain === domain);
  const list = async (cookie: string) => (await call('/api/domains', { cookie })).json;
  const add = (cookie: string, body: unknown) => call('/api/domains', { method: 'POST', cookie, body });
  const edit = (cookie: string, body: unknown) => call('/api/domains', { method: 'PATCH', cookie, body });
  const remove = (cookie: string, address: string) =>
    call(`/api/domains?address=${encodeURIComponent(address)}`, { method: 'DELETE', cookie });
  const group = (j: any, host: string) => j.hosts.find((h: any) => h.host === host);
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
  const count = (sql: string) => (rdb.prepare(sql).get() as { n: number }).n;

  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'RD web', slug: 'rdweb', repoUrl: 'acme/web', domain: 'rd.example.com' },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'RD api', slug: 'rdapi', repoUrl: 'acme/web', domain: 'rdapi.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('rdweb', member, (j) => j.app.status === 'live');
  await waitApp('rdapi', member, (j) => j.app.status === 'live');
  const port = (await call('/api/apps/rdapi', { cookie: member })).json.deployments[0].host_port;

  // Validation: only plain http(s) URLs; nothing that could break out of proxy config.
  const bad = [
    '',
    'ftp://x.example.org',
    'javascript:alert(1)',
    'mailto:a@example.org',
    'https://a b.example.org',
    'https://x.example.org/a b',
    'https://x.example.org/"; return 200 "x',
    "https://x.example.org/'x",
    'https://x.example.org/{uri}',
    'https://x.example.org/$host',
    'https://x.example.org/a;b',
    'https://x.example.org/a\nb',
    'https://x.example.org/a\r\nSet-Cookie: x=1',
    'https://x.example.org/a\\b',
    'https://x.example.org/#frag',
    'https://x.example.org/`x`',
    'https://x.example.org/<b>',
    'https://x.example.org/ü',
    `https://x.example.org/${'a'.repeat(2001)}`,
    'https://localhost/x',
    'https://x.example.org:99999/',
  ];
  for (const url of bad)
    assert.equal(
      (await add(member, { address: 'bad.example.com', type: 'redirect', url })).status,
      400,
      JSON.stringify(url),
    );
  assert.equal(
    (await add(member, { address: 'bad.example.com', url: 'https://x.example.org/?a=1', keepPath: true })).json.code,
    'REDIRECT_TARGET_QUERY_WITH_KEEP_PATH',
  );
  // Loops.
  assert.equal(
    (await add(member, { address: 'loop.example.com', url: 'https://loop.example.com/x' })).json.code,
    'REDIRECT_LOOP',
  );
  assert.equal(
    (await add(member, { address: 'rd.example.com/old', url: 'https://rd.example.com/old/new' })).json.code,
    'REDIRECT_LOOP',
  );
  assert.equal(count('SELECT COUNT(*) AS n FROM redirects'), 0);

  // A whole host: 301, the path kept by default; https:// added, the host in lower case.
  let r = await add(member, { address: 'moved.example.com', type: 'redirect', url: 'New.Example.org/home/' });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.action, 'redirect');
  assert.match(r.json.message, /moved\.example\.com → https:\/\/new\.example\.org\/home\/ \(permanent\)/);
  assert.deepEqual(sitesOf('moved.example.com'), [
    {
      domain: 'moved.example.com',
      kind: 'redirect',
      to: { url: 'https://new.example.org/home/', status: 301, keepPath: true },
    },
  ]);
  // The host is taken for everything else.
  assert.equal((await add(member, { address: 'moved.example.com', type: 'app', slug: 'rdweb' })).status, 409);
  assert.equal((await add(member, { address: 'moved.example.com', url: 'https://x.example.org' })).status, 409);
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Taken', slug: 'rdtaken', repoUrl: 'acme/web', domain: 'moved.example.com' },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await call('/api/projects/demo/domains', {
        method: 'POST',
        cookie: member,
        body: { domain: 'moved.example.com' },
      })
    ).status,
    409,
  );

  // A path on an app's main domain: only that path, 302; the path is not kept by default.
  r = await add(member, { address: 'rd.example.com/eski-sayfa', url: 'https://google.com', permanent: false });
  assert.equal(r.status, 201, r.text);
  assert.match(r.json.message, /\(temporary\)/);
  assert.deepEqual(sitesOf('rd.example.com')[0].redirects, [
    { prefix: '/eski-sayfa/', url: 'https://google.com', status: 302, keepPath: false },
  ]);
  // A path is a route or a redirect, never both.
  assert.equal(
    (await add(member, { address: 'rd.example.com/api', type: 'app', slug: 'rdapi', stripPrefix: true })).status,
    201,
  );
  assert.equal((await add(member, { address: 'rd.example.com/api', url: 'https://x.example.org' })).status, 409);
  assert.equal((await add(member, { address: 'rd.example.com/eski-sayfa', type: 'app', slug: 'rdapi' })).status, 409);
  assert.equal((await add(member, { address: 'rd.example.com/eski-sayfa', url: 'https://x.example.org' })).status, 409);
  assert.deepEqual(sitesOf('rd.example.com')[0].routes, [
    { prefix: '/api/', strip: true, port, timeout: 60, slug: 'rdapi' },
  ]);
  // Not on a Supabase project's address.
  assert.equal(
    (await add(member, { address: 'demo.example.com/x', url: 'https://x.example.org' })).json.code,
    'REDIRECT_PATH_HOST_NOT_ALLOWED',
  );

  // One list: the root, the route and the redirect under one host.
  const g = group(await list(member), 'rd.example.com');
  assert.deepEqual(
    g.rows.map((x: any) => [x.address, x.type, x.target?.slug ?? null, x.url ?? null]),
    [
      ['rd.example.com', 'main', 'rdweb', null],
      ['rd.example.com/api/', 'path', 'rdapi', null],
      ['rd.example.com/eski-sayfa/', 'redirect', null, 'https://google.com'],
    ],
  );
  assert.deepEqual([g.rows[2].permanent, g.rows[2].keepPath, g.rows[2].path], [false, false, '/eski-sayfa/']);
  const mv = group(await list(member), 'moved.example.com');
  assert.deepEqual(
    [mv.rows[0].type, mv.rows[0].url, mv.rows[0].permanent, mv.rows[0].keepPath, mv.rows[0].target, mv.pathOnly],
    ['redirect', 'https://new.example.org/home/', true, true, null, false],
  );
  assert.ok('check' in mv, 'a DNS check field per host');
  // Not on resource pages (no Hangar resource behind it).
  assert.ok(
    !(await call('/api/domains?resource=app:rdweb', { cookie: member })).json.hosts
      .flatMap((h: any) => h.rows)
      .some((x: any) => x.url),
  );

  // Edit in place: keep the path, 301; a query with keep_path is refused.
  r = await edit(member, { address: 'rd.example.com/eski-sayfa/', keepPath: true, permanent: true });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('rd.example.com')[0].redirects, [
    { prefix: '/eski-sayfa/', url: 'https://google.com', status: 301, keepPath: true },
  ]);
  assert.equal(
    (await edit(member, { address: 'rd.example.com/eski-sayfa', url: 'https://google.com/?q=1' })).status,
    400,
  );
  assert.equal((await edit(member, { address: 'rd.example.com/eski-sayfa', makeMain: true })).status, 400);
  // A route becomes a redirect and back (same address, another kind).
  r = await edit(member, {
    address: 'rd.example.com/api/',
    type: 'redirect',
    url: 'https://api.example.org',
    keepPath: true,
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('rd.example.com')[0].routes, undefined);
  assert.deepEqual(
    sitesOf('rd.example.com')[0].redirects.map((x: any) => x.prefix),
    ['/api/', '/eski-sayfa/'],
  );
  r = await edit(member, { address: 'rd.example.com/api/', type: 'app', slug: 'rdapi', stripPrefix: true });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(
    sitesOf('rd.example.com')[0].routes.map((x: any) => x.prefix),
    ['/api/'],
  );
  assert.deepEqual(
    sitesOf('rd.example.com')[0].redirects.map((x: any) => x.prefix),
    ['/eski-sayfa/'],
  );
  // A whole-host redirect becomes an app's address and back.
  r = await edit(member, { address: 'moved.example.com', type: 'app', slug: 'rdapi' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('moved.example.com'), [
    { domain: 'moved.example.com', kind: 'redirect', target: 'rdapi.example.com' },
  ]);
  r = await edit(member, {
    address: 'moved.example.com',
    type: 'redirect',
    url: 'https://new.example.org',
    permanent: false,
    keepPath: false,
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('moved.example.com')[0].to, {
    url: 'https://new.example.org',
    status: 302,
    keepPath: false,
  });
  assert.deepEqual((await call('/api/apps/rdapi', { cookie: member })).json.app.redirectDomains, []);

  // A path on a host nothing uses: a path-only host (root 404) with just the redirect.
  r = await add(member, { address: 'go.example.com/docs', url: 'https://docs.example.org', keepPath: true });
  assert.equal(r.status, 201, r.text);
  assert.match(r.json.message, /is a new path-only address/);
  assert.deepEqual(sitesOf('go.example.com'), [
    {
      domain: 'go.example.com',
      kind: 'routes',
      routes: [],
      redirects: [{ prefix: '/docs/', url: 'https://docs.example.org', status: 301, keepPath: true }],
    },
  ]);
  assert.equal(group(await list(member), 'go.example.com').pathOnly, true);
  assert.equal(
    (await add(member, { address: 'go.example.com', url: 'https://x.example.org' })).status,
    409,
    'the host is taken',
  );
  // An app route may join it; the last path takes the host with it.
  assert.equal((await add(member, { address: 'go.example.com/api', type: 'app', slug: 'rdapi' })).status, 201);
  assert.equal((await remove(member, 'go.example.com/docs/')).status, 200);
  assert.deepEqual(sitesOf('go.example.com')[0].redirects, undefined);
  assert.equal((await remove(member, 'go.example.com/api/')).status, 200);
  assert.deepEqual(sitesOf('go.example.com'), []);
  assert.equal(count(`SELECT COUNT(*) AS n FROM route_hosts WHERE domain = 'go.example.com'`), 0);

  // A path on a redirecting host; the whole-host redirect goes, its path stays (path-only host).
  assert.equal(
    (await add(member, { address: 'moved.example.com/keep', url: 'https://other.example.org/k' })).status,
    201,
  );
  assert.deepEqual(sitesOf('moved.example.com')[0].redirects, [
    { prefix: '/keep/', url: 'https://other.example.org/k', status: 301, keepPath: false },
  ]);
  assert.equal((await remove(member, 'moved.example.com')).status, 200);
  assert.deepEqual(sitesOf('moved.example.com'), [
    {
      domain: 'moved.example.com',
      kind: 'routes',
      routes: [],
      redirects: [{ prefix: '/keep/', url: 'https://other.example.org/k', status: 301, keepPath: false }],
    },
  ]);
  assert.equal((await remove(member, 'moved.example.com/keep/')).status, 200);
  assert.deepEqual(sitesOf('moved.example.com'), []);
  // An app's paths on a legacy redirect host (www -> main) work too.
  assert.equal((await add(member, { address: 'www.rd.example.com', type: 'app', slug: 'rdweb' })).status, 201);
  assert.equal(
    (await add(member, { address: 'www.rd.example.com/promo', url: 'https://promo.example.org' })).status,
    201,
  );
  assert.deepEqual(
    sitesOf('www.rd.example.com')[0].redirects.map((x: any) => x.prefix),
    ['/promo/'],
  );
  assert.equal((await remove(member, 'www.rd.example.com/promo')).status, 200);
  assert.equal((await remove(member, 'www.rd.example.com')).status, 200);

  // The app takes another address: its host keeps the redirect (path-only), nobody else gets the name.
  r = await call('/api/apps/rdweb', { method: 'PATCH', cookie: member, body: { domain: 'rd2.example.com' } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(
    sitesOf('rd.example.com').map((x: any) => [x.kind, x.redirects?.map((y: any) => y.prefix)]),
    [['routes', ['/eski-sayfa/']]],
  );
  assert.equal(
    (await call('/api/projects/demo/domains', { method: 'POST', cookie: member, body: { domain: 'rd.example.com' } }))
      .status,
    409,
  );
  // ...and the app may take it back (the redirect joins its site again).
  r = await call('/api/apps/rdweb', { method: 'PATCH', cookie: member, body: { domain: 'rd.example.com' } });
  assert.equal(r.status, 200, r.text);
  await waitFor(() => sitesOf('rd.example.com')[0]?.kind === 'app');
  assert.deepEqual(
    sitesOf('rd.example.com')[0].redirects.map((x: any) => x.prefix),
    ['/eski-sayfa/'],
  );

  // Access: the admin sees it all; another member neither sees nor changes them.
  assert.ok(group(await list(admin), 'rd.example.com').rows.some((x: any) => x.url === 'https://google.com'));
  const inv = await call('/api/users/invite', { method: 'POST', cookie: admin, body: { email: 'redir@example.com' } });
  const acc = await call('/api/invites/accept', {
    method: 'POST',
    body: { token: inv.json.url.split('#token=')[1], password: 'redir-password-1' },
  });
  const rq = cookieOf(acc.setCookie);
  const rqId = (await call('/api/users', { cookie: admin })).json.users.find(
    (u: { email: string }) => u.email === 'redir@example.com',
  ).id;
  assert.equal(group(await list(rq), 'rd.example.com'), undefined);
  assert.equal((await remove(rq, 'rd.example.com/eski-sayfa/')).status, 404);
  assert.equal(
    (await add(rq, { address: 'rd.example.com/x', url: 'https://x.example.org' })).json.code,
    'REDIRECT_PATH_HOST_NOT_ALLOWED',
  );
  // Quotas: the member's domain patterns hold for the host; any target is fine.
  assert.equal(
    (
      await call(`/api/users/${rqId}/quota`, {
        method: 'PUT',
        cookie: admin,
        body: { quota: { domains: ['*.friends.example.com'] } },
      })
    ).status,
    200,
  );
  r = await add(rq, { address: 'elsewhere2.example.com', url: 'https://anything.example.net' });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'QUOTA_DOMAIN_NOT_ALLOWED');
  assert.equal((await add(rq, { address: 'other2.example.com/x', url: 'https://anything.example.net' })).status, 403);
  assert.equal(
    (await add(rq, { address: 'r.friends.example.com', url: 'https://anything.example.net/x' })).status,
    201,
  );
  assert.equal(
    (await add(rq, { address: 'p.friends.example.com/x', url: 'https://anything.example.net' })).status,
    201,
  );
  assert.deepEqual(
    (await list(rq)).hosts.map((h: any) => h.host),
    ['p.friends.example.com', 'r.friends.example.com'],
  );
  assert.equal(group(await list(member), 'r.friends.example.com'), undefined);
  assert.equal((await remove(member, 'r.friends.example.com')).status, 404);
  assert.equal(
    (await add(member, { address: 'r.friends.example.com/y', url: 'https://x.example.org' })).json.code,
    'REDIRECT_PATH_HOST_NOT_ALLOWED',
  );
  assert.equal((await remove(rq, 'r.friends.example.com')).status, 200);
  assert.equal((await remove(rq, 'p.friends.example.com/x')).status, 200);

  // MCP: hangar_domains with {redirect, permanent, keep_path}.
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'redirects' } })).json
    .token;
  const tool = async (args: Record<string, unknown>) => {
    const res = (await mcp(tok, 'tools/call', { name: 'hangar_domains', arguments: args })).json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };
  let m = await tool({
    action: 'add',
    address: 'mcp-r.example.com',
    redirect: 'https://example.org',
    permanent: false,
    keep_path: false,
  });
  assert.ok(!m.error, m.text);
  assert.deepEqual(sitesOf('mcp-r.example.com')[0].to, { url: 'https://example.org', status: 302, keepPath: false });
  m = await tool({ action: 'list' });
  const row = m.json.hosts.find((h: any) => h.host === 'mcp-r.example.com').addresses[0];
  assert.deepEqual(
    [row.type, row.target, row.redirect],
    ['redirect', null, { url: 'https://example.org', permanent: false, keep_path: false }],
  );
  m = await tool({
    action: 'update',
    address: 'mcp-r.example.com',
    redirect: 'https://example.org/b',
    permanent: true,
  });
  assert.ok(!m.error, m.text);
  assert.deepEqual(sitesOf('mcp-r.example.com')[0].to, { url: 'https://example.org/b', status: 301, keepPath: false });
  assert.ok(
    (await tool({ action: 'add', address: 'mcp-r.example.com/x', redirect: 'https://example.org/";\nreturn 200 "x' }))
      .error,
  );
  m = await tool({ action: 'add', address: 'rd.example.com/mcp', redirect: 'https://example.org/m', keep_path: true });
  assert.ok(!m.error, m.text);
  assert.ok(sitesOf('rd.example.com')[0].redirects.some((x: any) => x.prefix === '/mcp/' && x.keepPath));
  assert.ok(!(await tool({ action: 'remove', address: 'mcp-r.example.com' })).error);
  assert.deepEqual(sitesOf('mcp-r.example.com'), []);

  // Clean-up: the apps go; the host with path redirects stays path-only until they are removed.
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  for (const s of ['rdweb', 'rdapi'])
    assert.equal(
      (await call(`/api/apps/${s}`, { method: 'DELETE', cookie: member, body: { confirm: s } })).status,
      200,
      s,
    );
  await waitFor(() => sitesOf('rd.example.com')[0]?.kind === 'routes');
  assert.deepEqual(
    sitesOf('rd.example.com')[0].redirects.map((x: any) => x.prefix),
    ['/eski-sayfa/', '/mcp/'],
  );
  assert.equal((await remove(member, 'rd.example.com/eski-sayfa/')).status, 200);
  assert.equal((await remove(member, 'rd.example.com/mcp/')).status, 200);
  assert.deepEqual(sitesOf('rd.example.com'), []);
  assert.equal(count('SELECT COUNT(*) AS n FROM redirects'), 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM route_hosts'), 0);
  rdb.close();
});
