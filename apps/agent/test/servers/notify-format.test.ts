import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  discordPayload,
  emailContent,
  fromHtml,
  htmlToMarkdown,
  htmlToText,
  ntfyPayload,
  parseAllow,
  plainText,
  privateIp,
  resolveProblem,
  scrubMessage,
  slackPayload,
  telegramHtml,
  urlProblem,
  webhookPayload,
  type Message,
} from '../../src/servers/notify-format.ts';

const legacy = `❌ <b>Shop &amp; Co</b> deploy #12 failed\nnpm ERR! &lt;script&gt; missing\n<code>a_b*c</code>\nhttps://panel.example.com/apps/shop`;

test('fromHtml: title, severity, link and body from the older Telegram HTML', () => {
  const m = fromHtml(legacy, { event: 'deploy_failed' });
  assert.equal(m.title, 'Shop & Co deploy #12 failed');
  assert.equal(m.icon, '❌');
  assert.equal(m.severity, 'critical');
  assert.equal(m.link, 'https://panel.example.com/apps/shop');
  assert.equal(m.text, 'npm ERR! <script> missing\na_b*c');
  // Telegram gets the original as it is.
  assert.equal(telegramHtml(m), legacy);
  assert.equal(fromHtml('🟢 <b>x</b> recovered').severity, 'ok');
  assert.equal(fromHtml('⚠️ Disk dolu').severity, 'warn');
  assert.equal(fromHtml('📋 <b>Weekly report</b>').severity, 'info');
  assert.equal(fromHtml('just text').title, 'just text');
});

test('markdown: Discord escapes markdown, Slack escapes <>&, code stays code', () => {
  const m = fromHtml(legacy);
  const d = htmlToMarkdown(m.htmlBody!, 'discord');
  assert.equal(d, 'npm ERR! <script> missing\n`a_b*c`');
  assert.equal(htmlToMarkdown('<b>a*b</b> @everyone', 'discord'), '**a\\*b** @everyone');
  assert.equal(
    htmlToMarkdown('<b>x</b> &lt;!channel&gt; <a href="https://e.com">l</a>', 'slack'),
    '*x* &lt;!channel&gt; <https://e.com|l>',
  );
  assert.equal(htmlToMarkdown('<a href="javascript:alert(1)">x</a>', 'discord'), 'x');
  assert.equal(htmlToText('a<br>b &amp; c'), 'a\nb & c');
});

const structured: Message = {
  title: 'Server unreachable: node-2 <b>',
  text: 'Line 1\nLine 2 & more',
  severity: 'critical',
  link: 'https://panel.example.com/settings/servers',
  fields: [{ name: 'IP', value: '198.51.100.9' }],
  event: 'servers',
};

test('per type rendering of a structured message', () => {
  const tg = telegramHtml(structured);
  assert.equal(
    tg,
    '🔴 <b>Server unreachable: node-2 &lt;b&gt;</b>\nLine 1\nLine 2 &amp; more\nIP: <b>198.51.100.9</b>\nhttps://panel.example.com/settings/servers',
  );
  const d = discordPayload(structured, 'panel.example.com').embeds[0];
  assert.equal(d.title, '🔴 Server unreachable: node-2 <b>');
  assert.equal(d.url, structured.link);
  assert.deepEqual(d.fields, [{ name: 'IP', value: '198.51.100.9', inline: true }]);
  const s = slackPayload(structured, 'panel.example.com');
  assert.match((s.attachments[0].blocks[0] as any).text.text, /node-2 &lt;b&gt;/);
  assert.match(
    JSON.stringify(s.attachments[0].blocks.at(-1)),
    /<https:\/\/panel\.example\.com\/settings\/servers\|Open in panel>/,
  );
  const n = ntfyPayload({ ...structured, severity: 'warn' }, 'alerts');
  assert.equal(n.priority, 4);
  assert.equal(n.click, structured.link);
  assert.match(n.message, /IP: 198\.51\.100\.9/);
  const w = webhookPayload(structured, 'https://panel.example.com');
  assert.equal(w.source, 'hangar');
  assert.equal(w.title, structured.title);
  assert.equal(w.body, 'Line 1\nLine 2 & more\nIP: 198.51.100.9');
  assert.equal(w.text, plainText(structured));
  const e = emailContent(structured, 'https://panel.example.com');
  assert.equal(e.subject, 'Hangar: Server unreachable: node-2 <b>');
  assert.match(e.html, /node-2 &lt;b&gt;/);
  assert.match(e.html, /Line 1<br>Line 2 &amp; more/);
  assert.match(e.text, /IP: 198\.51\.100\.9/);
});

test('e-mail from HTML keeps only safe tags', () => {
  const m = fromHtml(
    '⚠️ <b>x</b>\n<b>bold</b> <img src=x onerror=alert(1)> <a href="javascript:x">j</a> <a href="https://ok.example/">ok</a>\n<pre>a\nb</pre>',
  );
  const { html } = emailContent(m, 'https://panel.example.com');
  assert.doesNotMatch(html, /<img|onerror|javascript:/);
  assert.match(html, /<b>bold<\/b>/);
  assert.match(html, /<a href="https:\/\/ok\.example\/">ok<\/a>/);
  assert.match(html, /<pre[^>]*>a\nb<\/pre>/);
});

test('addresses: https only, no local or private targets unless allowed', async () => {
  const none = parseAllow('');
  assert.equal(urlProblem('https://discord.com/api/webhooks/1/x', none), null);
  assert.match(urlProblem('http://example.com/x', none)!, /https/);
  for (const u of [
    'https://localhost/x',
    'https://127.0.0.1/x',
    'https://10.1.2.3/',
    'https://192.168.1.10/',
    'https://169.254.169.254/latest',
    'https://[::1]/',
    'https://n8n.local/',
    'https://intranet/',
    'https://[fd00::1]/',
  ])
    assert.ok(urlProblem(u, none), u);
  const some = parseAllow('127.0.0.1, n8n.local');
  assert.equal(urlProblem('http://127.0.0.1:9000/hook', some), null);
  assert.equal(urlProblem('https://n8n.local/hook', some), null);
  assert.ok(urlProblem('https://10.0.0.1/', some));
  assert.equal(urlProblem('http://10.0.0.1/', parseAllow('true')), null);
  assert.equal(privateIp('100.64.0.1'), true);
  assert.equal(privateIp('8.8.8.8'), false);
  assert.equal(privateIp('::ffff:127.0.0.1'), true);
  // A name that resolves to a private address.
  assert.match(
    (await resolveProblem('https://localhost.localdomain.invalid/', none)) ?? '',
    /could not be resolved|private/,
  );
});

test('a notification leaves without the secrets it quotes', () => {
  const m = scrubMessage({
    title: 'Restore of shop done',
    text: 'db log: password=SYNTH-1 and token hgr_abcdefgh12345678',
    html: '<b>x</b> api_key: SYNTH-2',
    code: ['DB_PASSWORD=SYNTH-3'],
    fields: [{ name: 'note', value: '"secret": "SYNTH-4"' }],
    link: 'https://panel.example.com/projects/shop',
  });
  assert.doesNotMatch(JSON.stringify(m), /SYNTH-|hgr_abcdefgh/);
  assert.equal(m.link, 'https://panel.example.com/projects/shop');
  assert.equal(m.title, 'Restore of shop done');
});

test('an e-mail leaves without the secrets it quotes (subject, text and HTML)', () => {
  // A failed job's notification quotes its output (core jobs.ts).
  const raw = {
    title: 'Job nightly failed: password=SYNTH-MAIL-1',
    text: 'output:\nDATABASE_URL=postgres://u:SYNTH-MAIL-2@db/x\nAPI_KEY=SYNTH-MAIL-3',
    code: ['JWT_SECRET=SYNTH-MAIL-4'],
    fields: [{ name: 'error', value: 'Bearer SYNTHMAIL5abcdefgh' }],
    link: 'https://panel.example.com/apps/web',
  };
  for (const m of [raw, { ...raw, text: undefined, htmlBody: '<p>token=SYNTH-MAIL-6</p>' }]) {
    const e = emailContent(m, 'https://panel.example.com');
    assert.doesNotMatch(JSON.stringify(e), /SYNTH-?MAIL/);
    assert.match(e.html, /panel\.example\.com\/apps\/web/);
  }
});
