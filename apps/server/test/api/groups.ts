// Savings, groups and the group canvas.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { call, waitFor, waitApp, mcp } from './harness.ts';
import { admin, member } from './sign-in.ts';
import { dir } from './state.ts';

test('savings suggestions: only after the grace period, only for used projects, only zero-use components', async () => {
  const created = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Saver', slug: 'saver', domain: 'saver.example.com' },
  });
  assert.ok(created.status < 300, created.text);
  await waitFor(async () => (await call('/api/projects/saver', { cookie: admin })).json.project?.status === 'running');
  // New project: nothing to suggest even without any use.
  assert.deepEqual((await call('/api/projects/saver/savings', { cookie: admin })).json.savings, []);
  // Twenty days later, with traffic only to the Data API.
  const sdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  sdb.prepare(`UPDATE projects SET created_at = datetime('now', '-20 days') WHERE slug = 'saver'`).run();
  const now = Math.floor(Date.now() / 1000);
  const add = sdb.prepare(
    'INSERT OR REPLACE INTO request_stats (key, ts, n, e4, e5, bytes, api) VALUES (?, ?, ?, 0, 0, 0, ?)',
  );
  add.run('project-saver', now - 19 * 86400 - 600, 1, JSON.stringify({ rest: 1 })); // Hangar has been counting for 19 days and a bit: this one is just outside of them
  add.run('project-saver', now - 3600, 150, JSON.stringify({ rest: 150 }));
  sdb.close();
  const sv = (await call('/api/projects/saver/savings', { cookie: admin })).json.savings;
  assert.deepEqual(
    sv.map((x: { component: string }) => x.component),
    ['auth', 'storage'],
    JSON.stringify(sv),
  );
  assert.equal(sv[1].mb, 85);
  assert.match(sv[1].message, /^150 requests in the last 19 days/);
  // "Don't suggest" hides it for good; the overview total follows.
  assert.equal(
    (
      await call('/api/projects/saver/savings/dismiss', {
        method: 'POST',
        cookie: admin,
        body: { component: 'storage' },
      })
    ).status,
    200,
  );
  assert.deepEqual(
    (await call('/api/projects/saver/savings', { cookie: admin })).json.savings.map(
      (x: { component: string }) => x.component,
    ),
    ['auth'],
  );
  const all = (await call('/api/savings', { cookie: admin })).json;
  assert.ok(all.projects.some((x: { slug: string }) => x.slug === 'saver'));
  assert.equal((await call('/api/savings', { cookie: member })).status, 403);
  await call('/api/projects/saver', { method: 'DELETE', cookie: admin, body: { confirm: 'saver' } });
});

test('groups: CRUD, access rules, suggestions (links, routes, same repo), delete keeps members, MCP', async () => {
  const waitSvc = async (slug: string) =>
    waitFor(async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running');
  // Patio: a website and an API from one repo (two folders), the API on /api/ of the site's domain and with a Redis.
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug: 'plcache' } }))
      .status,
    201,
  );
  await waitSvc('plcache');
  const mk = async (cookie: string, body: Record<string, unknown>) => {
    const r = await call('/api/apps', { method: 'POST', cookie, body });
    assert.equal(r.status, 201, r.text);
    await waitApp(String(body.slug), cookie, (j) => j.app.status === 'live');
  };
  await mk(member, { slug: 'patio-web', repoUrl: 'acme/patio', rootDir: 'web', domain: 'patio.example.com' });
  await mk(member, {
    slug: 'patio-api',
    repoUrl: 'https://github.com/acme/patio.git',
    rootDir: 'api',
    domain: 'plapi.example.com',
    services: ['plcache'],
  });
  const route = await call('/api/apps/patio-api/routes', {
    method: 'PUT',
    cookie: member,
    body: { routes: [{ domain: 'patio.example.com', pathPrefix: '/api/' }] },
  });
  assert.equal(route.status, 200, route.text);
  // Merch: two apps from two repos, nothing links them.
  await mk(member, { slug: 'merch-web', repoUrl: 'acme/merch-web', domain: 'merch.example.com' });
  await mk(member, { slug: 'merch-api', repoUrl: 'acme/merch-api', domain: 'mlapi.example.com' });
  // The admin's app on the admin's Supabase project.
  await mk(admin, {
    slug: 'admsite',
    repoUrl: 'acme/admsite',
    domain: 'admsite.example.com',
    supabaseProject: 'adminproj',
  });

  type Sug = {
    key: string;
    name: string;
    members: { type: string; slug: string }[];
    links: { a: string; b: string; kind: string }[];
  };
  const sugs = async (cookie: string) => (await call('/api/groups', { cookie })).json.suggestions as Sug[];
  const has = (s: Sug, ...ids: string[]) => ids.every((id) => s.members.some((m) => `${m.type}:${m.slug}` === id));
  let ms = await sugs(member);
  const pl = ms.find((s) => has(s, 'app:patio-web'))!;
  assert.ok(pl, JSON.stringify(ms));
  assert.equal(pl.key, 'app:patio-api,app:patio-web,service:plcache');
  assert.equal(pl.name, 'patio', 'common prefix of the app names (the service is "plcache")');
  // Service members carry their template and its category (the panel shows ready-made web apps as apps).
  assert.deepEqual(
    pl.members.filter((m) => m.type === 'service'),
    [{ type: 'service', slug: 'plcache', name: 'Redis', template: 'redis', category: 'database' }],
  );
  assert.deepEqual([...new Set(pl.links.map((l) => l.kind))].sort(), ['repo', 'route', 'service']);
  assert.ok(!ms.some((s) => has(s, 'app:merch-web') || has(s, 'app:merch-api')), 'no link, no suggestion');
  assert.ok(!ms.some((s) => has(s, 'app:admsite')), "the admin's resources are not suggested to a member");
  let as = await sugs(admin);
  const adm = as.find((s) => has(s, 'app:admsite', 'project:adminproj'));
  assert.ok(
    adm && adm.links.some((l) => l.kind === 'supabase' && l.a === 'app:admsite' && l.b === 'project:adminproj'),
    JSON.stringify(as),
  );
  const admEnv = (await call('/api/apps/admsite/env', { cookie: admin })).json.sources;
  assert.equal(admEnv.length, 1);
  assert.equal(admEnv[0].kind, 'supabase');
  assert.equal(admEnv[0].slug, 'adminproj');
  assert.ok(
    admEnv[0].names.includes('NEXT_PUBLIC_SUPABASE_URL') && !admEnv[0].names.includes('SUPABASE_SECRET_KEY'),
    JSON.stringify(admEnv),
  );
  // "Don't suggest": gone for good.
  assert.equal(
    (await call('/api/groups/suggestions/dismiss', { method: 'POST', cookie: admin, body: { key: adm!.key } })).status,
    200,
  );
  as = await sugs(admin);
  assert.ok(!as.some((s) => s.key === adm!.key));

  // Create (one click from the suggestion) and validation.
  assert.equal((await call('/api/groups', { method: 'POST', cookie: member, body: { name: '  ' } })).status, 400);
  assert.equal(
    (await call('/api/groups', { method: 'POST', cookie: member, body: { name: 'x'.repeat(41) } })).status,
    400,
  );
  assert.equal(
    (
      await call('/api/groups', {
        method: 'POST',
        cookie: member,
        body: { name: 'X', members: [{ type: 'app', slug: 'admsite' }] },
      })
    ).status,
    404,
    "someone else's app",
  );
  assert.equal(
    (
      await call('/api/groups', {
        method: 'POST',
        cookie: member,
        body: { name: 'X', members: [{ type: 'nope', slug: 'admsite' }] },
      })
    ).status,
    400,
  );
  const c = await call('/api/groups', { method: 'POST', cookie: member, body: { name: 'Patio', members: pl.members } });
  assert.equal(c.status, 201, c.text);
  assert.equal(c.json.group.slug, 'patio');
  assert.deepEqual(
    c.json.group.members.map((m: any) => `${m.type}:${m.slug}`),
    ['app:patio-api', 'app:patio-web', 'service:plcache'],
  );
  assert.equal(
    (await call('/api/groups', { method: 'POST', cookie: admin, body: { name: 'Patio' } })).json.group.slug,
    'patio-2',
    'unique slug',
  );
  ms = await sugs(member);
  assert.ok(!ms.some((s) => has(s, 'app:patio-web')), 'grouped resources are not suggested');
  // The group is shown with each resource.
  assert.deepEqual((await call('/api/apps/patio-web', { cookie: member })).json.app.group, {
    slug: 'patio',
    name: 'Patio',
  });
  assert.equal((await call('/api/services/plcache', { cookie: member })).json.service.group.slug, 'patio');
  assert.equal(
    (await call('/api/apps', { cookie: member })).json.apps.find((a: any) => a.slug === 'merch-web').group,
    null,
  );
  // Detail with members' containers (the overview panel).
  const det = (await call('/api/groups/patio', { cookie: member })).json;
  assert.deepEqual(
    det.members.map((m: any) => [m.type, m.slug, Array.isArray(m.containers)]),
    [
      ['app', 'patio-api', true],
      ['app', 'patio-web', true],
      ['service', 'plcache', true],
    ],
  );

  // Access: the admin adds an app of theirs; the member does not see it and can no longer rename or delete the group.
  assert.equal(
    (await call('/api/apps/admsite/group', { method: 'PUT', cookie: member, body: { group: 'patio' } })).status,
    404,
  );
  assert.equal(
    (await call('/api/apps/admsite/group', { method: 'PUT', cookie: admin, body: { group: 'patio' } })).status,
    200,
  );
  const mine = (await call('/api/groups', { cookie: member })).json.groups.find((g: any) => g.slug === 'patio');
  assert.equal(mine.members.length, 3);
  assert.equal(mine.canEdit, false);
  assert.ok(!JSON.stringify((await call('/api/groups/patio', { cookie: member })).json).includes('admsite'));
  assert.equal((await call('/api/groups/patio', { cookie: admin })).json.group.members.length, 4);
  assert.equal(
    (await call('/api/groups/patio', { method: 'PATCH', cookie: member, body: { name: 'PL' } })).status,
    403,
  );
  assert.equal((await call('/api/groups/patio', { method: 'DELETE', cookie: member })).status, 403);
  // A group with none of the member's resources is invisible to them.
  assert.equal(
    (
      await call('/api/groups', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Internal', members: [{ type: 'project', slug: 'adminproj' }] },
      })
    ).status,
    201,
  );
  assert.ok(
    !(await call('/api/groups', { cookie: member })).json.groups.some(
      (g: any) => g.slug === 'internal' || g.slug === 'patio-2',
    ),
  );
  assert.equal((await call('/api/groups/internal', { cookie: member })).status, 404);
  assert.equal(
    (await call('/api/apps/merch-web/group', { method: 'PUT', cookie: member, body: { group: 'internal' } })).status,
    404,
  );
  assert.equal((await call('/api/projects/adminproj', { cookie: admin })).json.project.group.slug, 'internal');
  // Out again: the member can edit.
  assert.deepEqual(
    (await call('/api/apps/admsite/group', { method: 'PUT', cookie: admin, body: { group: null } })).json,
    { group: null },
  );
  const ren = await call('/api/groups/patio', { method: 'PATCH', cookie: member, body: { name: 'Patio App' } });
  assert.equal(ren.status, 200, ren.text);
  assert.equal(ren.json.group.slug, 'patio', 'renaming keeps the slug');

  // A new group from a resource page; a resource is in one group at most.
  const ng = await call('/api/projects/demo/group', { method: 'PUT', cookie: member, body: { newGroup: 'Merch' } });
  assert.deepEqual(ng.json, { group: { slug: 'merch', name: 'Merch' } }, ng.text);
  assert.equal(
    (await call('/api/apps/merch-web/group', { method: 'PUT', cookie: member, body: { group: 'merch' } })).status,
    200,
  );
  assert.equal(
    (await call('/api/apps/patio-api/group', { method: 'PUT', cookie: member, body: { group: 'Merch' } })).status,
    200,
    'by name too',
  );
  const after = (await call('/api/groups', { cookie: member })).json.groups;
  assert.deepEqual(
    after.find((g: any) => g.slug === 'patio').members.map((m: any) => m.slug),
    ['patio-web', 'plcache'],
  );
  assert.deepEqual(
    after
      .find((g: any) => g.slug === 'merch')
      .members.map((m: any) => m.slug)
      .sort(),
    ['demo', 'merch-web', 'patio-api'],
  );

  // "Add members": several at once, moving them out of their group; validation and access.
  const add = await call('/api/groups/patio/members', {
    method: 'POST',
    cookie: member,
    body: {
      members: [
        { type: 'app', slug: 'merch-web' },
        { type: 'project', slug: 'demo' },
        { type: 'app', slug: 'patio-web' },
      ],
    },
  });
  assert.equal(add.status, 200, add.text);
  assert.deepEqual(add.json.group.members.map((m: any) => m.slug).sort(), [
    'demo',
    'merch-web',
    'patio-web',
    'plcache',
  ]);
  assert.deepEqual(
    (await call('/api/groups/merch', { cookie: member })).json.group.members.map((m: any) => m.slug),
    ['patio-api'],
  );
  assert.equal(
    (await call('/api/groups/patio/members', { method: 'POST', cookie: member, body: { members: [] } })).status,
    400,
  );
  assert.equal(
    (
      await call('/api/groups/patio/members', {
        method: 'POST',
        cookie: member,
        body: { members: [{ type: 'app', slug: 'admsite' }] },
      })
    ).status,
    404,
    "someone else's app",
  );
  assert.equal(
    (
      await call('/api/groups/internal/members', {
        method: 'POST',
        cookie: member,
        body: { members: [{ type: 'app', slug: 'merch-web' }] },
      })
    ).status,
    404,
    'an invisible group',
  );
  assert.equal((await call('/api/apps/patio-web', { cookie: member })).json.app.group.slug, 'patio');
  const back = await call('/api/groups/merch/members', {
    method: 'POST',
    cookie: member,
    body: {
      members: [
        { type: 'app', slug: 'merch-web' },
        { type: 'project', slug: 'demo' },
      ],
    },
  });
  assert.equal(back.json.group.members.length, 3, back.text);

  // MCP: list, set, the group in list tools and hangar_status; read-only tokens only list.
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'groups' } })).json.token;
  const ro = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'groups-ro', readOnly: true } })
  ).json.token;
  const tool = async (t: string, name: string, args: Record<string, unknown>) => {
    const r = (await mcp(t, 'tools/call', { name, arguments: args })).json.result;
    return {
      error: r.isError === true,
      text: r.content[0].text as string,
      json: r.isError ? null : JSON.parse(r.content[0].text),
    };
  };
  const listed = await tool(tok, 'hangar_groups', { action: 'list' });
  assert.ok(
    listed.json.groups.some((g: any) => g.slug === 'merch' && g.members.length === 3),
    listed.text,
  );
  assert.ok(!listed.text.includes('internal'));
  const set = await tool(tok, 'hangar_groups', { action: 'set', type: 'app', slug: 'merch-api', group: 'merch' });
  assert.equal(set.json.group.slug, 'merch', set.text);
  assert.equal(
    (await tool(tok, 'hangar_groups', { action: 'set', type: 'app', slug: 'admsite', group: 'merch' })).error,
    true,
  );
  assert.equal((await tool(tok, 'app_list', {})).json.find((a: any) => a.slug === 'merch-api').group.slug, 'merch');
  assert.equal((await tool(tok, 'service_list', {})).json.find((s: any) => s.slug === 'plcache').group.slug, 'patio');
  const st = await tool(tok, 'hangar_status', {});
  assert.equal(st.json.apps.find((a: any) => a.slug === 'merch-api').group, 'merch');
  assert.ok(st.json.groups.some((g: any) => g.slug === 'patio'));
  assert.equal((await tool(ro, 'hangar_groups', { action: 'list' })).error, false);
  assert.equal((await tool(ro, 'hangar_groups', { action: 'create', name: 'Nope' })).error, true);
  const mc = await tool(tok, 'hangar_groups', {
    action: 'create',
    name: 'Tmp',
    members: [{ type: 'service', slug: 'plcache' }],
  });
  assert.equal(mc.json.created.slug, 'tmp', mc.text);
  assert.equal((await tool(tok, 'hangar_groups', { action: 'delete', group: 'tmp' })).json.deleted, 'tmp');
  assert.equal(
    (await call('/api/services/plcache', { cookie: member })).json.service.group,
    null,
    'deleting a group keeps its members',
  );

  // Deleting a group keeps its members (ungrouped); deleting a resource leaves its group.
  assert.equal((await call('/api/groups/merch', { method: 'DELETE', cookie: admin })).status, 200);
  assert.equal((await call('/api/groups/merch', { cookie: member })).status, 404);
  assert.equal((await call('/api/projects/demo', { cookie: member })).json.project.group, null);
  assert.equal((await call('/api/apps/merch-web', { cookie: member })).json.app.group, null);
  assert.equal(
    (await call('/api/apps/patio-web', { method: 'DELETE', cookie: member, body: { confirm: 'patio-web' } })).status,
    200,
  );
  const left = (await call('/api/groups/patio', { cookie: member })).json.group;
  assert.equal(left.members.length, 0, JSON.stringify(left));
  assert.equal(left.canEdit, true);
  // Audit.
  const log = (await call('/api/audit?kind=group&limit=100', { cookie: admin })).json.entries as {
    action: string;
    target: string;
  }[];
  for (const a of ['group.create', 'group.rename', 'group.delete', 'group.member', 'group.suggestion.dismiss'])
    assert.ok(
      log.some((e) => e.action === a),
      a,
    );
  for (const s of ['patio-api', 'merch-web', 'merch-api', 'admsite'])
    await call(`/api/apps/${s}`, { method: 'DELETE', cookie: s === 'admsite' ? admin : member, body: { confirm: s } });
  await call('/api/services/plcache', { method: 'DELETE', cookie: member, body: { confirm: 'plcache' } });
});

test('group canvas: graph (service links, Supabase, path routes, workers, cron), access, shared layout, MCP get', async () => {
  const waitSvc = async (slug: string) =>
    waitFor(async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running');
  for (const [template, slug] of [
    ['postgres', 'stdb'],
    ['redis', 'stcache'],
  ]) {
    assert.equal(
      (await call('/api/services', { method: 'POST', cookie: member, body: { template, slug } })).status,
      201,
    );
    await waitSvc(slug);
  }
  const mk = async (cookie: string, body: Record<string, unknown>) => {
    const r = await call('/api/apps', { method: 'POST', cookie, body });
    assert.equal(r.status, 201, r.text);
    await waitApp(String(body.slug), cookie, (j) => j.app.status === 'live');
  };
  await mk(member, { slug: 'store-web', repoUrl: 'acme/store', rootDir: 'web', domain: 'store.example.com' });
  await mk(member, {
    slug: 'store-api',
    repoUrl: 'acme/store',
    rootDir: 'api',
    domain: 'stapi.example.com',
    services: ['stdb', 'stcache'],
    supabaseProject: 'demo',
  });
  // The admin's back office uses the member's database.
  await mk(admin, {
    slug: 'store-admin',
    repoUrl: 'acme/store-admin',
    domain: 'stadmin.example.com',
    services: ['stdb'],
  });
  const rt = await call('/api/apps/store-api/routes', {
    method: 'PUT',
    cookie: member,
    body: {
      routes: [
        { domain: 'store.example.com', pathPrefix: '/api/' },
        { domain: 'store.example.com', pathPrefix: '/ws/' },
      ],
    },
  });
  assert.equal(rt.status, 200, rt.text);
  assert.equal(
    (
      await call('/api/apps/store-api/jobs', {
        method: 'POST',
        cookie: member,
        body: { kind: 'worker', name: 'queue', command: 'node worker.js' },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await call('/api/apps/store-api/jobs', {
        method: 'POST',
        cookie: member,
        body: { kind: 'cron', name: 'nightly', command: 'npm run cleanup', schedule: '0 3 * * *' },
      })
    ).status,
    201,
  );
  const members = [
    ['app', 'store-web'],
    ['app', 'store-api'],
    ['service', 'stdb'],
    ['service', 'stcache'],
    ['project', 'demo'],
  ].map(([type, slug]) => ({ type, slug }));
  assert.equal(
    (await call('/api/groups', { method: 'POST', cookie: member, body: { name: 'Store', members } })).status,
    201,
  );
  assert.equal(
    (await call('/api/apps/store-admin/group', { method: 'PUT', cookie: admin, body: { group: 'store' } })).status,
    200,
  );

  type G = {
    nodes: any[];
    edges: { from: string; to: string; kind: string; label: string }[];
    layout: Record<string, [number, number]>;
  };
  const graph = async (cookie: string) => {
    const r = await call('/api/groups/store/graph', { cookie });
    assert.equal(r.status, 200, r.text);
    return r.json as G;
  };
  let g = await graph(member);
  assert.deepEqual(g.nodes.map((n) => n.id).sort(), [
    'app:store-api',
    'app:store-web',
    'job:store-api:nightly',
    'job:store-api:queue',
    'project:demo',
    'service:stcache',
    'service:stdb',
  ]);
  const edges = (x: G) => x.edges.map((e) => `${e.kind} ${e.from} > ${e.to}${e.label ? ` [${e.label}]` : ''}`).sort();
  assert.deepEqual(edges(g), [
    'job job:store-api:nightly > app:store-api',
    'job job:store-api:queue > app:store-api',
    'route app:store-web > app:store-api [/api/, /ws/]',
    'service app:store-api > service:stcache [uses]',
    'service app:store-api > service:stdb [uses]',
    'supabase app:store-api > project:demo [Supabase]',
  ]);
  const node = (x: G, id: string) => x.nodes.find((n) => n.id === id);
  assert.equal(node(g, 'app:store-web').domain, 'store.example.com');
  assert.equal(node(g, 'app:store-api').lastDeploy.status, 'live');
  assert.deepEqual(node(g, 'service:stdb').volumes, [
    { name: 'stdb-data', path: '/var/lib/postgresql/data', container: 'postgres' },
  ]);
  assert.equal(node(g, 'service:stdb').templateName, 'PostgreSQL');
  assert.deepEqual(node(g, 'service:stcache').volumes, [], 'no volumes known (template without them)');
  assert.ok(node(g, 'project:demo').components.includes('auth'));
  assert.equal(node(g, 'job:store-api:nightly').type, 'cron');
  assert.equal(node(g, 'job:store-api:nightly').schedule, '0 3 * * *');
  assert.equal(node(g, 'job:store-api:queue').type, 'worker');
  assert.ok(!JSON.stringify(g).includes('store-admin'), 'the member does not see the admin app or its edge');
  // The admin sees everything, the back office's edge included.
  const ga = await graph(admin);
  assert.equal(ga.nodes.length, 8);
  assert.ok(edges(ga).includes('service app:store-admin > service:stdb [uses]'));

  // Layout: merged, rounded, only visible nodes; the same for everyone; reset touches only what one sees.
  const put = (cookie: string, positions: unknown) =>
    call('/api/groups/store/layout', { method: 'PUT', cookie, body: { positions } });
  let r = await put(member, { 'app:store-web': [10.4, -20.6], 'app:store-admin': [5, 5], bogus: [1, 1] });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.layout, { 'app:store-web': [10, -21] });
  assert.equal((await put(member, { 'app:store-web': ['x', 1] })).status, 400);
  assert.equal((await put(member, { 'app:store-web': [1e9, 1] })).status, 400);
  assert.equal((await put(member, 'abc')).status, 400);
  await put(admin, { 'app:store-admin': [300, 400], 'service:stdb': [0, 500] });
  assert.deepEqual((await graph(admin)).layout, {
    'app:store-web': [10, -21],
    'app:store-admin': [300, 400],
    'service:stdb': [0, 500],
  });
  assert.deepEqual(
    (await graph(member)).layout,
    { 'app:store-web': [10, -21], 'service:stdb': [0, 500] },
    'shared, filtered',
  );
  r = await put(member, null);
  assert.deepEqual(r.json.layout, {});
  assert.deepEqual(
    (await graph(admin)).layout,
    { 'app:store-admin': [300, 400] },
    "the member's reset keeps what they cannot see",
  );

  // A group the member cannot see; an empty group.
  assert.equal((await call('/api/groups', { method: 'POST', cookie: admin, body: { name: 'Empty' } })).status, 201);
  assert.equal((await call('/api/groups/empty/graph', { cookie: member })).status, 404);
  assert.equal(
    (await call('/api/groups/empty/layout', { method: 'PUT', cookie: member, body: { positions: null } })).status,
    404,
  );
  const empty = (await call('/api/groups/empty/graph', { cookie: admin })).json;
  assert.deepEqual([empty.nodes, empty.edges, empty.layout], [[], [], {}]);

  // MCP: the same graph for an AI; read-only tokens may read it.
  const ro = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'canvas-ro', readOnly: true } })
  ).json.token;
  const res = (await mcp(ro, 'tools/call', { name: 'hangar_groups', arguments: { action: 'get', group: 'Store' } }))
    .json.result;
  assert.equal(res.isError, undefined, res.content[0].text);
  const got = JSON.parse(res.content[0].text);
  assert.equal(got.slug, 'store');
  assert.equal(got.nodes.length, 7);
  assert.ok(
    got.edges.some(
      (e: any) =>
        e.kind === 'route' && e.from === 'app:store-web' && e.to === 'app:store-api' && e.label === '/api/, /ws/',
    ),
  );
  assert.ok(got.nodes.find((n: any) => n.id === 'service:stdb').volumes.includes('stdb-data'));
  assert.ok(!res.content[0].text.includes('store-admin'));

  // Deleting a resource drops its node, its edges and (on the next save) its position.
  assert.equal(
    (await call('/api/apps/store-web', { method: 'DELETE', cookie: member, body: { confirm: 'store-web' } })).status,
    200,
  );
  g = await graph(member);
  assert.ok(!g.nodes.some((n) => n.id === 'app:store-web') && !g.edges.some((e) => e.kind === 'route'));
  for (const [s, c] of [
    ['store-api', member],
    ['store-admin', admin],
  ])
    await call(`/api/apps/${s}`, { method: 'DELETE', cookie: c, body: { confirm: s } });
  for (const s of ['stdb', 'stcache'])
    await call(`/api/services/${s}`, { method: 'DELETE', cookie: member, body: { confirm: s } });
  for (const s of ['store', 'empty'])
    assert.equal((await call(`/api/groups/${s}`, { method: 'DELETE', cookie: admin })).status, 200);
});
