// Confirming deletions, the audit log, languages.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call } from './harness.ts';
import { member, admin } from './sign-in.ts';
import { agentCalls } from './state.ts';

test('delete needs the slug as confirmation', async () => {
  assert.equal(
    (await call('/api/projects/demo', { method: 'DELETE', cookie: member, body: { confirm: 'nope' } })).status,
    400,
  );
  assert.equal(
    (await call('/api/projects/demo', { method: 'DELETE', cookie: member, body: { confirm: 'demo' } })).status,
    200,
  );
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await call('/api/projects/demo', { cookie: member })).status, 404);
  assert.ok(agentCalls.includes('DELETE /projects/demo'));
});

test('audit log', async () => {
  assert.equal((await call('/api/audit', { cookie: member })).status, 403);
  const all = (await call('/api/audit?limit=5', { cookie: admin })).json;
  assert.equal(all.entries.length, 5);
  assert.equal(all.more, true);
  const older = (await call(`/api/audit?limit=5&before=${all.entries[4].id}`, { cookie: admin })).json;
  assert.ok(older.entries[0].id < all.entries[4].id);
  const apps = (await call('/api/audit?kind=app,mcp&limit=500', { cookie: admin })).json.entries as {
    action: string;
    email: string;
  }[];
  assert.ok(apps.length > 0 && apps.every((e) => /^(app|mcp)\./.test(e.action)), JSON.stringify(apps.slice(0, 3)));
  assert.ok(apps.some((e) => e.action === 'mcp.app.deploy'));
  const search = (await call('/api/audit?q=mcpweb', { cookie: admin })).json.entries as { target: string }[];
  assert.ok(search.length > 0 && search.every((e) => JSON.stringify(e).includes('mcpweb')));
  assert.equal((await call('/api/audit?q=%25', { cookie: admin })).status, 200);
});

test('languages: a user panel language and the notification language', async () => {
  const state = async (cookie: string) => (await call('/api/state', { cookie })).json.user;
  assert.equal((await state(member)).locale, null);
  const set = await call('/api/account', { method: 'PATCH', cookie: member, body: { locale: 'tr-TR' } });
  assert.deepEqual(set.json, { ok: true, locale: 'tr' });
  assert.equal((await state(member)).locale, 'tr');
  const bad = await call('/api/account', { method: 'PATCH', cookie: member, body: { locale: 'xx' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'LOCALE_UNSUPPORTED');
  assert.equal(bad.json.params.locale, 'xx');
  assert.equal(
    (await call('/api/account', { method: 'PATCH', cookie: member, body: { locale: null } })).json.locale,
    null,
  );
  assert.equal((await state(member)).locale, null);

  // Channel notifications: English unless an admin picks another language.
  assert.equal((await call('/api/notifications', { cookie: member })).status, 403);
  const n = (await call('/api/notifications', { cookie: admin })).json;
  assert.equal(n.locale, 'en');
  assert.deepEqual(n.locales.slice(0, 1), ['en']);
  assert.ok(n.locales.includes('tr'));
  assert.equal(
    (await call('/api/notifications/locale', { method: 'PUT', cookie: member, body: { locale: 'tr' } })).status,
    403,
  );
  assert.equal(
    (await call('/api/notifications/locale', { method: 'PUT', cookie: admin, body: { locale: 'xx' } })).json.code,
    'LOCALE_UNSUPPORTED',
  );
  assert.equal(
    (await call('/api/notifications/locale', { method: 'PUT', cookie: admin, body: { locale: 'tr' } })).json.locale,
    'tr',
  );
  assert.equal((await call('/api/notifications', { cookie: admin })).json.locale, 'tr');
  await call('/api/notifications/locale', { method: 'PUT', cookie: admin, body: { locale: 'en' } });
});
