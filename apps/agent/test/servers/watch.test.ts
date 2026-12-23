import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reloadAgentConfig } from '../../src/lib/config.ts';
import { duration, panelAnswers, startPanelWatch, writeAlertSettings } from '../../src/servers/watch.ts';

const TOKEN = '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789';
let panelUp = true;
let tgFails = 0;
const sent: { chat_id: string; text: string }[] = [];
const hooks: { path: string; body: any; headers: http.IncomingHttpHeaders }[] = [];
let srv: http.Server;
let base = '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  // One fake for both the panel (/api/state) and Telegram (/bot.../sendMessage).
  srv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url === '/api/state') {
      if (!panelUp) return res.writeHead(502, { 'content-type': 'text/html' }).end('<h1>Bad gateway</h1>');
      return res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ needsSetup: false, user: null }));
    }
    if (req.url?.startsWith('/hooks/')) {
      hooks.push({ path: req.url, body: JSON.parse(raw), headers: req.headers });
      if (req.url === '/hooks/broken') return res.writeHead(500).end('boom');
      return res.writeHead(req.url.startsWith('/hooks/discord') ? 204 : 200).end();
    }
    if (req.url === `/bot${TOKEN}/sendMessage`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (tgFails > 0) {
        tgFails--;
        return res.end(JSON.stringify({ ok: false, description: 'Too Many Requests' }));
      }
      sent.push(JSON.parse(raw));
      return res.end(JSON.stringify({ ok: true, result: {} }));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
});
after(() => srv.close());

const settings = (over: object = {}) => ({
  channels: [{ id: 1, type: 'telegram', name: 'Telegram', token: TOKEN, chatId: '4242', events: ['servers', 'down'] }],
  enabled: true,
  mainName: 'panel.example.com',
  panelUrl: 'https://panel.example.com',
  self: 'node-2',
  ...over,
});

async function setup(over: object = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-watch-'));
  process.env.HANGAR_NODE_TOKEN = 'hgn_test';
  // The fake webhooks are on this machine.
  process.env.HANGAR_NOTIFY_ALLOW_PRIVATE = '127.0.0.1';
  reloadAgentConfig();
  await writeAlertSettings(settings(over), dir);
  return dir;
}

test('alert settings: only on a joined server, validated, stored with mode 600', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-watch-'));
  delete process.env.HANGAR_NODE_TOKEN;
  reloadAgentConfig();
  await assert.rejects(writeAlertSettings(settings(), dir), /only joined servers/);
  process.env.HANGAR_NODE_TOKEN = 'hgn_test';
  reloadAgentConfig();
  await assert.rejects(
    writeAlertSettings(settings({ channels: [{ type: 'telegram', token: 'nope', chatId: '1' }] }), dir),
    /invalid telegram/,
  );
  await assert.rejects(
    writeAlertSettings(settings({ channels: [{ type: 'webhook', url: 'ftp://x' }] }), dir),
    /invalid webhook/,
  );
  await assert.rejects(
    writeAlertSettings(settings({ channels: [{ type: 'ntfy', server: 'https://ntfy.sh', topic: 'bad topic!' }] }), dir),
    /invalid ntfy/,
  );
  await assert.rejects(
    writeAlertSettings(settings({ channels: [{ type: 'email', to: ['a@b.co'] }] }), dir),
    /invalid channel type/,
  );
  await writeAlertSettings(settings(), dir);
  const file = path.join(dir, 'alerts.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).channels[0].chatId, '4242');
  // A panel before channels: one Telegram chat and one webhook.
  await writeAlertSettings(
    {
      telegram: { token: TOKEN, chatId: '7' },
      webhook: { url: 'https://example.com/h' },
      enabled: true,
      panelUrl: 'https://panel.example.com',
    },
    dir,
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(file, 'utf8')).channels.map((c: { type: string; events: string[] }) => [
      c.type,
      c.events.join(','),
    ]),
    [
      ['telegram', 'servers,down'],
      ['webhook', 'servers,down'],
    ],
  );
});

test('every channel type gets the outage; a failing channel does not stop the others', async () => {
  const dir = await setup({
    channels: [
      { id: 1, type: 'telegram', name: 'TG', token: TOKEN, chatId: '4242', events: ['servers'] },
      { id: 2, type: 'discord', name: 'Discord', url: `${base}/hooks/discord/api/webhooks/1/abc`, events: ['servers'] },
      { id: 3, type: 'slack', name: 'Slack', url: `${base}/hooks/slack`, events: ['servers', 'down'] },
      {
        id: 4,
        type: 'ntfy',
        name: 'ntfy',
        server: `${base}/hooks/ntfy`,
        topic: 'hangar-alerts',
        token: 'tk_abc',
        events: ['servers'],
      },
      {
        id: 5,
        type: 'webhook',
        name: 'Hook',
        url: `${base}/hooks/json`,
        secret: 'sign-me-please',
        events: ['servers'],
      },
      { id: 6, type: 'webhook', name: 'Broken', url: `${base}/hooks/broken`, events: ['servers'] },
      { id: 7, type: 'webhook', name: 'Only down', url: `${base}/hooks/down-only`, events: ['down'] },
    ],
  });
  sent.length = 0;
  hooks.length = 0;
  panelUp = false;
  tgFails = 0;
  const w = startPanelWatch({
    linked: () => false,
    panelUrl: base,
    dir,
    everyMs: 3600_000,
    downAfterMs: 0,
    telegramApi: base,
  });
  for (let i = 0; i < 3; i++) await w.tick();
  assert.equal(sent.length, 1);
  const by = (p: string) => hooks.find((h) => h.path.startsWith(p))!;
  const discord = by('/hooks/discord').body;
  assert.equal(discord.embeds[0].title, '🔴 The main server is unreachable');
  assert.equal(discord.embeds[0].color, 0xe5484d);
  assert.match(discord.embeds[0].description, /panel\.example\.com/);
  assert.match(discord.embeds[0].footer.text, /node-2/);
  assert.deepEqual(discord.allowed_mentions, { parse: [] });
  const slack = by('/hooks/slack').body;
  assert.match(slack.text, /The main server is unreachable/);
  assert.equal(slack.attachments[0].color, '#e5484d');
  assert.match(slack.attachments[0].blocks[0].text.text, /^\*🔴 The main server is unreachable\*/);
  const ntfy = by('/hooks/ntfy');
  assert.equal(ntfy.path, '/hooks/ntfy/');
  assert.equal(ntfy.headers.authorization, 'Bearer tk_abc');
  assert.equal(ntfy.body.topic, 'hangar-alerts');
  assert.equal(ntfy.body.priority, 5);
  assert.deepEqual(ntfy.body.tags, ['rotating_light', 'servers']);
  const hook = by('/hooks/json');
  assert.equal(hook.body.event, 'servers');
  assert.equal(hook.body.severity, 'critical');
  assert.equal(hook.body.server, 'node-2');
  assert.match(hook.body.text, /The main server is unreachable/);
  const ts = String(hook.headers['x-hangar-timestamp']);
  const sig = crypto
    .createHmac('sha256', 'sign-me-please')
    .update(`${ts}.${JSON.stringify(hook.body)}`)
    .digest('hex');
  assert.equal(hook.headers['x-hangar-signature'], `sha256=${sig}`);
  assert.ok(by('/hooks/broken'), 'the broken one was tried');
  assert.equal(
    hooks.some((h) => h.path === '/hooks/down-only'),
    false,
    'a channel without "servers" is left out',
  );
  // Recorded as sent (the broken channel does not make it retry).
  await w.tick();
  assert.equal(sent.length, 1);
  panelUp = true;
  await w.tick();
  assert.match(by('/hooks/discord').body.embeds[0].title, /The main server/);
  assert.equal(hooks.filter((h) => h.path.startsWith('/hooks/discord')).length, 2);
  assert.match(hooks.filter((h) => h.path.startsWith('/hooks/discord'))[1].body.embeds[0].title, /reachable again/);
  w.stop();
});

test('panelAnswers: JSON from /api/state only', async () => {
  panelUp = true;
  assert.equal(await panelAnswers(base), true);
  panelUp = false;
  assert.equal(await panelAnswers(base), false);
  assert.equal(await panelAnswers('http://127.0.0.1:9', 2_000), false);
  panelUp = true;
});

test('one alert per outage, survives a restart, one message when back', async () => {
  const dir = await setup();
  sent.length = 0;
  const opts = {
    linked: () => false,
    panelUrl: base,
    dir,
    everyMs: 3600_000,
    downAfterMs: 150,
    remindMs: 3600_000,
    telegramApi: base,
  };
  let w = startPanelWatch(opts);
  panelUp = true;
  await w.tick();
  assert.equal(sent.length, 0);

  // A short blip (two failed checks) is not an outage.
  panelUp = false;
  await w.tick();
  await w.tick();
  panelUp = true;
  await w.tick();
  await sleep(200);
  panelUp = false;
  await w.tick();
  await w.tick();
  assert.equal(sent.length, 0, 'blip');

  // Down long enough: one alert.
  await sleep(200);
  await w.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, '4242');
  assert.match(sent[0].text, /The main server is unreachable/);
  assert.match(sent[0].text, /panel\.example\.com/);
  assert.match(sent[0].text, /node-2/);
  await w.tick();
  await w.tick();
  assert.equal(sent.length, 1, 'not repeated');

  // This agent restarts during the outage: still no second alert.
  w.stop();
  w = startPanelWatch(opts);
  for (let i = 0; i < 4; i++) await w.tick();
  await sleep(200);
  await w.tick();
  assert.equal(sent.length, 1, 'not repeated after a restart');

  // Back: one recovery message with the outage length.
  panelUp = true;
  await w.tick();
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /reachable again/);
  assert.match(sent[1].text, /the outage lasted about 1 min/);
  await w.tick();
  assert.equal(sent.length, 2);
  assert.equal(fs.existsSync(path.join(dir, 'alerts-state.json')), false);
  w.stop();
});

test('the WebSocket being up means the panel is up', async () => {
  const dir = await setup();
  sent.length = 0;
  panelUp = false;
  const w = startPanelWatch({
    linked: () => true,
    panelUrl: base,
    dir,
    everyMs: 3600_000,
    downAfterMs: 0,
    telegramApi: base,
  });
  for (let i = 0; i < 5; i++) await w.tick();
  assert.equal(sent.length, 0);
  w.stop();
  panelUp = true;
});

test('a reminder after remindMs; a failed send is retried; disabled sends nothing', async () => {
  let dir = await setup();
  sent.length = 0;
  panelUp = false;
  tgFails = 1;
  let w = startPanelWatch({
    linked: () => false,
    panelUrl: base,
    dir,
    everyMs: 3600_000,
    downAfterMs: 0,
    remindMs: 100,
    telegramApi: base,
  });
  for (let i = 0; i < 3; i++) await w.tick();
  assert.equal(sent.length, 0, 'Telegram refused the first try');
  await w.tick();
  assert.equal(sent.length, 1);
  await sleep(150);
  await w.tick();
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /still unreachable/);
  w.stop();

  dir = await setup({ enabled: false });
  sent.length = 0;
  w = startPanelWatch({
    linked: () => false,
    panelUrl: base,
    dir,
    everyMs: 3600_000,
    downAfterMs: 0,
    telegramApi: base,
  });
  for (let i = 0; i < 5; i++) await w.tick();
  panelUp = true;
  await w.tick();
  assert.equal(sent.length, 0);
  w.stop();
});

test('duration', () => {
  assert.equal(duration(30_000), '1 min');
  assert.equal(duration(14 * 60_000), '14 min');
  assert.equal(duration(125 * 60_000), '2 h 5 min');
  assert.equal(duration(72 * 3600_000), '3 days');
});
