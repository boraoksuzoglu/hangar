// Apps: deployments, static sites, secret files, path routes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { call, waitApp, waitFor, mcp, cli } from './harness.ts';
import { member, admin } from './sign-in.ts';
import {
  appDeploys,
  proxyRefuses,
  activateCalls,
  containerActions,
  proxySyncs,
  proxyStaleReads,
  fake,
  staticPrepares,
  dir,
  secretFileWrites,
} from './state.ts';

test('apps: create -> deployed, env, Supabase link, rollback, delete', async () => {
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Web', slug: 'web', repoUrl: 'ftp://x' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Web', slug: 'demo', repoUrl: 'acme/web' },
      })
    ).status,
    409,
    'slug of a project',
  );
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'Web', slug: 'web', repoUrl: 'acme/web', domain: 'web.example.com', supabaseProject: 'demo' },
  });
  assert.equal(c.status, 201, c.text);
  const live = await waitApp('web', member, (j) => j.app.status === 'live' && j.deployments[0].status === 'live');
  assert.equal(live.app.url, 'https://web.example.com');
  assert.equal(appDeploys[0].repoUrl, 'https://github.com/acme/web');
  assert.equal(appDeploys[0].extraEnv.NEXT_PUBLIC_SUPABASE_URL, 'https://demo.example.com');
  assert.equal(appDeploys[0].extraEnv.SUPABASE_SECRET_KEY, undefined, 'secret key only when asked');
  assert.equal(live.deployments[0].status, 'live');
  const firstPort = appDeploys[0].hostPort;

  // Linking someone else's project is refused.
  assert.equal(
    (await call('/api/apps/web', { method: 'PATCH', cookie: member, body: { supabaseProject: 'adminproj' } })).status,
    400,
  );
  // Domain conflicts with a project.
  assert.equal(
    (await call('/api/apps/web', { method: 'PATCH', cookie: member, body: { domain: 'adm.example.com' } })).status,
    409,
  );

  assert.equal(
    (await call('/api/apps/web/env', { method: 'PUT', cookie: member, body: { values: { 'BAD-NAME': 'x' } } })).status,
    400,
  );
  assert.equal(
    (
      await call('/api/apps/web/env', {
        method: 'PUT',
        cookie: member,
        body: { values: { GREETING: 'hi' }, redeploy: true },
      })
    ).status,
    200,
  );
  assert.deepEqual((await call('/api/apps/web/env', { cookie: member })).json.values, { GREETING: 'hi' });
  const second = await waitApp('web', member, (j) => j.deployments.length === 2 && j.deployments[0].status === 'live');
  assert.notEqual(appDeploys[1].hostPort, firstPort, 'new version on the other port');
  assert.equal(second.deployments[1].status, 'superseded');

  // A failing build keeps the live version.
  await call('/api/apps/web', { method: 'PATCH', cookie: member, body: { repoUrl: 'https://github.com/acme/broken' } });
  await call('/api/apps/web/deploy', { method: 'POST', cookie: member });
  const failed = await waitApp(
    'web',
    member,
    (j) => j.deployments[0].status === 'failed' && j.app.status !== 'building',
  );
  assert.equal(failed.app.status, 'live');
  assert.equal(failed.app.liveDeploymentId, second.deployments[0].id);

  // A healthy new version the proxy refuses (nginx kept the old vhost): the
  // old version stays live and running, the new one is stopped, not committed.
  await call('/api/apps/web', { method: 'PATCH', cookie: member, body: { repoUrl: 'https://github.com/acme/web' } });
  proxyRefuses.add('web.example.com');
  const activatedBefore = activateCalls.length;
  containerActions.length = 0;
  await call('/api/apps/web/deploy', { method: 'POST', cookie: member });
  const refused = await waitApp(
    'web',
    member,
    (j) => j.deployments[0].status === 'failed' && j.app.status !== 'building',
  );
  proxyRefuses.delete('web.example.com');
  assert.match(refused.deployments[0].error, /proxy did not take the new version: nginx -t failed/);
  assert.equal(refused.app.status, 'live');
  assert.equal(refused.app.liveDeploymentId, second.deployments[0].id, 'the old version is still the live one');
  assert.equal(refused.deployments.find((x: { id: number }) => x.id === second.deployments[0].id).status, 'live');
  assert.equal(activateCalls.length, activatedBefore, 'the old container was not removed');
  assert.deepEqual(containerActions, ['web start', 'web stop'], 'old one (re)started, new one stopped');
  const site = proxySyncs.at(-1)!.find((x: { domain: string }) => x.domain === 'web.example.com');
  assert.equal(site.port, appDeploys[1].hostPort, 'the proxy points at the old version again');

  // A fresh "ok" for another revision of the site (someone else's change)
  // does not confirm this cutover: it waits for its own revision.
  proxyStaleReads.set('web.example.com', 2);
  const readsBefore = fake.proxyStatusReads;
  await call('/api/apps/web/deploy', { method: 'POST', cookie: member });
  let own: any;
  for (let i = 0; i < 200; i++) {
    own = (await call('/api/apps/web', { cookie: member })).json;
    if (!['queued', 'building'].includes(own.deployments[0].status)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(own.deployments[0].status, 'live', own.deployments[0].error);
  assert.equal(proxyStaleReads.get('web.example.com'), 0);
  assert.ok(fake.proxyStatusReads - readsBefore >= 3, 'two stale reports were waited past');
  proxyStaleReads.delete('web.example.com');

  // Roll back to the first version.
  const firstId = second.deployments[1].id;
  assert.equal((await call(`/api/apps/web/rollback/${firstId}`, { method: 'POST', cookie: member })).status, 202);
  const rolled = await waitApp(
    'web',
    member,
    (j) => j.deployments[0].trigger === 'rollback' && j.deployments[0].status === 'live',
  );
  assert.equal(rolled.deployments[0].image, `hangar-app/web:${firstId}`);

  // Single instance: only then does the agent get `single` (it stops the old version first).
  assert.equal((appDeploys[0] as any).single, undefined);
  // Likewise the command before going live; the app's address goes along for frameworks that need it.
  assert.equal((appDeploys[0] as any).releaseCommand, undefined);
  assert.equal((appDeploys[0] as any).url, 'https://web.example.com');
  assert.equal(
    (await call('/api/apps/web', { method: 'PATCH', cookie: member, body: { deployStrategy: 'both' } })).status,
    400,
  );
  const single = await call('/api/apps/web', {
    method: 'PATCH',
    cookie: member,
    body: {
      deployStrategy: 'single',
      repoUrl: 'https://github.com/acme/web',
      buildType: 'php',
      releaseCommand: ' php artisan migrate --force ',
    },
  });
  assert.equal(single.json.app.deployStrategy, 'single', single.text);
  assert.deepEqual([single.json.app.buildType, single.json.app.releaseCommand], ['php', 'php artisan migrate --force']);
  const twoLines = await call('/api/apps/web', {
    method: 'PATCH',
    cookie: member,
    body: { releaseCommand: 'a\nb' },
  });
  assert.deepEqual([twoLines.status, twoLines.json.code], [400, 'APP_RELEASE_COMMAND_INVALID'], twoLines.text);
  await call('/api/apps/web/deploy', { method: 'POST', cookie: member });
  await waitApp('web', member, (j) => j.deployments[0].trigger !== 'rollback' && j.deployments[0].status === 'live');
  assert.equal((appDeploys.at(-1) as any).single, true);
  assert.equal((appDeploys.at(-1) as any).releaseCommand, 'php artisan migrate --force');
  assert.equal((appDeploys.at(-1) as any).buildType, 'php');

  assert.equal((await call('/api/apps/web/deployments/1/log', { cookie: member })).status, 200);
  assert.equal((await call('/api/apps/web', { cookie: admin })).status, 200, 'admin sees all apps');
  assert.equal(
    (await call('/api/apps/web', { method: 'DELETE', cookie: member, body: { confirm: 'nope' } })).status,
    400,
  );
  assert.equal(
    (await call('/api/apps/web', { method: 'DELETE', cookie: member, body: { confirm: 'web' } })).status,
    200,
  );
  assert.equal((await call('/api/apps/web', { cookie: member })).status, 404);
});

test('static sites: no container, proxy rules, settings, redirect domains, stop, rollback', async () => {
  const sitesOf = (domain: string) => proxySyncs.at(-1)!.filter((x: any) => x.domain === domain);
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: {
      name: 'Site',
      slug: 'site',
      repoUrl: 'acme/static-site',
      domain: 'site.example.com',
      redirectDomains: ['www.site.example.com'],
    },
  });
  assert.equal(c.status, 201, c.text);
  const live = await waitApp('site', member, (j) => j.app.status === 'live' && j.deployments[0].status === 'live');
  const first = live.deployments[0];
  assert.equal(appDeploys.at(-1)!.repoUrl, 'https://github.com/acme/static-site');
  assert.equal((appDeploys.at(-1) as any).staticFiles, true, 'a static build with a domain is served from files');
  assert.equal(live.app.static, true);
  assert.equal(live.app.memBytes, 0);
  assert.deepEqual(live.app.site, { spa: true, has404: false, redirects: 2, headers: 1, warnings: 0 });
  assert.deepEqual(live.app.redirectDomains, ['www.site.example.com']);
  assert.equal(live.app.cleanUrls, true);
  assert.equal(live.app.spa, 'auto');
  assert.equal(first.static, 1);
  assert.equal(first.container, null);
  assert.equal(first.host_port, null);
  assert.ok(live.redirectStatus['www.site.example.com'], 'redirect domain status is shown');
  // The proxy serves the files of this deploy; the redirect domain points at the main one.
  assert.deepEqual(sitesOf('site.example.com'), [
    {
      domain: 'site.example.com',
      kind: 'static',
      slug: 'site',
      deploy: first.id,
      cleanUrls: true,
      spa: 'auto',
      stopped: false,
    },
  ]);
  assert.deepEqual(sitesOf('www.site.example.com'), [
    { domain: 'www.site.example.com', kind: 'redirect', target: 'site.example.com' },
  ]);
  // No container to keep: any older container version goes; the files of kept images stay.
  const act = activateCalls.filter((x) => x.slug === 'site').at(-1)!;
  assert.equal(act.body.container, '');
  assert.deepEqual(act.body.keepSites, [first.id]);

  // Settings: clean URLs, SPA; they reach the proxy at once.
  assert.equal(
    (await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { spa: 'sometimes' } })).status,
    400,
  );
  const upd = await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { cleanUrls: false, spa: 'on' } });
  assert.equal(upd.status, 200, upd.text);
  assert.equal(upd.json.app.cleanUrls, false);
  assert.deepEqual(sitesOf('site.example.com')[0], {
    domain: 'site.example.com',
    kind: 'static',
    slug: 'site',
    deploy: first.id,
    cleanUrls: false,
    spa: 'on',
    stopped: false,
  });

  // Redirect domains: validated, unique across Hangar, at most 10.
  assert.equal(
    (await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { redirectDomains: ['site.example.com'] } }))
      .status,
    400,
    'main domain',
  );
  assert.equal(
    (await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { redirectDomains: ['demo.example.com'] } }))
      .status,
    409,
    'a project uses it',
  );
  assert.equal(
    (await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { redirectDomains: ['bad domain'] } }))
      .status,
    400,
  );
  assert.equal(
    (
      await call('/api/apps/site', {
        method: 'PATCH',
        cookie: member,
        body: { redirectDomains: Array.from({ length: 11 }, (_, i) => `r${i}.example.com`) },
      })
    ).status,
    400,
  );
  // JSON text works too (some MCP clients send arrays that way).
  const json = await call('/api/apps/site', {
    method: 'PATCH',
    cookie: member,
    body: { redirectDomains: '["www.site.example.com"]' },
  });
  assert.deepEqual(json.json.app.redirectDomains, ['www.site.example.com']);
  const two = await call('/api/apps/site', {
    method: 'PATCH',
    cookie: member,
    body: { redirectDomains: 'www.site.example.com, old-site.example.com' },
  });
  assert.deepEqual(two.json.app.redirectDomains, ['old-site.example.com', 'www.site.example.com']);
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'X', slug: 'xsite', repoUrl: 'acme/web', domain: 'old-site.example.com' },
      })
    ).status,
    409,
    'taken by a redirect',
  );
  assert.equal(sitesOf('old-site.example.com')[0].kind, 'redirect');

  // Jobs and workers make no sense without a runtime.
  assert.equal(
    (
      await call('/api/apps/site/jobs', {
        method: 'POST',
        cookie: member,
        body: { kind: 'cron', name: 'gece', command: 'x', schedule: '0 3 * * *' },
      })
    ).status,
    400,
  );
  assert.equal((await call('/api/apps/site/logs', { cookie: member })).json.text, '');

  // Stop: the proxy answers 503; start: served again. Nothing to restart.
  assert.equal((await call('/api/apps/site/actions/stop', { method: 'POST', cookie: member })).status, 200);
  assert.equal(sitesOf('site.example.com')[0].stopped, true);
  assert.equal((await call('/api/apps/site', { cookie: member })).json.app.status, 'stopped');
  assert.equal((await call('/api/apps/site/actions/start', { method: 'POST', cookie: member })).status, 200);
  assert.equal(sitesOf('site.example.com')[0].stopped, false);
  assert.equal((await call('/api/apps/site/actions/restart', { method: 'POST', cookie: member })).status, 200);

  // A new deploy, then back to the first: its files are prepared again (from the kept image if pruned).
  await call('/api/apps/site/deploy', { method: 'POST', cookie: member });
  const second = await waitApp('site', member, (j) => j.deployments.length === 2 && j.deployments[0].status === 'live');
  assert.equal(sitesOf('site.example.com')[0].deploy, second.deployments[0].id);
  assert.equal((await call(`/api/apps/site/rollback/${first.id}`, { method: 'POST', cookie: member })).status, 202);
  const rolled = await waitApp(
    'site',
    member,
    (j) => j.deployments[0].trigger === 'rollback' && j.deployments[0].status === 'live',
  );
  assert.deepEqual(staticPrepares.at(-1), { slug: 'site', image: `hangar-app/site:${first.id}` });
  assert.equal(rolled.deployments[0].static, 1);
  assert.equal(rolled.deployments[0].image, `hangar-app/site:${first.id}`);
  assert.equal(sitesOf('site.example.com')[0].deploy, first.id, 'the files of the first deploy are served again');

  // A monitor tied to the app follows its address (the chosen path is kept).
  const mon = await call('/api/uptime', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Site', url: 'https://site.example.com/health?x=1', target: 'app:site' },
  });
  assert.equal(mon.status, 201, mon.text);

  // Swap: a redirect domain becomes the main one; the old main one redirects.
  const swap = await call('/api/apps/site', {
    method: 'PATCH',
    cookie: member,
    body: { domain: 'www.site.example.com', redirectDomains: ['site.example.com'] },
  });
  assert.equal(swap.status, 200, swap.text);
  await waitFor(async () =>
    (await call('/api/uptime', { cookie: admin })).json.monitors.some(
      (m: { url: string }) => m.url === 'https://www.site.example.com/health?x=1',
    ),
  );
  await call(`/api/uptime/${mon.json.monitor.id}`, { method: 'DELETE', cookie: admin });
  assert.deepEqual(swap.json.app.redirectDomains, ['site.example.com']);
  assert.equal(sitesOf('www.site.example.com')[0].kind, 'static');
  assert.deepEqual(sitesOf('site.example.com'), [
    { domain: 'site.example.com', kind: 'redirect', target: 'www.site.example.com' },
  ]);
  // Making a redirect domain the main one without a list drops it from the list.
  const back = await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { domain: 'site.example.com' } });
  assert.equal(back.status, 200, back.text);
  assert.deepEqual(back.json.app.redirectDomains, []);

  // Redirect domains work for container apps too (via MCP).
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'static' } })).json.token;
  await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'Box', slug: 'boxapp', repoUrl: 'acme/web', domain: 'box.example.com' },
  });
  await waitApp('boxapp', member, (j) => j.app.status === 'live');
  const r = await mcp(tok, 'tools/call', {
    name: 'app_update',
    arguments: { app: 'boxapp', redirect_domains: ['www.box.example.com'], clean_urls: true },
  });
  const info = JSON.parse(r.json.result.content[0].text);
  assert.deepEqual(info.redirect_domains, ['www.box.example.com']);
  assert.equal(info.served_as, 'container');
  // Where the live container listens, in MCP and the API alike.
  assert.match(info.local_address, /^127\.0\.0\.1:\d+$/);
  // Deploys alternate between two ports: the live one is one of them.
  assert.equal(info.local_addresses.length, 2);
  assert.ok(info.local_addresses.includes(info.local_address));
  const boxView = (await call('/api/apps/boxapp', { cookie: admin })).json.app;
  assert.equal(boxView.localAddress, info.local_address);
  assert.deepEqual(boxView.localAddresses, info.local_addresses);
  // ./hangar status: projects, apps and services from the registry, with their server.
  const st = await cli(['status']);
  assert.equal(st.code, 0, st.out);
  assert.match(st.out, /^KIND +NAME +SERVER +STATUS$/m);
  assert.match(st.out, /^supabase +demo +main +running$/m);
  assert.match(st.out, /^app +boxapp +main +\S+$/m);
  assert.equal(sitesOf('box.example.com')[0].kind, 'app');
  assert.deepEqual(sitesOf('www.box.example.com'), [
    { domain: 'www.box.example.com', kind: 'redirect', target: 'box.example.com' },
  ]);
  const siteInfo = JSON.parse(
    (await mcp(tok, 'tools/call', { name: 'app_get', arguments: { app: 'site' } })).json.result.content[0].text,
  );
  assert.equal(siteInfo.served_as, 'static files (no container)');
  assert.equal(siteInfo.local_address, null, 'the proxy serves its files: nothing listens');
  assert.equal(siteInfo.local_addresses, null);
  assert.deepEqual(siteInfo.static_site, {
    clean_urls: false,
    spa: 'on',
    spa_detected: true,
    has_404_page: false,
    redirect_rules: 2,
    header_rules: 1,
  });

  // Delete: the redirect domains go with the app.
  for (const s of ['site', 'boxapp'])
    assert.equal(
      (await call(`/api/apps/${s}`, { method: 'DELETE', cookie: member, body: { confirm: s } })).status,
      200,
    );
  assert.equal(sitesOf('www.box.example.com').length, 0);
  assert.equal(sitesOf('site.example.com').length, 0);
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});

test('apps: secret files, path routes, proxy timeout', async () => {
  const sitesOf = (domain: string) => proxySyncs.at(-1)!.filter((x: any) => x.domain === domain);
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'extras' } })).json.token;
  const ro = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'extras-ro', readOnly: true } })
  ).json.token;
  const tool = async (t: string, name: string, args: Record<string, unknown>) => {
    const r = await mcp(t, 'tools/call', { name, arguments: args });
    const res = r.json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };

  // ---- secret files ----
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Push', slug: 'pushsvc', repoUrl: 'acme/web', domain: 'pushsvc.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('pushsvc', member, (j) => j.app.status === 'live');
  assert.deepEqual((await call('/api/apps/pushsvc/files', { cookie: member })).json.files, []);
  const put = (body: unknown) => call('/api/apps/pushsvc/files', { method: 'PUT', cookie: member, body });
  for (const p of [
    '/etc/hosts',
    '/etc/resolv.conf',
    'relative/key.p8',
    '/a/../b',
    '/proc/self/x',
    '/sys/x',
    '/dev/x',
    '/',
    '/a b',
    '/a,b',
    '/a:b',
    '/etc',
    '/x\ny',
    `/${'k'.repeat(260)}`,
  ])
    assert.equal((await put({ path: p, content: 'x' })).status, 400, p);
  assert.equal((await put({ path: '/k', content: 'x'.repeat(256 * 1024 + 1) })).status, 400, 'over 256 KB');
  assert.equal((await put({ path: '/k', content: '' })).status, 400, 'empty');
  assert.equal((await put({ path: '/k', content: 'not base64!', encoding: 'base64' })).status, 400);
  const P8 =
    '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg-secret-p8\n-----END PRIVATE KEY-----\n';
  const set1 = await put({ path: '/run/secrets/apple.p8', content: P8 });
  assert.equal(set1.status, 200, set1.text);
  assert.match(set1.json.message, /next deploy/);
  assert.doesNotMatch(set1.text, /secret-p8/, 'content is never returned');
  const sa = Buffer.from('{"type":"service_account","private_key":"sa-secret"}').toString('base64');
  assert.equal((await put({ path: '/app/keys/sa.json', content: sa, encoding: 'base64' })).status, 200);
  assert.equal((await put({ path: '/app/keys/sa.json/inner', content: 'x' })).status, 400, 'nested in another file');
  const listed = (await call('/api/apps/pushsvc/files', { cookie: member })).json;
  assert.deepEqual(
    listed.files.map((f: any) => [f.path, f.size, f.sha256.length]),
    [
      ['/app/keys/sa.json', 52, 12],
      ['/run/secrets/apple.p8', P8.length, 12],
    ],
  );
  assert.equal(listed.pending, true, 'the live version does not have them yet');
  assert.doesNotMatch(JSON.stringify(listed), /secret-p8|sa-secret/);
  assert.equal((await call('/api/apps/pushsvc', { cookie: member })).json.app.secretFilesPending, true);
  // Stored encrypted.
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
  const stored = rdb.prepare('SELECT content_enc FROM app_secret_files').all() as { content_enc: string }[];
  assert.equal(stored.length, 2);
  for (const r of stored)
    assert.ok(
      r.content_enc.startsWith('v1.') &&
        !r.content_enc.includes('secret') &&
        !r.content_enc.includes(Buffer.from(P8).toString('base64').slice(0, 20)),
    );
  // At most 20 per app.
  for (let i = 0; i < 18; i++) assert.equal((await put({ path: `/f/${i}`, content: 'x' })).status, 200);
  assert.equal((await put({ path: '/f/extra', content: 'x' })).status, 400, 'max 20');
  assert.equal((await put({ path: '/f/0', content: 'replaced' })).status, 200, 'replacing is fine at the limit');
  for (let i = 0; i < 18; i++)
    assert.equal(
      (
        await call(`/api/apps/pushsvc/files?path=${encodeURIComponent(`/f/${i}`)}`, {
          method: 'DELETE',
          cookie: member,
        })
      ).status,
      200,
    );
  assert.equal((await call('/api/apps/pushsvc/files?path=/nope', { method: 'DELETE', cookie: member })).status, 404);
  // A deploy sends them to the app's server first; then nothing is pending.
  const writes = secretFileWrites.length;
  await call('/api/apps/pushsvc/deploy', { method: 'POST', cookie: member });
  await waitApp('pushsvc', member, (j) => j.deployments[0].status === 'live' && j.deployments.length === 2);
  const w = secretFileWrites
    .slice(writes)
    .filter((x) => x.slug === 'pushsvc')
    .at(-1)!;
  assert.deepEqual(
    w.files.map((f) => f.path),
    ['/app/keys/sa.json', '/run/secrets/apple.p8'],
  );
  assert.equal(Buffer.from(w.files[1].content, 'base64').toString(), P8);
  assert.equal(w.files[0].content, sa);
  assert.equal((await call('/api/apps/pushsvc/files', { cookie: member })).json.pending, false);
  // A restart sends them too (new content of an existing path).
  const before = secretFileWrites.length;
  assert.equal((await call('/api/apps/pushsvc/actions/restart', { method: 'POST', cookie: member })).status, 200);
  assert.ok(secretFileWrites.length > before);
  assert.ok(containerActions.includes('pushsvc restart'));
  // MCP: list / set / delete; read-only tokens may only list.
  const ml = await tool(tok, 'app_secret_files', { app: 'pushsvc', action: 'list' });
  assert.deepEqual(
    ml.json.files.map((f: any) => f.path),
    ['/app/keys/sa.json', '/run/secrets/apple.p8'],
  );
  assert.doesNotMatch(ml.text, /secret-p8|sa-secret/);
  const ms = await tool(tok, 'app_secret_files', {
    app: 'pushsvc',
    action: 'set',
    path: '/run/secrets/apple.p8',
    content: 'new-key',
  });
  assert.ok(!ms.error, ms.text);
  assert.equal(ms.json.restartEnough, true);
  assert.ok(
    (await tool(tok, 'app_secret_files', { app: 'pushsvc', action: 'set', path: '/etc/hosts', content: 'x' })).error,
  );
  assert.ok(!(await tool(ro, 'app_secret_files', { app: 'pushsvc', action: 'list' })).error);
  assert.match(
    (await tool(ro, 'app_secret_files', { app: 'pushsvc', action: 'set', path: '/x', content: 'y' })).text,
    /read-only/,
  );
  assert.ok(
    !(await tool(tok, 'app_secret_files', { app: 'pushsvc', action: 'delete', path: '/app/keys/sa.json' })).error,
  );
  assert.deepEqual(
    JSON.parse(
      (await mcp(tok, 'tools/call', { name: 'app_get', arguments: { app: 'pushsvc' } })).json.result.content[0].text,
    ).secret_files,
    ['/run/secrets/apple.p8'],
  );
  // Audit: what and where, never the content.
  const audits = rdb.prepare(`SELECT action, detail FROM audit WHERE action LIKE '%secret_file%'`).all() as {
    action: string;
    detail: string;
  }[];
  assert.ok(audits.some((x) => x.action === 'app.secret_file.set' && x.detail.startsWith('/run/secrets/apple.p8')));
  assert.ok(audits.some((x) => x.action === 'app.secret_file.delete'));
  assert.ok(audits.every((x) => !/secret-p8|sa-secret|new-key/.test(x.detail)));

  // ---- path routes ----
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: {
          name: 'Root',
          slug: 'rootsite',
          repoUrl: 'acme/static-site',
          domain: 'rootsite.example.com',
          redirectDomains: ['www.rootsite.example.com'],
        },
      })
    ).status,
    201,
  );
  await waitApp('rootsite', member, (j) => j.app.status === 'live');
  const routes = (list: unknown, slug = 'pushsvc', cookie = member) =>
    call(`/api/apps/${slug}/routes`, { method: 'PUT', cookie, body: { routes: list } });
  const r1 = await routes([
    { domain: 'rootsite.example.com', pathPrefix: '/api/', stripPrefix: true, timeoutS: 120 },
    { domain: 'rootsite.example.com', pathPrefix: 'socket.io', timeoutS: 86400 },
  ]);
  assert.equal(r1.status, 200, r1.text);
  assert.deepEqual(
    r1.json.routes.map((r: any) => [r.domain, r.pathPrefix, r.stripPrefix, r.timeoutS, r.state]),
    [
      ['rootsite.example.com', '/api/', true, 120, 'ok'],
      ['rootsite.example.com', '/socket.io/', false, 86400, 'ok'],
    ],
  );
  const port = (await call('/api/apps/pushsvc', { cookie: member })).json.deployments[0].host_port;
  assert.ok(port > 0);
  assert.deepEqual(sitesOf('rootsite.example.com')[0].routes, [
    { prefix: '/api/', strip: true, port, timeout: 120, slug: 'pushsvc' },
    { prefix: '/socket.io/', strip: false, port, timeout: 86400, slug: 'pushsvc' },
  ]);
  assert.equal(sitesOf('pushsvc.example.com')[0].routes, undefined, 'its own site is unchanged');
  assert.equal(sitesOf('www.rootsite.example.com')[0].routes, undefined);
  // Validation: prefixes go into proxy config.
  for (const pathPrefix of [
    '/',
    '/a b/',
    '/a;b/',
    '/${x}/',
    '/a{b}/',
    '/a"b/',
    '/a*/',
    '/(a)/',
    '/../',
    '/a/./b/',
    `/${'x'.repeat(101)}/`,
  ])
    assert.equal((await routes([{ domain: 'rootsite.example.com', pathPrefix }])).status, 400, pathPrefix);
  for (const timeoutS of [9, 86401, 1.5, 'x'])
    assert.equal(
      (await routes([{ domain: 'rootsite.example.com', pathPrefix: '/api/', timeoutS }])).status,
      400,
      String(timeoutS),
    );
  assert.equal(
    (await routes([{ domain: 'demo.example.com', pathPrefix: '/api/' }])).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
    'a Supabase project',
  );
  assert.equal(
    (await routes([{ domain: 'www.rootsite.example.com', pathPrefix: '/api/' }])).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
    'a redirect domain',
  );
  assert.equal(
    (await routes([{ domain: 'pushsvc.example.com', pathPrefix: '/api/' }])).json.code,
    'ROUTE_DOMAIN_IS_OWN',
  );
  assert.equal(
    (
      await routes([
        { domain: 'rootsite.example.com', pathPrefix: '/api/' },
        { domain: 'rootsite.example.com', pathPrefix: '/api' },
      ])
    ).status,
    400,
    'twice',
  );
  assert.equal(
    (await routes(Array.from({ length: 21 }, (_, i) => ({ domain: 'rootsite.example.com', pathPrefix: `/p${i}/` }))))
      .status,
    400,
    'max 20',
  );
  assert.equal((await routes('not a list')).status, 400);
  // The routes are unchanged after the refusals.
  assert.equal(sitesOf('rootsite.example.com')[0].routes.length, 2);
  // Prefixes are unique per domain.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Push 2', slug: 'pushtwo', repoUrl: 'acme/web', domain: 'pushtwo.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('pushtwo', member, (j) => j.app.status === 'live');
  const taken = await routes([{ domain: 'rootsite.example.com', pathPrefix: '/api/' }], 'pushtwo');
  assert.equal(taken.status, 409);
  assert.equal(taken.json.code, 'ROUTE_TAKEN');
  assert.equal(taken.json.params.app, 'pushsvc');
  assert.equal(
    (await routes([{ domain: 'rootsite.example.com', pathPrefix: '/api/v2/' }], 'pushtwo')).status,
    200,
    'a longer prefix is another route',
  );
  // Someone else's app: as if it were not there. A static site cannot serve a route.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Adm site', slug: 'admsite', repoUrl: 'acme/web', domain: 'admsite.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('admsite', admin, (j) => j.app.status === 'live');
  assert.equal(
    (await routes([{ domain: 'admsite.example.com', pathPrefix: '/api/' }])).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
  );
  assert.equal(
    (await routes([{ domain: 'pushsvc.example.com', pathPrefix: '/docs/' }], 'rootsite')).json.code,
    'ROUTE_STATIC_SITE',
  );
  // The owner's page lists them (read-only).
  const inc = (await call('/api/apps/rootsite/routes', { cookie: member })).json;
  assert.deepEqual(
    inc.incoming.map((r: any) => [r.app, r.pathPrefix, r.state]),
    [
      ['pushsvc', '/api/', 'ok'],
      ['pushtwo', '/api/v2/', 'ok'],
      ['pushsvc', '/socket.io/', 'ok'],
    ],
  );
  assert.deepEqual(inc.routes, []);
  // A stopped route app answers 503 (no port); started again it is served.
  assert.equal((await call('/api/apps/pushsvc/actions/stop', { method: 'POST', cookie: member })).status, 200);
  assert.deepEqual(
    sitesOf('rootsite.example.com')[0]
      .routes.filter((r: any) => r.slug === 'pushsvc')
      .map((r: any) => r.port),
    [null, null],
  );
  assert.equal((await call('/api/apps/pushsvc/routes', { cookie: member })).json.routes[0].state, 'app_not_live');
  assert.equal((await call('/api/apps/pushsvc/actions/start', { method: 'POST', cookie: member })).status, 200);
  assert.deepEqual(
    sitesOf('rootsite.example.com')[0]
      .routes.filter((r: any) => r.slug === 'pushsvc')
      .map((r: any) => r.port),
    [port, port],
  );
  // The owner takes another domain: the routes stop and the route app's page says why; back again, they return.
  assert.equal(
    (await call('/api/apps/rootsite', { method: 'PATCH', cookie: member, body: { domain: 'rootsite2.example.com' } }))
      .status,
    200,
  );
  assert.equal(sitesOf('rootsite2.example.com')[0].routes, undefined);
  const off = (await call('/api/apps/pushsvc/routes', { cookie: member })).json.routes[0];
  assert.equal(off.state, 'owner_missing');
  assert.match(off.message, /rootsite/);
  const viaMcp = await tool(tok, 'app_routes', { app: 'pushsvc', action: 'list' });
  assert.equal(viaMcp.json.routes[0].state, 'owner_missing');
  assert.equal(
    (await call('/api/apps/rootsite', { method: 'PATCH', cookie: member, body: { domain: 'rootsite.example.com' } }))
      .status,
    200,
  );
  assert.equal(sitesOf('rootsite.example.com')[0].routes.length, 3);
  // MCP: set replaces the list.
  const ms2 = await tool(tok, 'app_routes', {
    app: 'pushsvc',
    action: 'set',
    routes: [{ domain: 'rootsite.example.com', path_prefix: '/api/', strip_prefix: true }],
  });
  assert.ok(!ms2.error, ms2.text);
  assert.deepEqual(
    ms2.json.routes.map((r: any) => [r.path_prefix, r.strip_prefix, r.timeout_s, r.state]),
    [['/api/', true, 60, 'ok']],
  );
  assert.match((await tool(ro, 'app_routes', { app: 'pushsvc', action: 'set', routes: [] })).text, /read-only/);
  assert.equal(
    (
      await tool(tok, 'app_routes', {
        app: 'pushsvc',
        action: 'set',
        routes: [{ domain: 'rootsite.example.com', path_prefix: '/a b/' }],
      })
    ).error,
    true,
  );

  // ---- proxy timeout of the app's own domain ----
  for (const proxyTimeout of [5, 86401, 'soon'])
    assert.equal(
      (await call('/api/apps/pushsvc', { method: 'PATCH', cookie: member, body: { proxyTimeout } })).status,
      400,
      String(proxyTimeout),
    );
  const pt = await call('/api/apps/pushsvc', { method: 'PATCH', cookie: member, body: { proxyTimeout: 7200 } });
  assert.equal(pt.json.app.proxyTimeout, 7200);
  assert.equal(sitesOf('pushsvc.example.com')[0].timeout, 7200);
  const mt = await tool(tok, 'app_update', { app: 'pushsvc', proxy_timeout: null });
  assert.equal(mt.json.proxy_timeout, null);
  assert.equal(sitesOf('pushsvc.example.com')[0].timeout, undefined);

  // Deleting the owner: the routes stay, stop rendering and say why. Deleting
  // the route app: its routes and secret files go.
  assert.equal(
    (await call('/api/apps/rootsite', { method: 'DELETE', cookie: member, body: { confirm: 'rootsite' } })).status,
    200,
  );
  assert.equal((await call('/api/apps/pushsvc/routes', { cookie: member })).json.routes[0].state, 'owner_missing');
  assert.match(
    (await call('/api/apps/pushsvc/routes', { cookie: member })).json.routes[0].message,
    /its owner was deleted/,
  );
  for (const [s, c] of [
    ['pushsvc', member],
    ['pushtwo', member],
    ['admsite', admin],
  ] as const)
    assert.equal((await call(`/api/apps/${s}`, { method: 'DELETE', cookie: c, body: { confirm: s } })).status, 200);
  assert.equal((rdb.prepare('SELECT COUNT(*) AS n FROM app_secret_files').get() as { n: number }).n, 0);
  assert.equal((rdb.prepare('SELECT COUNT(*) AS n FROM app_routes').get() as { n: number }).n, 0);
  rdb.close();
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});

test('mcp: app tools', async () => {
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'apps' } })).json.token;
  const names = (await mcp(tok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  for (const n of [
    'app_list',
    'app_get',
    'app_create',
    'app_update',
    'app_deploy',
    'app_get_deployment',
    'app_logs',
    'app_list_env',
    'app_set_env',
    'app_rollback',
    'app_manage',
    'app_delete',
    'app_save_job',
    'supabase_execute_sql',
  ])
    assert.ok(names.includes(n), `missing tool ${n}`);
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await mcp(tok, 'tools/call', { name, arguments: args });
    assert.equal(r.status, 200, r.text);
    const res = r.json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };

  const created = await tool('app_create', {
    slug: 'mcpweb',
    repo_url: 'acme/web',
    domain: 'mcpweb.example.com',
    supabase_project: 'demo',
  });
  assert.ok(!created.error, created.text);
  assert.ok(created.json.deployment_id > 0);
  await waitApp('mcpweb', member, (j) => j.app.status === 'live');
  const dep = await tool('app_get_deployment', { app: 'mcpweb' });
  assert.equal(dep.json.status, 'live');
  assert.match(dep.json.build_log, /ok/);
  assert.equal(
    (await tool('app_list', {})).json.some((a: { slug: string }) => a.slug === 'mcpweb'),
    true,
  );

  const env = await tool('app_set_env', { app: 'mcpweb', set: { A: '1', B: '2' } });
  assert.deepEqual(env.json.names, ['A', 'B']);
  await tool('app_set_env', { app: 'mcpweb', unset: ['A'], set: { C: '3' } });
  assert.deepEqual((await call('/api/apps/mcpweb/env', { cookie: member })).json.values, { B: '2', C: '3' });
  const listed = await tool('app_list_env', { app: 'mcpweb' });
  assert.deepEqual(listed.json.names, ['B', 'C']);
  assert.ok(listed.json.from_supabase.includes('SUPABASE_URL'));
  assert.doesNotMatch(listed.text, /"2"/, 'values are not returned');
  assert.ok((await tool('app_set_env', { app: 'mcpweb', set: { 'BAD-NAME': 'x' } })).error);

  const d2 = await tool('app_deploy', { app: 'mcpweb' });
  await waitApp(
    'mcpweb',
    member,
    (j) => j.deployments[0].id === d2.json.deployment_id && j.deployments[0].status === 'live',
  );
  const firstId = created.json.deployment_id;
  const rb = await tool('app_rollback', { app: 'mcpweb', deployment_id: firstId });
  assert.ok(!rb.error, rb.text);
  await waitApp('mcpweb', member, (j) => j.deployments[0].trigger === 'rollback' && j.deployments[0].status === 'live');
  assert.ok((await tool('app_update', { app: 'mcpweb', memory: '1g' })).json.memory === '1g');

  // Other users' apps are invisible.
  await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Adm', slug: 'admapp', repoUrl: 'acme/web', domain: 'admapp.example.com' },
  });
  assert.match((await tool('app_get', { app: 'admapp' })).text, /\[APP_NOT_FOUND\]/);
  assert.equal(
    (await tool('app_list', {})).json.some((a: { slug: string }) => a.slug === 'admapp'),
    false,
  );

  // Read-only tokens: no write tools. Project-scoped tokens: no app tools.
  const ro = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'ro', readOnly: true } }))
    .json.token;
  const roNames = (await mcp(ro, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(
    roNames.includes('app_get_deployment') && !roNames.includes('app_deploy') && !roNames.includes('app_set_env'),
  );
  const roCall = await mcp(ro, 'tools/call', { name: 'app_deploy', arguments: { app: 'mcpweb' } });
  assert.doesNotMatch(JSON.stringify(roCall.json), /deployment_id/);
  const scoped = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'one', projectSlug: 'demo' } })
  ).json.token;
  assert.ok(!(await mcp(scoped, 'tools/list')).json.result.tools.some((t: { name: string }) => t.name === 'app_list'));

  await waitApp(
    'admapp',
    admin,
    (j) =>
      j.app.status !== 'building' && j.deployments[0].status !== 'queued' && j.deployments[0].status !== 'building',
  );
  await call('/api/apps/admapp', { method: 'DELETE', cookie: admin, body: { confirm: 'admapp' } });
  await call('/api/apps/mcpweb', { method: 'DELETE', cookie: member, body: { confirm: 'mcpweb' } });
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});
