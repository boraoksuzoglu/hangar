// The overview, notifications and rehearsal mode.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { call, waitApp, waitFor, mcp } from './harness.ts';
import { member, admin } from './sign-in.ts';
import { GITHUB_PORT, hookCalls, tgMessages, PANEL, dir, appDeploys } from './state.ts';

test('overview and notification channels', async () => {
  assert.equal((await call('/api/overview', { cookie: member })).status, 403);
  const o = (await call('/api/overview', { cookie: admin })).json;
  assert.equal(o.host.cpus, 8);
  assert.equal(o.groups[0].label, 'other-stack');
  assert.ok(Array.isArray(o.history));

  // The settings from before channels came over with the same events.
  assert.equal((await call('/api/notifications', { cookie: member })).status, 403);
  let pub = (await call('/api/notifications', { cookie: admin })).json;
  const legacyTg = pub.channels.find((c: any) => c.type === 'telegram');
  const legacyWh = pub.channels.find((c: any) => c.type === 'webhook');
  assert.equal(pub.channels.length, 2);
  assert.equal(legacyTg.linked, true);
  assert.equal(legacyTg.enabled, true);
  assert.equal(legacyTg.target, 'Ada · @hangar_test_bot');
  assert.ok(legacyTg.events.includes('deploy_ok'), 'switched on before');
  assert.ok(!legacyTg.events.includes('quota'), 'switched off before');
  assert.ok(legacyTg.events.includes('servers') && legacyTg.events.includes('weekly_report'), 'defaults');
  assert.deepEqual(legacyWh.events, legacyTg.events);
  assert.equal(legacyWh.target, `127.0.0.1:${GITHUB_PORT}`);
  const TOKEN = '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789';
  assert.equal(JSON.stringify(pub).includes('ABCdef'), false, 'bot token never goes back to the browser');
  assert.equal(JSON.stringify(pub).includes('/hooks/legacy'), false, 'webhook URL never goes back to the browser');
  assert.deepEqual(pub.groups, ['server', 'deploy', 'backup', 'security', 'update', 'report']);
  assert.equal(pub.events.find((e: any) => e.key === 'weekly_report').group, 'report');
  assert.equal(pub.smtp.configured, false);
  // The migrated webhook still works (saved before the address rules: used as it was).
  const t1 = await call(`/api/notifications/channels/${legacyWh.id}/test`, { method: 'POST', cookie: admin });
  assert.equal(t1.status, 200, t1.text);
  const legacyHook = hookCalls.findLast((h) => h.path === '/hooks/legacy')!;
  assert.equal(legacyHook.body.source, 'hangar');
  assert.match(legacyHook.body.text, /Test message/);
  assert.ok(t1.json.channel.lastOkAt);

  // Telegram: the bot, then the chat, then the channel (the old chat goes).
  assert.equal(
    (await call(`/api/notifications/channels/${legacyTg.id}`, { method: 'DELETE', cookie: admin })).status,
    200,
  );
  assert.equal(
    (await call('/api/notifications/telegram/bot', { method: 'POST', cookie: admin, body: { token: 'not-a-token' } }))
      .status,
    400,
  );
  assert.equal(
    (await call('/api/notifications/telegram/bot', { method: 'POST', cookie: admin, body: { token: TOKEN } })).json
      .botName,
    'hangar_test_bot',
  );
  const link = await call('/api/notifications/telegram/link', {
    method: 'POST',
    cookie: admin,
    body: { token: TOKEN },
  });
  assert.deepEqual(link.json, { chatId: '4242', chatName: 'Ada', botName: 'hangar_test_bot' });
  assert.match(tgMessages.at(-1)!.text, /will come to this chat/);
  assert.equal(
    (
      await call('/api/notifications/channels', {
        method: 'POST',
        cookie: admin,
        body: { type: 'telegram', config: { token: TOKEN } },
      })
    ).status,
    400,
    'no chat yet',
  );
  const tgc = await call('/api/notifications/channels', {
    method: 'POST',
    cookie: admin,
    body: { type: 'telegram', name: 'Ops', config: { token: TOKEN, chatId: '4242', chatName: 'Ada' }, events: 'all' },
  });
  assert.equal(tgc.status, 200, tgc.text);
  const tg = tgc.json.channel;
  assert.equal(tg.target, 'Ada · @hangar_test_bot');
  assert.equal(tg.events, 'all');
  assert.equal(
    (await call(`/api/notifications/channels/${tg.id}/test`, { method: 'POST', cookie: admin })).status,
    200,
  );
  assert.match(tgMessages.at(-1)!.text, /Test message/);
  // A second chat with the same bot.
  const tg2 = await call('/api/notifications/channels', {
    method: 'POST',
    cookie: admin,
    body: {
      type: 'telegram',
      name: 'Grup',
      config: { botFrom: tg.id, chatId: '-1001', chatName: 'Team' },
      events: ['quota'],
    },
  });
  assert.equal(tg2.status, 200, tg2.text);
  assert.equal(tg2.json.channel.botName, 'hangar_test_bot');

  // Validation: addresses, formats, events.
  const add = (body: object) => call('/api/notifications/channels', { method: 'POST', cookie: admin, body });
  const H = `http://127.0.0.1:${GITHUB_PORT}/hooks`;
  for (const [body, re] of [
    [{ type: 'discord', config: { url: 'https://discord.com/not-a-webhook' } }, 'NOTIFY_DISCORD_URL_FORMAT'],
    [{ type: 'discord', config: { url: 'http://discord.com/api/webhooks/1/abc' } }, 'NOTIFY_URL_HTTPS_REQUIRED'],
    [{ type: 'slack', config: { url: 'https://example.com/hook' } }, 'NOTIFY_SLACK_URL_FORMAT'],
    [{ type: 'webhook', config: { url: 'https://10.0.0.5/hook' } }, 'NOTIFY_URL_LOCAL_BLOCKED'],
    [{ type: 'webhook', config: { url: 'https://localhost:8080/hook' } }, 'NOTIFY_URL_LOCAL_BLOCKED'],
    [{ type: 'webhook', config: { url: 'https://169.254.169.254/latest/meta-data' } }, 'NOTIFY_URL_LOCAL_BLOCKED'],
    [{ type: 'webhook', config: { url: 'http://192.168.1.2/hook' } }, 'NOTIFY_URL_HTTPS_REQUIRED'],
    [{ type: 'webhook', config: { url: `${H}/x`, secret: 'short' } }, 'NOTIFY_WEBHOOK_SECRET_INVALID'],
    [{ type: 'ntfy', config: { topic: 'bad topic!' } }, 'NOTIFY_NTFY_TOPIC_INVALID'],
    [{ type: 'email', config: { to: 'not-an-address' } }, 'NOTIFY_EMAIL_INVALID'],
    [{ type: 'email', config: { to: [] } }, 'NOTIFY_EMAIL_NO_RECIPIENT'],
    [{ type: 'pager', config: {} }, 'NOTIFY_CHANNEL_TYPE_INVALID'],
    [{ type: 'webhook', config: { url: `${H}/x` }, events: ['nope'] }, 'NOTIFY_EVENT_UNKNOWN'],
  ] as const) {
    const r = await add(body);
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
    assert.equal(r.json.code, re, JSON.stringify(body));
  }

  // One channel of each kind (the fakes run locally, allowed for the tests).
  const made: Record<string, any> = {};
  for (const [k, body] of Object.entries({
    discord: {
      type: 'discord',
      name: '#alerts',
      config: { url: `${H}/discord/api/webhooks/123456789/tok-en` },
      events: ['deploy_failed', 'servers'],
    },
    slack: {
      type: 'slack',
      name: 'Slack',
      config: { url: `${H}/slack/services/T1/B2/xyz` },
      events: ['deploy_failed'],
    },
    ntfy: {
      type: 'ntfy',
      name: 'Telefon',
      config: { server: `${H}/ntfy`, topic: 'hangar-ops', token: 'tk_secret' },
      events: ['deploy_failed'],
    },
    hook: {
      type: 'webhook',
      name: 'n8n',
      config: { url: `${H}/signed`, secret: 'a-long-signing-secret' },
      events: ['deploy_failed'],
    },
    broken: { type: 'webhook', name: 'Broken hook', config: { url: `${H}/broken` }, events: ['deploy_failed'] },
    slow: { type: 'webhook', name: 'Slow hook', config: { url: `${H}/slow` }, events: ['deploy_failed'] },
    quotaOnly: { type: 'webhook', name: 'Quota', config: { url: `${H}/quota-only` }, events: ['quota'] },
    email: {
      type: 'email',
      name: 'Team',
      config: { to: 'ops@example.com, Dev@Example.com', admins: true },
      events: ['deploy_failed'],
    },
  })) {
    const r = await add(body);
    assert.equal(r.status, 200, `${k}: ${r.text}`);
    made[k] = r.json.channel;
  }
  assert.equal(made.discord.target, `127.0.0.1:${GITHUB_PORT} · webhook …6789`);
  assert.equal(made.ntfy.target, `hangar-ops · 127.0.0.1:${GITHUB_PORT}/hooks/ntfy`);
  assert.equal(made.ntfy.hasToken, true);
  assert.equal(made.hook.signed, true);
  assert.deepEqual(made.email.to, ['ops@example.com', 'dev@example.com']);
  assert.equal(made.email.target, 'Admins, ops@example.com, dev@example.com');
  pub = (await call('/api/notifications', { cookie: admin })).json;
  assert.ok(
    !pub.defaults.telegram.includes('weekly_report'),
    'the weekly report defaults to e-mail when there is an e-mail channel',
  );
  assert.ok(pub.defaults.email.includes('weekly_report'));
  for (const s of ['tok-en', 'tk_secret', 'a-long-signing-secret', '/hooks/signed'])
    assert.equal(JSON.stringify(pub).includes(s), false, s);
  // Test before saving: the form's values; the stored secrets of the channel being edited fill the gaps.
  const draft = await call('/api/notifications/test', {
    method: 'POST',
    cookie: admin,
    body: { type: 'slack', name: 'Taslak', config: { url: `${H}/slack/services/T1/B2/draft` } },
  });
  assert.equal(draft.status, 200, draft.text);
  assert.equal(hookCalls.at(-1)!.path, '/hooks/slack/services/T1/B2/draft');
  assert.equal(
    (
      await call('/api/notifications/test', {
        method: 'POST',
        cookie: admin,
        body: { id: made.ntfy.id, config: { topic: 'other-topic' } },
      })
    ).status,
    200,
  );
  assert.equal(hookCalls.at(-1)!.headers.authorization, 'Bearer tk_secret');
  assert.equal(hookCalls.at(-1)!.body.topic, 'other-topic');
  assert.equal(
    (await call('/api/notifications', { cookie: admin })).json.channels.find((c: any) => c.id === made.ntfy.id).topic,
    'hangar-ops',
    'a test changes nothing',
  );
  const bad = await call(`/api/notifications/channels/${made.broken.id}/test`, { method: 'POST', cookie: admin });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'SEND_FAILED');
  assert.match(bad.json.params.detail, /HTTP 404: Unknown Webhook/);
  const mail = await call(`/api/notifications/channels/${made.email.id}/test`, { method: 'POST', cookie: admin });
  assert.equal(mail.json.code, 'SEND_FAILED');
  assert.match(mail.json.params.detail, /SMTP is not configured/);

  // A failed deploy: every channel that takes it, each on its own; the
  // broken and the slow one do not hold up the others.
  hookCalls.length = 0;
  await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'Broken',
      slug: 'broken-app',
      repoUrl: 'https://github.com/acme/broken',
      domain: 'broken.example.com',
    },
  });
  await waitApp('broken-app', admin, (j) => j.deployments[0]?.status === 'failed');
  await waitFor(
    () =>
      tgMessages.some((m) => /Broken/.test(m.text)) &&
      ['/hooks/discord', '/hooks/slack', '/hooks/ntfy', '/hooks/signed', '/hooks/legacy'].every((p) =>
        hookCalls.some((h) => h.path.startsWith(p)),
      ),
  );
  assert.ok(
    tgMessages.some((m) => /Broken.*failed/s.test(m.text)),
    'deploy failure notified',
  );
  const hook = (p: string) => hookCalls.find((h) => h.path.startsWith(p))!;
  const embed = hook('/hooks/discord').body.embeds[0];
  assert.match(embed.title, /^❌ Broken: deploy #\d+ failed$/);
  assert.equal(embed.color, 0xe5484d);
  assert.equal(embed.url, `${PANEL}/apps/broken-app`);
  assert.equal(embed.fields[0].name, 'App');
  assert.match(JSON.stringify(hook('/hooks/slack').body.attachments[0].blocks), /Broken: deploy/);
  assert.equal(hook('/hooks/ntfy').body.topic, 'hangar-ops');
  assert.equal(hook('/hooks/ntfy').body.priority, 5);
  assert.equal(hook('/hooks/ntfy').body.click, `${PANEL}/apps/broken-app`);
  const signed = hook('/hooks/signed');
  assert.equal(signed.body.event, 'deploy_failed');
  assert.equal(signed.body.severity, 'critical');
  const ts = String(signed.headers['x-hangar-timestamp']);
  assert.equal(
    signed.headers['x-hangar-signature'],
    `sha256=${crypto
      .createHmac('sha256', 'a-long-signing-secret')
      .update(`${ts}.${JSON.stringify(signed.body)}`)
      .digest('hex')}`,
  );
  assert.match(hook('/hooks/legacy').body.text, /Broken: deploy #\d+ failed/);
  assert.equal(
    hookCalls.some((h) => h.path === '/hooks/quota-only'),
    false,
    'routed by event',
  );
  await waitFor(async () => {
    const list = (await call('/api/notifications', { cookie: admin })).json.channels;
    const get = (id: number) => list.find((c: any) => c.id === id);
    return (
      /Timed out/.test(get(made.slow.id).lastError ?? '') &&
      /404/.test(get(made.broken.id).lastError ?? '') &&
      /SMTP/.test(get(made.email.id).lastError ?? '') &&
      !!get(made.discord.id).lastOkAt
    );
  });

  // Per channel events: Telegram without deploy failures, Discord keeps them;
  // a channel switched off gets nothing.
  const upd = await call(`/api/notifications/channels/${tg.id}`, {
    method: 'PUT',
    cookie: admin,
    body: { events: pub.events.map((e: any) => e.key).filter((k: string) => k !== 'deploy_failed') },
  });
  assert.equal(upd.status, 200, upd.text);
  assert.equal(
    (
      await call(`/api/notifications/channels/${made.slack.id}`, {
        method: 'PUT',
        cookie: admin,
        body: { enabled: false },
      })
    ).json.channel.enabled,
    false,
  );
  const before = tgMessages.length;
  hookCalls.length = 0;
  await call('/api/apps/broken-app/deploy', { method: 'POST', cookie: admin });
  await waitApp('broken-app', admin, (j) => j.deployments.length >= 2 && j.deployments[0].status === 'failed');
  await waitFor(() => hookCalls.some((h) => h.path.startsWith('/hooks/discord')));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(tgMessages.slice(before).filter((m) => /Broken/.test(m.text)).length, 0);
  assert.equal(
    hookCalls.some((h) => h.path.startsWith('/hooks/slack')),
    false,
  );
  await call('/api/apps/broken-app', { method: 'DELETE', cookie: admin, body: { confirm: 'broken-app' } });

  // MCP: admins list the channels and send a test; secrets stay out.
  const atok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'notify' } })).json.token;
  const listed = JSON.parse(
    (await mcp(atok, 'tools/call', { name: 'hangar_notifications', arguments: { action: 'list' } })).json.result
      .content[0].text,
  );
  assert.ok(listed.channels.some((c: any) => c.name === '#alerts' && c.type === 'discord'));
  assert.equal(JSON.stringify(listed).includes('tok-en'), false);
  hookCalls.length = 0;
  const tested = JSON.parse(
    (await mcp(atok, 'tools/call', { name: 'hangar_notifications', arguments: { action: 'test', channel: '#alerts' } }))
      .json.result.content[0].text,
  );
  assert.deepEqual(tested.results, [{ id: made.discord.id, name: '#alerts', ok: true }]);
  assert.match(hookCalls.at(-1)!.body.embeds[0].title, /Test message/);
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'm' } })).json.token;
  const tools = (await mcp(mtok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(!tools.includes('hangar_notifications'), 'admin only');
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens.filter(
    (x: any) => x.name === 'notify',
  ))
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });

  // Only the Telegram channel stays for the tests after this one.
  for (const c of Object.values(made))
    assert.equal((await call(`/api/notifications/channels/${c.id}`, { method: 'DELETE', cookie: admin })).status, 200);
  for (const id of [legacyWh.id, tg2.json.channel.id])
    await call(`/api/notifications/channels/${id}`, { method: 'DELETE', cookie: admin });
  assert.equal(
    (await call(`/api/notifications/channels/${made.slow.id}`, { method: 'DELETE', cookie: admin })).status,
    404,
  );
  assert.deepEqual(
    (await call('/api/notifications', { cookie: admin })).json.channels.map((c: any) => c.name),
    ['Ops'],
  );
});

test('rehearsal mode: shown, no notifications go out, ended by an admin only', async () => {
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb
    .prepare(`INSERT INTO kv (key, value) VALUES ('rehearsal', ?)`)
    .run(JSON.stringify({ since: '2026-12-11T10:00:00.000Z' }));
  rdb.close();
  const ch = await call('/api/notifications/channels', {
    method: 'POST',
    cookie: admin,
    body: {
      type: 'webhook',
      name: 'Rehearsal',
      config: { url: `http://127.0.0.1:${GITHUB_PORT}/hooks/rehearsal` },
      events: ['deploy_failed'],
    },
  });
  assert.equal(ch.status, 200, ch.text);
  const toChannel = () => hookCalls.filter((h) => h.path === '/hooks/rehearsal');
  try {
    assert.deepEqual((await call('/api/state', { cookie: member })).json.rehearsal, {
      since: '2026-12-11T10:00:00.000Z',
    });
    assert.equal((await call('/api/state')).json.rehearsal, undefined, 'not for visitors');
    // No app is built or started in a rehearsal copy (its env holds
    // production credentials): a deploy is cancelled and says why, and
    // nothing is sent about it.
    hookCalls.length = 0;
    const tg = tgMessages.length;
    const deploys = appDeploys.length;
    await call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: {
        name: 'RehBroken',
        slug: 'reh-broken',
        repoUrl: 'https://github.com/acme/broken',
        domain: 'rehb.example.com',
      },
    });
    const held = await waitApp('reh-broken', admin, (j) => j.deployments[0]?.status === 'cancelled');
    assert.match(held.deployments[0].error, /^Rehearsal mode: apps are built once rehearsal mode is ended/);
    assert.equal(appDeploys.length, deploys, 'nothing reached the agent');
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(toChannel(), []);
    assert.equal(tgMessages.length, tg);
    // An app restored by restore-all waits ("restoring") for the end of the rehearsal.
    assert.equal(
      (
        await call('/api/apps', {
          method: 'POST',
          cookie: admin,
          body: { name: 'RehHeld', slug: 'reh-held', repoUrl: 'acme/web', domain: 'rehheld.example.com' },
        })
      ).status,
      201,
    );
    await waitApp('reh-held', admin, (j) => j.deployments[0]?.status === 'cancelled');
    const hdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    hdb.prepare(`UPDATE apps SET status = 'restoring' WHERE slug = 'reh-held'`).run();
    hdb.close();

    assert.equal((await call('/api/rehearsal/end', { method: 'POST', cookie: member })).status, 403);
    const end = await call('/api/rehearsal/end', { method: 'POST', cookie: admin });
    assert.deepEqual(end.json, { ended: true, apps: 1 });
    // Ending it builds and starts the held app.
    await waitApp('reh-held', admin, (j) => j.app.status === 'live');
    assert.equal((await call('/api/state', { cookie: admin })).json.rehearsal, null);
    const audit = (await call('/api/audit?limit=20', { cookie: admin })).json.entries as { action: string }[];
    assert.ok(audit.some((a) => a.action === 'hangar.rehearsal_end'));
    // Once ended, the channels hear about failures again.
    await call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: {
        name: 'RehBroken2',
        slug: 'reh-broken2',
        repoUrl: 'https://github.com/acme/broken',
        domain: 'rehb2.example.com',
      },
    });
    await waitApp('reh-broken2', admin, (j) => j.deployments[0]?.status === 'failed');
    await waitFor(() => toChannel().length > 0);
    assert.ok(toChannel().every((h) => !/RehBroken\b(?!2)/.test(JSON.stringify(h.body))));
  } finally {
    const w = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    w.prepare(`DELETE FROM kv WHERE key = 'rehearsal'`).run();
    w.close();
    await call(`/api/notifications/channels/${ch.json.channel.id}`, { method: 'DELETE', cookie: admin });
    for (const slug of ['reh-broken', 'reh-broken2', 'reh-held'])
      await call(`/api/apps/${slug}`, { method: 'DELETE', cookie: admin, body: { confirm: slug } });
  }
});
