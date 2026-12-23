// Supabase projects: settings, e-mail templates, Studio, MCP tokens, domains.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, waitFor, mcp, cookieOf } from './harness.ts';
import { member, admin } from './sign-in.ts';
import { agentCalls, settingsCalls, logCleanups, fake, CORE_PORT, sqlCalls, domainCalls } from './state.ts';

test('projects: create, isolation between users, keys, settings', async () => {
  const bad = await call('/api/projects', {
    method: 'POST',
    cookie: member,
    body: { name: 'X', slug: 'Bad Slug', domain: 'x.example.com' },
  });
  assert.equal(bad.status, 400);
  const taken = await call('/api/projects', {
    method: 'POST',
    cookie: member,
    body: { name: 'W', slug: 'www', domain: 'www.example.com' },
  });
  assert.equal(taken.status, 400);
  const c1 = await call('/api/projects', {
    method: 'POST',
    cookie: member,
    body: { name: 'Demo', slug: 'demo', domain: 'demo.example.com' },
  });
  assert.equal(c1.status, 201);
  assert.equal(c1.json.project.url, 'https://demo.example.com');
  const dup = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Demo2', slug: 'demo2', domain: 'demo.example.com' },
  });
  assert.equal(dup.status, 409);
  await new Promise((r) => setTimeout(r, 300));
  const demo = (await call('/api/projects/demo', { cookie: member })).json.project;
  assert.equal(demo.status, 'running');
  // Where its gateway listens on its server (for a proxy of your own, proxy mode none).
  assert.match(demo.localAddress, /^127\.0\.0\.1:\d+$/);
  assert.ok(agentCalls.includes('PUT /proxy/sites'));

  const c2 = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Admin', slug: 'adminproj', domain: 'adm.example.com' },
  });
  assert.equal(c2.status, 201);
  const memberList = (await call('/api/projects', { cookie: member })).json.projects.map(
    (p: { slug: string }) => p.slug,
  );
  assert.deepEqual(memberList, ['demo']);
  assert.equal((await call('/api/projects/adminproj', { cookie: member })).status, 404);
  const adminList = (await call('/api/projects', { cookie: admin })).json.projects.map((p: { slug: string }) => p.slug);
  assert.deepEqual(adminList.sort(), ['adminproj', 'demo']);

  const keys = await call('/api/projects/demo/keys', { cookie: member });
  assert.equal(keys.json.publishable, 'value-of-SUPABASE_PUBLISHABLE_KEY');
  assert.equal(keys.json.secret, undefined);
  const settings = await call('/api/projects/demo/settings', { cookie: member });
  assert.equal(settings.json.settings.SMTP_PASS, false, 'write-only values are never returned');
  assert.equal(settings.json.callbackUrl, 'https://demo.example.com/auth/v1/callback');
  assert.equal(
    (await call('/api/projects/demo/settings', { method: 'PATCH', cookie: member, body: { POSTGRES_PASSWORD: 'x' } }))
      .status,
    400,
  );
  assert.equal(
    (await call('/api/projects/demo/settings', { method: 'PATCH', cookie: member, body: { DISABLE_SIGNUP: true } }))
      .status,
    200,
  );

  // The stored SMTP password goes only to the server it was given for (the fake agent has SMTP_HOST=value-of-SMTP_HOST).
  const lastSettings = () => settingsCalls.filter((x) => x.slug === 'demo').at(-1)!.values;
  const patch = (body: object) => call('/api/projects/demo/settings', { method: 'PATCH', cookie: member, body });
  assert.equal((await patch({ SMTP_HOST: 'smtp.attacker.example' })).status, 200);
  assert.deepEqual(
    lastSettings(),
    { SMTP_HOST: 'smtp.attacker.example', SMTP_PASS: '' },
    'a new host without a password clears it',
  );
  await patch({ SMTP_PORT: '2525', SMTP_PASS: '' });
  assert.deepEqual(
    lastSettings(),
    { SMTP_PORT: '2525', SMTP_PASS: '' },
    'a new port too (an empty password field is "not given")',
  );
  await patch({ SMTP_USER: 'someone-else' });
  assert.equal(lastSettings().SMTP_PASS, '', 'and a new user');
  await patch({ SMTP_HOST: 'smtp.attacker.example', SMTP_PASS: 'their-own' });
  assert.deepEqual(
    lastSettings(),
    { SMTP_HOST: 'smtp.attacker.example', SMTP_PASS: 'their-own' },
    'a password given with the change is used',
  );
  await patch({ SMTP_HOST: 'VALUE-of-SMTP_HOST', SMTP_SENDER_NAME: 'Demo' });
  assert.deepEqual(
    lastSettings(),
    { SMTP_HOST: 'VALUE-of-SMTP_HOST', SMTP_SENDER_NAME: 'Demo' },
    'same account: the password stays',
  );
  await patch({ SMTP_SENDER_NAME: 'Demo 2' });
  assert.deepEqual(lastSettings(), { SMTP_SENDER_NAME: 'Demo 2' });

  // Account linking, and several client IDs written with spaces.
  await patch({ ENABLE_MANUAL_LINKING: true, GOOGLE_CLIENT_ID: ' web-id, ios-id ,' });
  assert.deepEqual(lastSettings(), { ENABLE_MANUAL_LINKING: 'true', GOOGLE_CLIENT_ID: 'web-id,ios-id' });
});

test('log retention: off by default, admins set it, every server is cleaned at once', async () => {
  const days = async () => (await call('/api/system', { cookie: admin })).json.logDays;
  const put = (d: unknown, cookie = admin) =>
    call('/api/system/log-retention', { method: 'PUT', cookie, body: { days: d } });
  assert.equal(await days(), 0);
  assert.equal((await put(30, member)).status, 403);
  for (const bad of [-1, 1.5, '30', 3651, null]) {
    const r = await put(bad);
    assert.equal(r.status, 400, String(bad));
    assert.equal(r.json.code, 'LOG_RETENTION_DAYS_INVALID');
  }
  assert.ok(!agentCalls.includes('POST /maintenance/logs'), 'nothing is deleted without a limit');
  assert.equal((await put(30)).status, 200);
  assert.equal(await days(), 30);
  await waitFor(() => logCleanups.length === 1);
  assert.deepEqual(logCleanups, [{ days: 30 }]);
  await waitFor(async () => (await call('/api/system', { cookie: admin })).json.logs?.lines === 7);
  // Changed while a clean-up is running: it is done once more with the new number.
  let go = () => {};
  fake.agentHold = { call: 'POST /maintenance/logs', until: new Promise<void>((r) => (go = r)) };
  await put(60);
  await waitFor(() => agentCalls.filter((c) => c === 'POST /maintenance/logs').length === 2);
  await put(7);
  fake.agentHold = null;
  go();
  await waitFor(() => logCleanups.length === 3);
  assert.deepEqual(logCleanups, [{ days: 30 }, { days: 60 }, { days: 7 }]);
  // Keeping everything again deletes nothing.
  assert.equal((await put(0)).status, 200);
  assert.equal(await days(), 0);
  assert.equal(logCleanups.length, 3);
});

test('Auth e-mail templates: read, change, refuse a mistake, MCP, not for others', async () => {
  const path = '/api/projects/demo/mail-templates';
  const put = (templates: unknown) => call(path, { method: 'PUT', cookie: member, body: { templates } });
  const first = (await call(path, { cookie: member })).json.templates;
  assert.equal(first.length, 13);
  assert.ok(first.every((t: { customized: boolean }) => !t.customized));

  const ok = await put({ confirmation: { subject: 'Welcome', body: '<p>{{ .Token }}</p>' } });
  assert.equal(ok.status, 200, ok.text);
  const conf = ok.json.templates.find((t: { type: string }) => t.type === 'confirmation');
  assert.equal(conf.customized, true);
  assert.equal(conf.subject, 'Welcome');

  const bad = await put({ confirmation: { body: '<a href="{{ .ConfirmationUrl }}">' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'MAIL_TEMPLATE_UNKNOWN_VARIABLE', bad.text);
  assert.match(bad.json.message, /\{\{ \.ConfirmationUrl \}\}.*\{\{ \.ConfirmationURL \}\}/);
  assert.equal((await put({})).json.code, 'MAIL_TEMPLATES_REQUIRED');

  assert.notEqual((await call('/api/projects/adminproj/mail-templates', { cookie: member })).status, 200);

  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'mails' } })).json.token;
  const tool = async (name: string, args: object) => {
    const r = (await mcp(tok, 'tools/call', { name, arguments: { project: 'demo', ...args } })).json.result;
    return { error: r.isError === true, text: r.content[0].text as string };
  };
  const one = await tool('supabase_get_email_templates', { type: 'confirmation' });
  assert.equal(JSON.parse(one.text).templates[0].subject, 'Welcome');
  assert.doesNotMatch(one.text, /default_body/);
  const set = await tool('supabase_update_email_templates', {
    templates: { confirmation: { subject: '', body: '' }, identity_linked: { enabled: true } },
  });
  assert.ok(!set.error, set.text);
  assert.deepEqual(
    JSON.parse(set.text).templates.map((t: { type: string; customized: boolean; enabled?: boolean }) => [
      t.type,
      t.customized,
      t.enabled,
    ]),
    [
      ['confirmation', false, undefined],
      ['identity_linked', false, true],
    ],
  );
  assert.ok((await tool('supabase_update_email_templates', { templates: { confirmation: { body: '{{' } } })).error);
});

test('studio gate', async () => {
  // No cookie: nginx's auth_request gets 401.
  assert.equal((await call('/__hangar/studio-auth', { host: 'demo.example.com' })).status, 401);
  const open = await call('/api/projects/demo/studio', { method: 'POST', cookie: member });
  assert.equal(open.status, 200);
  const url = new URL(open.json.url);
  assert.equal(url.host, 'demo.example.com');
  // A ticket for demo does not work on another project's domain.
  const wrongHost = await call(`${url.pathname}${url.search}`, { host: 'adm.example.com' });
  assert.equal(wrongHost.status, 302);
  assert.equal(wrongHost.setCookie, '');
  // ...and it was single-use, so get a new one.
  const open2 = await call('/api/projects/demo/studio', { method: 'POST', cookie: member });
  const u2 = new URL(open2.json.url);
  const login = await call(`${u2.pathname}${u2.search}`, { host: 'demo.example.com' });
  assert.equal(login.status, 302);
  assert.equal(login.location, '/project/default');
  assert.match(login.setCookie, /^__Host-hangar_studio=/);
  assert.match(login.setCookie, /; Secure/);
  assert.match(login.setCookie, /; HttpOnly/);
  const studioCookie = cookieOf(login.setCookie);
  const auth = await fetch(`http://127.0.0.1:${CORE_PORT}/__hangar/studio-auth`, {
    headers: { 'x-forwarded-host': 'demo.example.com', cookie: studioCookie },
  });
  assert.equal(auth.status, 204);
  assert.match(auth.headers.get('x-hangar-studio-auth') ?? '', /^Basic /);
  // Same cookie on another project's domain: refused.
  const other = await fetch(`http://127.0.0.1:${CORE_PORT}/__hangar/studio-auth`, {
    headers: { 'x-forwarded-host': 'adm.example.com', cookie: studioCookie },
  });
  assert.equal(other.status, 401);
  // The member cannot open Studio for the admin's project.
  assert.equal((await call('/api/projects/adminproj/studio', { method: 'POST', cookie: member })).status, 404);
});

test('mcp: tokens, scope and tools', async () => {
  assert.equal((await mcp('nope', 'tools/list')).status, 401);
  const all = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'claude' } })).json.token;
  assert.match(all, /^hgr_/);
  const init = await mcp(all, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.status, 200, init.text);
  assert.equal(init.json.result.protocolVersion, '2025-06-18', init.text);
  const tools = await mcp(all, 'tools/list');
  const names = tools.json.result.tools.map((t: { name: string }) => t.name);
  for (const n of [
    'hangar_status',
    'supabase_list_projects',
    'supabase_execute_sql',
    'supabase_apply_migration',
    'supabase_list_tables',
    'supabase_list_migrations',
    'supabase_generate_types',
    'supabase_get_project',
    'supabase_get_advisors',
    'supabase_get_logs',
    'supabase_update_auth_config',
    'supabase_create_project',
    'app_create',
    'service_create',
  ])
    assert.ok(names.includes(n), `missing tool ${n}: ${names.join(',')}`);

  const lp = await mcp(all, 'tools/call', { name: 'supabase_list_projects', arguments: {} });
  const text = lp.json.result.content[0].text;
  assert.match(text, /demo/);
  assert.doesNotMatch(text, /adminproj/, 'member token must not see admin projects');
  const gp = JSON.parse(
    (await mcp(all, 'tools/call', { name: 'supabase_get_project', arguments: { project: 'demo' } })).json.result
      .content[0].text,
  );
  assert.equal(gp.local_address, (await call('/api/projects/demo', { cookie: member })).json.project.localAddress);

  const sqlRes = await mcp(all, 'tools/call', {
    name: 'supabase_execute_sql',
    arguments: { project: 'demo', query: 'select 42 as answer' },
  });
  assert.match(JSON.stringify(sqlRes.json), /42/);
  assert.equal(sqlCalls.at(-1)?.readOnly, false);
  const denied = await mcp(all, 'tools/call', {
    name: 'supabase_execute_sql',
    arguments: { project: 'adminproj', query: 'select 1' },
  });
  assert.match(JSON.stringify(denied.json), /not found/i);

  // read_only=true on the URL: SQL goes to the read-only role.
  await mcp(
    all,
    'tools/call',
    { name: 'supabase_execute_sql', arguments: { project: 'demo', query: 'select 1' } },
    '?read_only=true',
  );
  assert.equal(sqlCalls.at(-1)?.readOnly, true);

  // A token limited to one project and read-only.
  const ro = (
    await call('/api/mcp/tokens', {
      method: 'POST',
      cookie: member,
      body: { name: 'ro', projectSlug: 'demo', readOnly: true },
    })
  ).json.token;
  assert.equal((await mcp(ro, 'tools/list', {}, '?project_ref=adminproj')).status, 403);
  const roTools = (await mcp(ro, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(
    !roTools.includes('app_list') &&
      !roTools.includes('supabase_create_project') &&
      roTools.includes('supabase_get_project'),
    'scoped token: only project tools',
  );
  await mcp(ro, 'tools/call', { name: 'supabase_execute_sql', arguments: { query: 'select 1' } });
  assert.equal(sqlCalls.at(-1)?.readOnly, true);
  const adv = await mcp(ro, 'tools/call', { name: 'supabase_get_advisors', arguments: { type: 'security' } });
  assert.match(JSON.stringify(adv.json), /rls_disabled/);
  assert.doesNotMatch(JSON.stringify(adv.json), /unindexed_fk/);

  // Revoke.
  const list = (await call('/api/mcp/tokens', { cookie: member })).json.tokens;
  for (const t of list) await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  assert.equal((await mcp(all, 'tools/list')).status, 401);
});

test('domains: add, Studio on the extra domain, change primary, remove', async () => {
  assert.equal(
    (await call('/api/projects/demo/domains', { method: 'POST', cookie: member, body: { domain: 'adm.example.com' } }))
      .status,
    409,
  );
  assert.equal(
    (await call('/api/projects/demo/domains', { method: 'POST', cookie: member, body: { domain: 'www.example.com' } }))
      .status,
    400,
  );
  assert.equal(
    (
      await call('/api/projects/demo/domains', {
        method: 'POST',
        cookie: member,
        body: { domain: 'extra.example.com' },
      })
    ).status,
    201,
  );
  assert.deepEqual(domainCalls.at(-1), { publicUrl: 'https://demo.example.com', extraHosts: ['extra.example.com'] });
  assert.equal(
    (await call('/__hangar/studio-login', { host: 'extra.example.com' })).location,
    'https://panel.example.com/projects/demo',
  );

  assert.equal(
    (
      await call('/api/projects/demo/domains/primary', {
        method: 'PUT',
        cookie: member,
        body: { domain: 'new.example.com' },
      })
    ).status,
    200,
  );
  assert.deepEqual(domainCalls.at(-1), {
    publicUrl: 'https://new.example.com',
    extraHosts: ['demo.example.com', 'extra.example.com'],
  });
  const d = (await call('/api/projects/demo/domains', { cookie: member })).json;
  assert.equal(d.primary, 'new.example.com');
  assert.equal(d.domains.length, 3);
  assert.equal((await call('/api/projects/demo/keys', { cookie: member })).json.url, 'https://new.example.com');

  // Promote an extra domain back, dropping the old primary.
  assert.equal(
    (
      await call('/api/projects/demo/domains/primary', {
        method: 'PUT',
        cookie: member,
        body: { domain: 'demo.example.com', keepOld: false },
      })
    ).status,
    200,
  );
  assert.deepEqual(domainCalls.at(-1), { publicUrl: 'https://demo.example.com', extraHosts: ['extra.example.com'] });
  assert.equal(
    (await call('/api/projects/demo/domains/extra.example.com', { method: 'DELETE', cookie: member })).status,
    200,
  );
  assert.deepEqual(domainCalls.at(-1)?.extraHosts, []);
  // Another user's project cannot be touched.
  assert.equal(
    (
      await call('/api/projects/adminproj/domains', {
        method: 'POST',
        cookie: member,
        body: { domain: 'x.example.com' },
      })
    ).status,
    404,
  );
});
