// Security notices, error alarms, the weekly report, unknown host names.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { call, waitFor, cookiesOf, cookieOf, mcp, waitApp } from './harness.ts';
import { admin, member } from './sign-in.ts';
import { tgMessages, extraBuckets, fakeLogs, proxySyncs, CORE_PORT, dir } from './state.ts';

test('security: new device/network login alert, MCP token end date and no-destructive, base image updates', async () => {
  // Telegram is set up by an earlier test; a login from a new device and network is reported.
  const inv = await call('/api/users/invite', { method: 'POST', cookie: admin, body: { email: 'sec@example.com' } });
  await call('/api/invites/accept', {
    method: 'POST',
    ip: '192.0.2.10',
    body: { token: inv.json.url.split('#token=')[1], password: 'sec-password-123' },
  });
  const before = tgMessages.length;
  assert.ok(!tgMessages.some((m) => /sec@example\.com/.test(m.text)), 'first login is only recorded');
  const l1 = await call('/api/login', {
    method: 'POST',
    ip: '203.0.113.50',
    body: { email: 'sec@example.com', password: 'sec-password-123' },
  });
  assert.equal(l1.status, 200, l1.text);
  // The alert is sent after the response (through the outbound URL guard): wait for it.
  const isAlert = (m: { text: string }) => /sec@example\.com/.test(m.text) && /from a new device/.test(m.text);
  await waitFor(() => tgMessages.slice(before).some(isAlert), 5000).catch(() => {});
  const alert = tgMessages.slice(before).find(isAlert);
  assert.ok(alert, JSON.stringify(tgMessages.slice(before)));
  assert.match(alert!.text, /203\.0\.113\.50/);
  // Same device (cookie) and same network: quiet.
  const seen = cookiesOf(l1.setCookie)['__Host-hangar_seen'];
  assert.ok(seen, l1.setCookie);
  assert.match(cookieOf(l1.setCookie), /hangar_session/, 'session cookie first');
  const n = tgMessages.length;
  await call('/api/login', {
    method: 'POST',
    ip: '203.0.113.77',
    cookie: seen,
    body: { email: 'sec@example.com', password: 'sec-password-123' },
  });
  assert.equal(tgMessages.slice(n).filter((m) => /sec@example\.com/.test(m.text)).length, 0, 'same device, same /24');
  // Same device, other network: reported.
  await call('/api/login', {
    method: 'POST',
    ip: '198.51.100.20',
    cookie: seen,
    body: { email: 'sec@example.com', password: 'sec-password-123' },
  });
  await waitFor(() => tgMessages.slice(n).some((m) => /from a new network/.test(m.text)), 5000).catch(() => {});
  assert.ok(tgMessages.slice(n).some((m) => /from a new network/.test(m.text)));
  assert.ok(
    (await call('/api/audit?kind=login&limit=10', { cookie: admin })).json.entries.some(
      (e: { action: string }) => e.action === 'login.new',
    ),
  );

  // MCP tokens: default unlimited; optional end date and no destructive tools.
  assert.equal(
    (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'bad', expiresDays: -1 } })).status,
    400,
  );
  const safe = (
    await call('/api/mcp/tokens', {
      method: 'POST',
      cookie: member,
      body: { name: 'safe', expiresDays: 30, noDestructive: true },
    })
  ).json.token;
  const names = (await mcp(safe, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(names.includes('supabase_create_project') && names.includes('app_write_files'));
  assert.ok(
    !names.includes('supabase_delete_project') && !names.includes('app_delete') && !names.includes('service_delete'),
  );
  const listed = (await call('/api/mcp/tokens', { cookie: member })).json.tokens.find(
    (t: { name: string }) => t.name === 'safe',
  );
  assert.equal(listed.noDestructive, true);
  assert.ok(listed.expiresAt);
  assert.equal(listed.expired, false);
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });

  // Base images: recorded at build, compared weekly (here: on demand).
  await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'Base', slug: 'baseapp', repoUrl: 'acme/web', domain: 'baseapp.example.com' },
  });
  await waitApp('baseapp', member, (j) => j.app.status === 'live');
  assert.equal((await call('/api/app-updates/check', { method: 'POST', cookie: member })).status, 403);
  const upd = (await call('/api/app-updates/check', { method: 'POST', cookie: admin })).json;
  assert.deepEqual(upd.apps.baseapp, [{ image: 'node:22-alpine', built: 'sha256:old', now: 'sha256:new' }]);
  await waitFor(() => tgMessages.some((m) => /base images/.test(m.text) && /baseapp/.test(m.text)), 5000).catch(
    () => {},
  );
  assert.ok(tgMessages.some((m) => /base images/.test(m.text) && /baseapp/.test(m.text)));
  assert.deepEqual((await call('/api/app-updates', { cookie: member })).json.apps.baseapp[0].image, 'node:22-alpine');
  await call('/api/apps/baseapp', { method: 'DELETE', cookie: member, body: { confirm: 'baseapp' } });
});

test('error alarms (5xx spike, error flood in logs) and the weekly report', async () => {
  await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Spiky', slug: 'spiky', repoUrl: 'acme/web', domain: 'spiky.example.com' },
  });
  await waitApp('spiky', admin, (j) => j.app.status === 'live');
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const minute = () => Math.floor(Date.now() / 60_000) * 60;

  // 5xx: 40 of 100 requests in the last minutes, nothing before -> one alarm.
  const spike = (m: { text: string }) => /Spiky/.test(m.text) && /5xx errors increased/.test(m.text);
  extraBuckets.push({ key: 'app-spiky', ts: minute(), n: 100, e4: 0, e5: 40, bytes: 0, api: {} });
  await waitFor(() => tgMessages.some(spike));
  const alarm = tgMessages.find(spike)!;
  assert.match(alarm.text, /<b>40<\/b> errors \/ 100 requests \(40%\)/);
  assert.match(alarm.text, /https:\/\/panel\.example\.com\/apps\/spiky\/stats/);
  await sleep(2500);
  assert.equal(tgMessages.filter(spike).length, 1, 'one message per incident, not one per check');
  // Lots of good requests: the rate drops, "back to normal" once.
  extraBuckets.push({ key: 'app-spiky', ts: minute(), n: 10_000, e4: 0, e5: 0, bytes: 0, api: {} });
  await waitFor(() => tgMessages.some((m) => /Spiky.*back to normal/s.test(m.text)));
  await sleep(1000);
  assert.equal(tgMessages.filter((m) => /Spiky.*back to normal/s.test(m.text)).length, 1);
  assert.equal(tgMessages.filter(spike).length, 1);

  // Logs: 25 error lines in the last minutes (old ones and noise do not count), samples escaped.
  const at = (s: number) => new Date(Date.now() - s * 1000).toISOString().replace('Z', '123456Z');
  fakeLogs.spiky = [
    `${at(3600)} Error: old one`,
    ...Array.from({ length: 24 }, (_, i) => `${at(100 - i)} Error: connect ECONNREFUSED 10.0.0.${i}:5432`),
    `${at(5)} TypeError: <b>x</b> is undefined`,
    `${at(4)} build finished, 0 errors`,
    `${at(3)} GET / 200`,
  ].join('\n');
  const flood = (m: { text: string }) => /Spiky/.test(m.text) && /more errors in the app's logs/.test(m.text);
  await waitFor(() => tgMessages.some(flood));
  const fl = tgMessages.find(flood)!;
  assert.match(fl.text, /<b>25<\/b> error lines/);
  assert.match(fl.text, /<code>TypeError: &lt;b&gt;x&lt;\/b&gt; is undefined<\/code>/);
  assert.equal((fl.text.match(/<code>/g) ?? []).length, 2, 'the same error with other numbers is one sample');
  assert.match(fl.text, /\/apps\/spiky\/logs/);
  await sleep(1500);
  assert.equal(tgMessages.filter(flood).length, 1);
  fakeLogs.spiky = '';
  await waitFor(() => tgMessages.some((m) => /Spiky.*the errors in the logs went down/s.test(m.text)));

  // Weekly report: admins only, one message with every section.
  assert.equal((await call('/api/notifications/weekly-report', { method: 'POST', cookie: member })).status, 403);
  assert.equal((await call('/api/notifications', { cookie: admin })).json.weeklyReport.tz, 'UTC');
  const sent = await call('/api/notifications/weekly-report', { method: 'POST', cookie: admin });
  assert.equal(sent.status, 200, sent.text);
  const reports = tgMessages.filter((m) => /Weekly report/.test(m.text));
  assert.equal(reports.length, 1);
  const r = reports[0].text;
  for (const part of [
    'Servers',
    'Main server: CPU 13% · RAM 38% · disk 30%',
    'Running',
    'Supabase:',
    'Apps:',
    'Backups',
    'Updates',
    'Last week',
    'Deploys:',
    'Most 5xx: Spiky 40',
    'https://panel.example.com',
  ])
    assert.ok(r.includes(part), `${part} in:\n${r}`);
  assert.ok(r.length < 4096);

  // The notification language (admin setting): Turkish once chosen, English again after.
  assert.equal(
    (await call('/api/notifications/locale', { method: 'PUT', cookie: admin, body: { locale: 'tr' } })).status,
    200,
  );
  try {
    const before = tgMessages.length;
    assert.equal((await call('/api/notifications/weekly-report', { method: 'POST', cookie: admin })).status, 200);
    const tr = tgMessages.slice(before).find((m) => /Haftalık rapor/.test(m.text));
    assert.ok(tr, 'the report in Turkish');
    for (const part of ['Sunucular', 'CPU %13 · RAM %38 · disk %30', 'Geçen hafta'])
      assert.ok(tr.text.includes(part), part);
    assert.doesNotMatch(tr.text, /Weekly report|Last week|report:/);
  } finally {
    await call('/api/notifications/locale', { method: 'PUT', cookie: admin, body: { locale: 'en' } });
  }
  const before = tgMessages.length;
  await call('/api/notifications/weekly-report', { method: 'POST', cookie: admin });
  assert.match(
    tgMessages
      .slice(before)
      .map((m) => m.text)
      .join('\n'),
    /Weekly report/,
  );
  await call('/api/apps/spiky', { method: 'DELETE', cookie: admin, body: { confirm: 'spiky' } });
});

test('catch-all: unknown host names go to one app per server; the customer-domain API is gone', async () => {
  const siteOf = (domain: string) => proxySyncs.at(-1)!.find((x: any) => x.domain === domain);
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'SaaS', slug: 'saas', repoUrl: 'acme/saas', domain: 'saas.example.org' },
      })
    ).status,
    201,
  );
  await waitApp('saas', member, (j) => j.app.status === 'live');
  const d0 = (await call('/api/apps/saas', { cookie: member })).json;
  assert.equal(d0.app.catchAll, false);
  assert.equal(d0.catchAllStatus, null);
  assert.equal(siteOf('saas.example.org').catchAll, undefined);

  // On: the proxy gets it on the app's own site (and nothing of the old customer domains).
  assert.equal(
    (await call('/api/apps/saas', { method: 'PATCH', cookie: member, body: { catchAll: 'yes' } })).status,
    400,
  );
  const on = await call('/api/apps/saas', { method: 'PATCH', cookie: member, body: { catchAll: true } });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.json.app.catchAll, true);
  await waitFor(() => siteOf('saas.example.org')?.catchAll === true);
  assert.ok(!proxySyncs.at(-1)!.some((x: any) => 'customDomains' in x || 'customTls' in x));
  await waitFor(async () => (await call('/api/apps/saas', { cookie: member })).json.catchAllStatus?.state === 'ok');

  // One per server, with a clear error naming the holder (create, update, MCP).
  const c2 = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Other', slug: 'saas2', repoUrl: 'acme/web', domain: 'saas2.example.com', catchAll: true },
  });
  assert.equal(c2.status, 409, c2.text);
  assert.equal(c2.json.code, 'APP_CATCH_ALL_TAKEN');
  assert.deepEqual(c2.json.params, { holderName: 'SaaS', holderSlug: 'saas' });
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Other', slug: 'saas2', repoUrl: 'acme/web', domain: 'saas2.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('saas2', admin, (j) => j.app.status === 'live');
  const taken = await call('/api/apps/saas2', { method: 'PATCH', cookie: admin, body: { catchAll: true } });
  assert.equal(taken.status, 409);
  assert.equal(taken.json.code, 'APP_CATCH_ALL_TAKEN');
  assert.deepEqual(taken.json.params, { holderName: 'SaaS', holderSlug: 'saas' });
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'ca' } })).json.token;
  const mu = (await mcp(tok, 'tools/call', { name: 'app_update', arguments: { app: 'saas2', catch_all: 'true' } })).json
    .result;
  assert.equal(mu.isError, true);
  assert.match(mu.content[0].text, /\(saas\)/);
  const mg = JSON.parse(
    (await mcp(tok, 'tools/call', { name: 'app_get', arguments: { app: 'saas' } })).json.result.content[0].text,
  );
  assert.equal(mg.catch_all, true);
  assert.equal(mg.custom_domains, undefined);
  const tools = (await mcp(tok, 'tools/list')).json.result.tools as { name: string; inputSchema: any }[];
  assert.ok(!tools.some((t) => t.name === 'app_custom_domains'));
  assert.equal(tools.find((t) => t.name === 'app_update')!.inputSchema.properties.catch_all.type, 'boolean');

  // The catch-all answers with the main domain's certificate: the domain stays while it is on.
  const rm = await call('/api/apps/saas', { method: 'PATCH', cookie: member, body: { domain: '' } });
  assert.equal(rm.status, 400);
  assert.equal(rm.json.code, 'APP_CATCH_ALL_DOMAIN_LOCKED');

  // The customer-domain API, its keys and tables are gone.
  const v1 = await fetch(`http://127.0.0.1:${CORE_PORT}/api/v1/apps/saas/custom-domains`, {
    headers: { 'x-forwarded-host': 'panel.example.com', authorization: `Bearer hgk_${'x'.repeat(43)}` },
  });
  assert.equal(v1.status, 401, 'no app keys: a session is needed');
  assert.equal((await call('/api/v1/apps/saas/custom-domains', { cookie: member })).status, 404);
  assert.equal((await call('/api/apps/saas/custom-domains', { cookie: member })).status, 404);
  assert.equal(
    (await call('/api/apps/saas/custom-domains', { method: 'POST', cookie: member, body: { domain: 'x.example.net' } }))
      .status,
    404,
  );
  const db = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all()
    .map((r: any) => r.name);
  assert.ok(!tables.includes('app_custom_domains') && !tables.includes('app_api_keys'));
  const cols = db
    .prepare('PRAGMA table_info(apps)')
    .all()
    .map((r: any) => r.name);
  assert.ok(cols.includes('catch_all') && !cols.includes('custom_domain_tls'));
  db.close();

  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  assert.equal(
    (await call('/api/apps/saas2', { method: 'DELETE', cookie: admin, body: { confirm: 'saas2' } })).status,
    200,
  );
});
