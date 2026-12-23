// What an MCP token with limits can reach.

import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import assert from 'node:assert/strict';
import { dir, agentCalls, CORE_PORT } from './state.ts';
import { admin, member } from './sign-in.ts';
import { call, mcp } from './harness.ts';

test('MCP token scopes: chosen projects, apps, services, groups and servers, and nothing around them', async () => {
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const adminId = (reg.prepare(`SELECT id FROM users WHERE email = 'admin@example.com'`).get() as { id: number }).id;
  const ins = (sql: string, ...v: (string | number | null)[]) => Number(reg.prepare(sql).run(...v).lastInsertRowid);
  const project = (slug: string, port: number, server: number | null = null) =>
    ins(
      `INSERT INTO projects (slug, name, domain, gw_port, owner_id, status, server_id) VALUES (?, ?, ?, ?, ?, 'running', ?)`,
      slug,
      slug,
      `${slug}.example.org`,
      port,
      adminId,
      server,
    );
  let port = 54910;
  const app = (slug: string, server: number | null = null) =>
    ins(
      `INSERT INTO apps (port_a, port_b, slug, name, owner_id, repo_url, domain, status, active_port, live_deployment_id, server_id) VALUES (?, ?, ?, ?, ?, '', ?, 'live', 54910, 999999, ?)`,
      port++,
      port++,
      slug,
      slug,
      adminId,
      `${slug}.example.org`,
      server,
    );
  const service = (slug: string, port: number) =>
    ins(
      `INSERT INTO services (slug, name, template, owner_id, port, status) VALUES (?, ?, 'redis', ?, ?, 'running')`,
      slug,
      slug,
      adminId,
      port,
    );
  project('sc-api', 54901);
  const projectB = project('sc-secret', 54902);
  const site = app('sc-site');
  app('sc-hidden');
  service('sc-cache', 54903);
  service('sc-vault', 54904);
  const group = ins(`INSERT INTO groups (name, slug, created_by) VALUES ('Sc shop', 'sc-shop', ?)`, adminId);

  const create = (body: object, cookie = admin) =>
    call('/api/mcp/tokens', { method: 'POST', cookie, body: { name: 'sc', ...body } });
  const tokenFor = async (...scope: string[]) => {
    const r = await create({ scope });
    assert.equal(r.status, 201, r.text);
    return r.json.token as string;
  };
  const names = async (tok: string, q = '') =>
    ((await mcp(tok, 'tools/list', {}, q)).json.result.tools as { name: string }[]).map((t) => t.name).sort();
  const tool = async (tok: string, name: string, args: object = {}, q = '') => {
    const r = (await mcp(tok, 'tools/call', { name, arguments: args }, q)).json.result;
    return { error: r.isError === true, text: r.content[0].text as string };
  };

  // Exactly these tools: a new one is closed to limited tokens until someone decides otherwise (tool.ts).
  const ANY = ['hangar_check_domain', 'hangar_check_url', 'hangar_status'];
  const APP = [
    ...[
      'delete_job',
      'deploy',
      'folders',
      'get',
      'get_deployment',
      'get_stats',
      'list',
      'list_env',
      'list_files',
      'list_jobs',
    ],
    ...['logs', 'manage', 'read_files', 'rollback', 'routes', 'run_job', 'save_job', 'secret_files', 'set_env'],
    ...['update', 'write_files'],
  ].map((x) => `app_${x}`);
  const SERVICE = ['backup', 'get', 'list', 'manage', 'update'].map((x) => `service_${x}`);
  const site1 = await tokenFor('app:sc-site');
  assert.deepEqual(await names(site1), [...ANY, ...APP].sort());
  assert.deepEqual(await names(await tokenFor('service:sc-cache')), [...ANY, ...SERVICE].sort());
  const api1 = await names(await tokenFor('project:sc-api'));
  assert.ok(api1.includes('supabase_execute_sql') && !api1.some((n) => /^(app|service)_/.test(n)));
  assert.ok(!api1.some((n) => /create_project|delete_project|clone|cloud|diff/.test(n)), api1.join(','));

  // The case this is for: one project and one website.
  const both = await tokenFor('project:sc-api', 'app:sc-site');
  const status = await tool(both, 'hangar_status');
  const st = JSON.parse(status.text);
  assert.deepEqual(
    [st.supabase_projects, st.apps, st.services, st.groups].map((l) => l.map((x: { slug: string }) => x.slug)),
    [['sc-api'], ['sc-site'], [], []],
  );
  assert.doesNotMatch(status.text, /sc-secret|sc-hidden|sc-vault|demo/);
  assert.equal(JSON.parse((await tool(both, 'app_list')).text).length, 1);
  assert.equal(JSON.parse((await tool(both, 'supabase_list_projects')).text).length, 1);
  // One project: it need not be named.
  assert.equal((await tool(both, 'supabase_execute_sql', { query: 'select 1' })).error, false);
  const init = await mcp(both, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  });
  assert.match(init.json.result.instructions, /limited to: project sc-api, app sc-site\./);

  // Every tool it has, aimed at something outside: refused, and nothing reaches the agent.
  const wide = await tokenFor('project:sc-api', 'app:sc-site', 'service:sc-cache');
  const defs = (await mcp(wide, 'tools/list')).json.result.tools as {
    name: string;
    inputSchema: { properties: Record<string, { type?: string; enum?: string[] }>; required?: string[] };
  }[];
  const before = agentCalls.length;
  let aimed = 0;
  for (const d of defs) {
    const key = ['project', 'app', 'service'].find((k) => k in d.inputSchema.properties);
    if (!key) continue;
    const args: Record<string, unknown> = {};
    for (const k of d.inputSchema.required ?? []) {
      const t = d.inputSchema.properties[k];
      args[k] = t.enum?.[0] ?? (t.type === 'array' ? [] : t.type === 'object' ? {} : t.type === 'integer' ? 1 : 'x');
    }
    args[key] = { project: 'sc-secret', app: 'sc-hidden', service: 'sc-vault' }[key];
    const r = await tool(wide, d.name, args);
    assert.ok(r.error && /NOT_FOUND/.test(r.text), `${d.name}: ${r.text.slice(0, 200)}`);
    aimed++;
  }
  assert.ok(aimed > 50, String(aimed));
  assert.deepEqual(
    agentCalls.slice(before).filter((c) => /sc-(secret|hidden|vault)/.test(c)),
    [],
  );

  // Nor by way of something it may change: links and paths on others.
  const link = await tool(wide, 'app_update', { app: 'sc-site', supabase_project: 'sc-secret', supabase_secret: true });
  assert.ok(link.error, link.text);
  assert.ok((await tool(wide, 'app_update', { app: 'sc-site', services: ['sc-vault'] })).error);
  const route = { domain: 'sc-hidden.example.org', path_prefix: '/x/' };
  assert.ok((await tool(wide, 'app_routes', { app: 'sc-site', action: 'set', routes: [route] })).error);
  reg.prepare(`INSERT INTO route_hosts (domain, owner_id) VALUES ('sc-paths.example.org', ?)`).run(adminId);
  const host = { domain: 'sc-paths.example.org', path_prefix: '/x/' };
  assert.ok((await tool(wide, 'app_routes', { app: 'sc-site', action: 'set', routes: [host] })).error);
  const linked = reg.prepare(`SELECT supabase_project, services FROM apps WHERE id = ?`).get(site);
  assert.deepEqual({ ...linked }, { supabase_project: null, services: '[]' });
  // Linked by someone else: the token cannot turn on the project's secret key, or build from the owner's other repos.
  reg.prepare(`UPDATE apps SET supabase_project = 'sc-secret' WHERE id = ?`).run(site);
  const secret = await tool(wide, 'app_update', { app: 'sc-site', supabase_secret: true });
  assert.match(secret.text, /APP_SUPABASE_PROJECT_NOT_FOUND/);
  reg.prepare(`UPDATE apps SET supabase_project = NULL WHERE id = ?`).run(site);
  reg
    .prepare(`UPDATE apps SET github_repo = 'acme/private', github_installation_id = 1 WHERE slug = 'sc-hidden'`)
    .run();
  const repo = await tool(wide, 'app_update', { app: 'sc-site', repo_url: 'https://github.com/acme/private' });
  assert.match(repo.text, /APP_REPO_OUTSIDE_TOKEN/);
  assert.equal((reg.prepare('SELECT repo_url AS r FROM apps WHERE id = ?').get(site) as { r: string }).r, '');
  // The archive upload takes the token too.
  const upload = (slug: string) =>
    fetch(`http://127.0.0.1:${CORE_PORT}/api/apps/${slug}/source/archive`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${site1}`, 'x-forwarded-host': 'panel.example.com' },
      body: Buffer.from([0x1f, 0x8b, 0, 0]),
    }).then((r) => r.status);
  assert.equal(await upload('sc-hidden'), 404);
  assert.equal(await upload('sc-site'), 200);

  // ?project= narrows further, never widens.
  assert.ok(!(await names(both, '?project=sc-api')).includes('app_list'));
  assert.equal((await mcp(both, 'tools/list', {}, '?project=sc-secret')).status, 403);

  // A group and a server are followed as they change.
  const shop = await create({ scope: ['group:sc-shop'] });
  assert.equal((await mcp(shop.json.token, 'tools/list')).status, 403, 'an empty group reaches nothing');
  reg.prepare('UPDATE apps SET group_id = ? WHERE id = ?').run(group, site);
  assert.deepEqual(await names(shop.json.token), [...ANY, ...APP].sort());
  const node = ins(`INSERT INTO servers (name, token_hash) VALUES ('sc-node', 'x')`);
  app('sc-far', node);
  const dns = await tool(wide, 'hangar_check_domain', { domain: 'example.org', server: 'sc-node' });
  assert.match(dns.text, /SERVER_UNKNOWN/);
  assert.doesNotMatch(dns.text, /sc-node.*sc-node/);
  const far = await tokenFor(`server:${node}`);
  assert.deepEqual(
    JSON.parse((await tool(far, 'app_list')).text).map((a: { slug: string }) => a.slug),
    ['sc-far'],
  );

  // Shown with names; changed without a new token.
  const listed = async () =>
    (await call('/api/mcp/tokens', { cookie: admin })).json.tokens as { id: number; scope: { ref: string }[] | null }[];
  const row = (await listed()).find((t) => t.scope?.length === 2)!;
  assert.deepEqual(
    row.scope!.map((x) => x.ref),
    ['app:sc-site', 'project:sc-api'],
  );
  const patch = (id: number, scope: unknown, cookie = admin) =>
    call(`/api/mcp/tokens/${id}`, { method: 'PATCH', cookie, body: { scope } });
  assert.equal((await patch(row.id, ['service:sc-cache'], member)).status, 404, "another user's token");
  assert.equal((await patch(row.id, [])).json.code, 'TOKEN_SCOPE_EMPTY');
  assert.equal((await patch(row.id, ['service:sc-cache'])).status, 200);
  assert.deepEqual(await names(both), [...ANY, ...SERVICE].sort());

  // Only what the user reaches can be chosen.
  for (const x of ['project:sc-api', 'app:sc-site', 'service:sc-cache', 'group:sc-shop', 'server:0', 'app:nope', 'x'])
    assert.equal((await create({ scope: [x] }, member)).json.code, 'TOKEN_SCOPE_NOT_FOUND', x);
  const options = (await call('/api/mcp/scope-options', { cookie: member })).json;
  assert.deepEqual(options.servers, []);
  assert.doesNotMatch(JSON.stringify(options), /sc-/);
  const mine = (await call('/api/mcp/scope-options', { cookie: admin })).json;
  assert.ok(mine.groups.some((g: { ref: string; members: number }) => g.ref === 'group:sc-shop' && g.members === 1));
  assert.ok(mine.servers.some((x: { ref: string }) => x.ref === 'server:0'));

  // Deleted, and another one made with its name and (SQLite) its id: not the same thing.
  const gone = await tokenFor('project:sc-secret');
  reg.prepare('DELETE FROM projects WHERE id = ?').run(projectB);
  assert.equal(project('sc-secret', 54902), projectB);
  const after = await mcp(gone, 'tools/list');
  assert.equal(after.status, 403);
  assert.match(after.text, /TOKEN_SCOPE_GONE/);
  // Going back to an older Hangar: it knows project_slug only, where NULL means everything.
  const slugs = reg.prepare('SELECT project_slug FROM mcp_tokens WHERE limited = 1 AND user_id = ?').all(adminId) as {
    project_slug: string | null;
  }[];
  assert.ok(slugs.length > 5 && slugs.every((x) => x.project_slug !== null));

  for (const t of await listed()) await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  assert.equal((reg.prepare('SELECT count(*) AS n FROM mcp_token_scopes').get() as { n: number }).n, 0);
  reg.exec(`DELETE FROM route_hosts WHERE domain = 'sc-paths.example.org'`);
  for (const t of ['projects', 'apps', 'services', 'groups']) reg.exec(`DELETE FROM ${t} WHERE slug LIKE 'sc-%'`);
  reg.exec(`DELETE FROM servers WHERE name = 'sc-node'`);
  reg.close();
});
