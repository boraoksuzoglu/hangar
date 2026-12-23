// MCP tools for projects, and apps from uploaded files.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, mcp, waitApp } from './harness.ts';
import { member } from './sign-in.ts';
import { settingsCalls, CORE_PORT, sourceWrites, appDeploys } from './state.ts';

test('mcp: new tools - create project, auth config, permissions, URL check guard', async () => {
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'new' } })).json.token;
  const tool = async (name: string, args: Record<string, unknown>, t = tok) => {
    const r = await mcp(t, 'tools/call', { name, arguments: args });
    const res = r.json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };
  const names = (await mcp(tok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(
    !names.some((n: string) => n.startsWith('supabase_cloud_')) && !names.includes('hangar_uptime'),
    'admin-only tools hidden from members',
  );
  assert.ok(
    names.every((n: string) => /^(supabase|app|service|hangar)_/.test(n)),
    names.join(','),
  );

  // Members get no prompts (the move prompts are for admins).
  const prompts = (await mcp(tok, 'prompts/list')).json.result.prompts.map((p: { name: string }) => p.name);
  assert.deepEqual(prompts, []);
  const st = await tool('hangar_status', {});
  assert.ok(st.json.supabase_projects.some((p: { slug: string }) => p.slug === 'demo'));

  const created = await tool('supabase_create_project', {
    name: 'MCP proj',
    slug: 'mcpproj',
    domain: 'mcpproj.example.com',
  });
  assert.ok(!created.error, created.text);
  assert.equal(created.json.status, 'running');
  assert.equal(created.json.url, 'https://mcpproj.example.com');

  const before = settingsCalls.length;
  const auth = await tool('supabase_update_auth_config', {
    project: 'mcpproj',
    site_url: 'https://app.example.com',
    redirect_urls: ['https://app.example.com/**'],
    email_confirmation_required: false,
    rate_limits: { emails_per_hour: 500 },
    providers: { google: { enabled: true, client_id: 'gid', secret: 'gsecret' } },
  });
  assert.ok(!auth.error, auth.text);
  const sent = settingsCalls.slice(before).at(-1)!.values;
  assert.equal(sent.SITE_URL, 'https://app.example.com');
  assert.equal(sent.ADDITIONAL_REDIRECT_URLS, 'https://app.example.com/**');
  assert.equal(sent.ENABLE_EMAIL_AUTOCONFIRM, 'true');
  assert.equal(sent.GOOGLE_SECRET, 'gsecret');
  assert.equal(sent.RATE_LIMIT_EMAIL_SENT, '500');
  assert.equal('RATE_LIMIT_VERIFY' in sent, false);
  assert.doesNotMatch(auth.text, /gsecret/, 'secrets are not returned');

  // The URL check never reaches the server's own ports or private networks.
  for (const url of [
    'http://127.0.0.1:54000/api/state',
    'http://localhost/',
    'http://10.0.0.5/',
    'http://[::1]/',
    // IPv4-mapped IPv6 in both spellings, hex/decimal/short IPv4, metadata, ULA, NAT64.
    `http://[::ffff:127.0.0.1]:${CORE_PORT}/api/state`,
    `http://[::ffff:7f00:1]:${CORE_PORT}/api/state`,
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    `http://0x7f.1:${CORE_PORT}/api/state`,
    `http://2130706433:${CORE_PORT}/api/state`,
    `http://127.1:${CORE_PORT}/api/state`,
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/',
    'http://[fd00::1]/',
    'http://[64:ff9b::7f00:1]/',
    'ftp://example.com/',
    'https://example.com:22/',
  ]) {
    const r = await tool('hangar_check_url', { url });
    assert.ok(r.error, url);
    assert.match(r.text, /only public|does not resolve|invalid|http\(s\)|port/, url);
  }
  // A read-only token may GET and HEAD, never POST.
  const roTok = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'ro-check', readOnly: true } })
  ).json.token;
  const roPost = await tool('hangar_check_url', { url: 'https://example.com/', method: 'POST', body: 'x' }, roTok);
  assert.ok(roPost.error && /read-only/.test(roPost.text), roPost.text);
  assert.ok(
    /body is only sent with POST/.test(
      (await tool('hangar_check_url', { url: 'https://example.com/', method: 'GET', body: 'x' })).text,
    ),
  );

  assert.ok((await tool('supabase_delete_project', { project: 'mcpproj', confirm: 'nope' })).error);
  const del = await tool('supabase_delete_project', { project: 'mcpproj', confirm: 'mcpproj', skip_backup: true });
  assert.equal(del.json.deleted, true, del.text);
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});

test('upload apps: no repo, files over MCP, archive with a token, deploy from the uploaded source', async () => {
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'up' } })).json.token;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await mcp(tok, 'tools/call', { name, arguments: args });
    const res = r.json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };
  const c = await tool('app_create', { slug: 'upapp', domain: 'upapp.example.com', supabase_project: 'demo' });
  assert.ok(!c.error, c.text);
  assert.equal(c.json.deployment_id, null, 'nothing to build yet');
  assert.equal(c.json.app.source.type, 'upload');

  const w = await tool('app_write_files', {
    app: 'upapp',
    files: [
      { path: 'package.json', content: '{}' },
      { path: 'node_modules/x/index.js', content: 'x' },
    ],
    deploy: true,
  });
  assert.ok(!w.error, w.text);
  assert.deepEqual(w.json.skipped, ['node_modules/x/index.js']);
  assert.equal(sourceWrites.at(-1)!.slug, 'upapp');
  assert.ok(w.json.deployment_id > 0);
  await waitApp('upapp', member, (j) => j.app.status === 'live');
  const dep = appDeploys.filter((d: any) => d.source === 'upload').at(-1) as any;
  assert.equal(dep.source, 'upload');
  assert.equal(dep.extraEnv.NEXT_PUBLIC_SUPABASE_URL, 'https://demo.example.com');

  // A laptop: tar | curl with the token, no session, no X-Hangar header.
  const res = await fetch(`http://127.0.0.1:${CORE_PORT}/api/apps/upapp/source/archive?deploy=1`, {
    method: 'PUT',
    headers: {
      'x-forwarded-host': 'panel.example.com',
      authorization: `Bearer ${tok}`,
      'content-type': 'application/gzip',
    },
    body: Buffer.from('fake-tgz'),
  });
  const j = await res.json();
  assert.equal(res.status, 200, JSON.stringify(j));
  assert.equal(j.count, 3);
  assert.ok(j.deployment_id > 0);
  assert.match(sourceWrites.at(-1)!.body.file, /^uploads\/[a-f0-9]+\.tgz$/);
  // Read-only tokens cannot upload.
  const ro = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'ro', readOnly: true } }))
    .json.token;
  const denied = await fetch(`http://127.0.0.1:${CORE_PORT}/api/apps/upapp/source/archive`, {
    method: 'PUT',
    headers: { 'x-forwarded-host': 'panel.example.com', authorization: `Bearer ${ro}` },
    body: 'x',
  });
  assert.equal(denied.status, 403);
  // Git apps refuse file writes.
  await tool('app_create', { slug: 'gitapp', repo_url: 'acme/web', domain: 'gitapp.example.com' });
  assert.match(
    (await tool('app_write_files', { app: 'gitapp', files: [{ path: 'a', content: 'b' }] })).text,
    /built from Git/,
  );
  await waitApp(
    'gitapp',
    member,
    (j) => j.app.status !== 'building' && !['queued', 'building'].includes(j.deployments[0]?.status),
  );
  await waitApp('upapp', member, (j) => !['queued', 'building'].includes(j.deployments[0]?.status));
  for (const s of ['upapp', 'gitapp'])
    await call(`/api/apps/${s}`, { method: 'DELETE', cookie: member, body: { confirm: s } });
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});
