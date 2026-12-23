// Notification messages and how each channel type gets them. One small
// structured message (title, body, severity, link, fields) is rendered per
// channel: Telegram HTML, a Discord embed, Slack blocks, an ntfy push, an
// e-mail (HTML + plain text) or a JSON webhook.
//
// Shared by the core (apps/server/src/monitoring/notify.ts) and by joined servers,
// which send the "main server is down" alerts on their own (watch.ts). Only
// node built-ins and the dependency-free net-guard.ts and log.ts here.

import crypto from 'node:crypto';
import { scrub } from '../lib/log.ts';
import {
  BlockedUrlError,
  checkUrl,
  guardedFetch,
  isBlockedIp,
  parseAllow,
  resolveChecked,
  type Allow,
} from '../lib/net-guard.ts';

export type Severity = 'info' | 'ok' | 'warn' | 'critical';
export type Field = { name: string; value: string };
export type Message = {
  title: string;
  /** Plain text body (newlines kept). */
  text?: string;
  severity?: Severity;
  /** Emoji before the title (one by severity when missing). */
  icon?: string;
  link?: string;
  fields?: Field[];
  /** Preformatted lines (log samples). */
  code?: string[];
  /** Telegram HTML of the whole message (older call sites): Telegram gets it as it is. */
  html?: string;
  /** The same HTML without the title line and the link: the rich body for Discord, Slack and e-mail. */
  htmlBody?: string;
  /** Category (deploy_failed, servers…), for the webhook. */
  event?: string;
  /** A joined server that sends the message itself. */
  server?: string;
  /** Text of the "open in panel" link/button (the sender's language); English by default. */
  openLabel?: string;
};

export const CHANNEL_TYPES = ['telegram', 'email', 'discord', 'slack', 'ntfy', 'webhook'] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

/** What a sender needs (secrets decrypted). E-mail is sent by the core only. */
export type Target =
  | { type: 'telegram'; token: string; chatId: string }
  | { type: 'discord'; url: string }
  | { type: 'slack'; url: string }
  | { type: 'ntfy'; server: string; topic: string; token?: string }
  | { type: 'webhook'; url: string; secret?: string };

export const TELEGRAM_TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,50}$/;
export const NTFY_TOPIC = /^[A-Za-z0-9_-]{1,64}$/;

// ---------------- text helpers ----------------

export const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const ENT: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' };
export const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== '#') return ENT[e.toLowerCase()] ?? m;
    const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
  });
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// Discord markdown: plain text stays plain (a ">" only quotes at a line start).
const mdEsc = (s: string) => s.replace(/([\\*_~`|])/g, '\\$1').replace(/^>/gm, '\\>');

type Tok = string | { tag: string; close: boolean; href?: string };
// Telegram's HTML subset: <b> <i> <u> <s> <code> <pre> <a href> (and <br>).
function tokens(html: string): Tok[] {
  const out: Tok[] = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m.index > last) out.push(decode(html.slice(last, m.index)));
    const t = m[2].toLowerCase();
    const href = /href\s*=\s*"([^"]*)"/i.exec(m[3])?.[1];
    out.push({
      tag: t === 'strong' ? 'b' : t === 'em' ? 'i' : t === 'ins' ? 'u' : t === 'strike' || t === 'del' ? 's' : t,
      close: m[1] === '/',
      href: href ? decode(href) : undefined,
    });
    last = re.lastIndex;
  }
  if (last < html.length) out.push(decode(html.slice(last)));
  return out;
}

export function htmlToText(html: string) {
  return tokens(html)
    .map((t) => (typeof t === 'string' ? t : t.tag === 'br' ? '\n' : ''))
    .join('');
}

const safeHref = (h?: string) => (h && /^https?:\/\/\S+$/i.test(h) ? h : null);

/** Telegram HTML → Discord or Slack markdown (text escaped for the target). */
export function htmlToMarkdown(html: string, flavor: 'discord' | 'slack') {
  const textEsc = flavor === 'slack' ? esc : mdEsc;
  const codeEsc = flavor === 'slack' ? esc : (s: string) => s.replace(/`/g, 'ˋ');
  const bold = flavor === 'slack' ? '*' : '**';
  let inCode = 0;
  let href: string | null = null;
  let linkText = '';
  let out = '';
  for (const t of tokens(html)) {
    if (typeof t === 'string') {
      const s = inCode ? codeEsc(t) : textEsc(t);
      if (href !== null) linkText += s;
      else out += s;
      continue;
    }
    const mark = { b: bold, i: '_', s: '~', code: '`', pre: '```' }[t.tag];
    if (t.tag === 'br') out += '\n';
    else if (t.tag === 'a') {
      if (!t.close) {
        href = safeHref(t.href) ?? '';
        linkText = '';
      } else if (href !== null) {
        out += !href ? linkText : flavor === 'slack' ? `<${href}|${linkText}>` : `[${linkText}](${href})`;
        href = null;
      }
    } else if (mark) {
      if (t.tag === 'code' || t.tag === 'pre') inCode += t.close ? -1 : 1;
      out += t.tag === 'pre' ? (t.close ? '\n```' : '```\n') : mark;
    }
  }
  return out;
}

/** Telegram HTML → safe e-mail HTML (only the same few tags, no attributes but a checked href). */
export function htmlToEmail(html: string) {
  const keep = new Set(['b', 'i', 'u', 's', 'code', 'pre']);
  const links: boolean[] = [];
  let out = '';
  for (const t of tokens(html)) {
    if (typeof t === 'string') out += esc(t).replace(/\n/g, '<br>');
    else if (t.tag === 'br') out += '<br>';
    else if (keep.has(t.tag))
      out += t.close
        ? `</${t.tag}>`
        : t.tag === 'code' || t.tag === 'pre'
          ? `<${t.tag} style="font-family:ui-monospace,Menlo,monospace;font-size:12px;background:#f2f4f3;padding:1px 4px;border-radius:4px">`
          : `<${t.tag}>`;
    else if (t.tag === 'a') {
      if (t.close) out += links.pop() ? '</a>' : '';
      else {
        const h = safeHref(t.href);
        links.push(!!h);
        if (h) out += `<a href="${esc(h).replace(/"/g, '&quot;')}">`;
      }
    }
  }
  out += '</a>'.repeat(links.filter(Boolean).length);
  // <pre> keeps its own newlines.
  return out.replace(
    /<pre([^>]*)>([\s\S]*?)<\/pre>/g,
    (_m, a: string, body: string) => `<pre${a}>${body.replace(/<br>/g, '\n')}</pre>`,
  );
}

// The class lists the emoji joiners (variation selector, ZWJ, keycap) on purpose.
// eslint-disable-next-line no-misleading-character-class
const LEAD = /^\s*((?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u{FE0F}\u{200D}\u{20E3}])+)\s*/u;
const SEVERITY_BY_ICON: [RegExp, Severity][] = [
  [/[🔴❌⛔🔥📛]/u, 'critical'],
  [/[⚠🟠🔐🔑]/u, 'warn'],
  [/[🟢✅💾🚀]/u, 'ok'],
];
const ICON: Record<Severity, string> = { critical: '🔴', warn: '⚠️', ok: '🟢', info: '🔔' };

/**
 * A message from the Telegram HTML the older call sites build: the first
 * line is the title (its leading emoji gives the severity), a last line
 * that is only an address becomes the link, the rest is the body.
 */
export function fromHtml(html: string, extra: Partial<Message> = {}): Message {
  const lines = html.split('\n');
  const first = htmlToText(lines[0]).trim();
  const lead = LEAD.exec(first);
  const icon = lead?.[1];
  let title = (lead ? first.slice(lead[0].length) : first).trim() || 'Hangar';
  let body = lines.slice(1);
  let link: string | undefined;
  const lastText = body.length ? htmlToText(body[body.length - 1]).trim() : '';
  if (/^https?:\/\/\S+$/.test(lastText)) {
    link = lastText;
    body = body.slice(0, -1);
  }
  while (body.length && !body[body.length - 1].trim()) body.pop();
  // A one-line message keeps its whole line as the body too when the title is long.
  if (title.length > 120) {
    body = [lines[0].replace(LEAD, ''), ...body];
    title = `${title.slice(0, 117).replace(/\s+\S*$/, '')}…`;
  }
  const htmlBody = body.join('\n');
  const severity = icon ? (SEVERITY_BY_ICON.find(([re]) => re.test(icon))?.[1] ?? 'info') : 'info';
  return { title, icon, severity, link, html, htmlBody, text: htmlToText(htmlBody).trim(), ...extra };
}

const icon = (m: Message) => m.icon ?? ICON[m.severity ?? 'info'];
const byLine = (m: Message) => (m.server ? `Sent by the server ${m.server}.` : '');
const openLabel = (m: Message) => m.openLabel || 'Open in panel';

/** Everything as plain text (webhook "text", ntfy, e-mail text part). */
export function plainText(m: Message, withTitle = true) {
  const parts: string[] = [];
  if (withTitle) parts.push(`${icon(m)} ${m.title}`);
  if (m.text) parts.push(m.text);
  if (m.fields?.length) parts.push(m.fields.map((f) => `${f.name}: ${f.value}`).join('\n'));
  if (m.code?.length) parts.push(m.code.join('\n'));
  if (m.link) parts.push(m.link);
  if (m.server) parts.push(byLine(m));
  return parts.join('\n');
}

export function telegramHtml(m: Message) {
  if (m.html) return m.server ? `${m.html}\n<i>${esc(byLine(m))}</i>` : m.html;
  const out = [`${icon(m)} <b>${esc(m.title)}</b>`];
  if (m.text) out.push(esc(m.text));
  for (const f of m.fields ?? []) out.push(`${esc(f.name)}: <b>${esc(f.value)}</b>`);
  for (const c of m.code ?? []) out.push(`<code>${esc(c)}</code>`);
  if (m.link) out.push(esc(m.link));
  if (m.server) out.push(`<i>${esc(byLine(m))}</i>`);
  const html = out.join('\n');
  return html.length <= 4096 ? html : esc(cut(plainText(m), 4000));
}

const COLOR: Record<Severity, number> = { critical: 0xe5484d, warn: 0xf5a524, ok: 0x30a46c, info: 0x3e9fe0 };
const HEX = (n: number) => `#${n.toString(16).padStart(6, '0')}`;

function markdownBody(m: Message, flavor: 'discord' | 'slack') {
  const e = flavor === 'slack' ? esc : mdEsc;
  const parts: string[] = [];
  if (m.htmlBody !== undefined) {
    if (m.htmlBody.trim()) parts.push(htmlToMarkdown(m.htmlBody, flavor).trim());
  } else if (m.text) parts.push(e(m.text));
  if (m.code?.length)
    parts.push(m.code.map((c) => `\`${flavor === 'slack' ? esc(c) : c.replace(/`/g, 'ˋ')}\``).join('\n'));
  return parts.join('\n');
}

export function discordPayload(m: Message, panelHost: string) {
  const desc = markdownBody(m, 'discord');
  return {
    username: 'Hangar',
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: cut(`${icon(m)} ${m.title}`, 256),
        ...(desc ? { description: cut(desc, 4000) } : {}),
        ...(m.link && safeHref(m.link) ? { url: m.link } : {}),
        color: COLOR[m.severity ?? 'info'],
        ...(m.fields?.length
          ? {
              fields: m.fields.slice(0, 25).map((f) => ({
                name: cut(f.name, 256),
                value: cut(f.value, 1024) || '-',
                inline: f.value.length <= 40,
              })),
            }
          : {}),
        footer: { text: cut(m.server ? `${m.server} · ${panelHost}` : panelHost, 2048) },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

export function slackPayload(m: Message, panelHost: string) {
  const body = markdownBody(m, 'slack');
  const blocks: unknown[] = [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: cut(`*${esc(`${icon(m)} ${m.title}`)}*${body ? `\n${body}` : ''}`, 3000) },
    },
  ];
  if (m.fields?.length)
    blocks.push({
      type: 'section',
      fields: m.fields
        .slice(0, 10)
        .map((f) => ({ type: 'mrkdwn', text: cut(`*${esc(f.name)}*\n${esc(f.value)}`, 2000) })),
    });
  const ctx = [
    m.link && safeHref(m.link) ? `<${m.link}|${esc(openLabel(m))}>` : '',
    esc(m.server ? `${m.server} · ${panelHost}` : panelHost),
  ]
    .filter(Boolean)
    .join(' · ');
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: ctx }] });
  return {
    text: cut(`${icon(m)} ${m.title}`, 300),
    attachments: [{ color: HEX(COLOR[m.severity ?? 'info']), blocks }],
  };
}

const NTFY_PRIORITY: Record<Severity, number> = { critical: 5, warn: 4, ok: 3, info: 3 };
const NTFY_TAG: Record<Severity, string> = {
  critical: 'rotating_light',
  warn: 'warning',
  ok: 'white_check_mark',
  info: 'information_source',
};
export function ntfyPayload(m: Message, topic: string) {
  return {
    topic,
    title: cut(m.title, 250),
    message: cut(plainText(m, false) || m.title, 4000),
    priority: NTFY_PRIORITY[m.severity ?? 'info'],
    tags: [NTFY_TAG[m.severity ?? 'info'], ...(m.event ? [m.event] : [])],
    ...(m.link && safeHref(m.link) ? { click: m.link } : {}),
  };
}

export function webhookPayload(m: Message, panelUrl: string) {
  return {
    source: 'hangar',
    panel: panelUrl,
    event: m.event ?? null,
    severity: m.severity ?? 'info',
    title: m.title,
    body: plainText({ ...m, link: undefined, server: undefined }, false),
    link: m.link ?? null,
    fields: m.fields ?? [],
    ...(m.server ? { server: m.server } : {}),
    // The whole message as one text (what this webhook always carried).
    text: plainText(m),
    at: new Date().toISOString(),
  };
}

export function emailContent(raw: Message, panelUrl: string, org = 'Hangar') {
  // Mail leaves Hangar like every other channel: cleaned first (scrubMessage).
  const m = scrubMessage(raw);
  const color = HEX(COLOR[m.severity ?? 'info']);
  const body = m.htmlBody !== undefined ? htmlToEmail(m.htmlBody) : esc(m.text ?? '').replace(/\n/g, '<br>');
  const fields = m.fields?.length
    ? `<table style="border-collapse:collapse;margin:12px 0;font-size:14px">${m.fields
        .map(
          (f) =>
            `<tr><td style="padding:3px 16px 3px 0;color:#6b716e;vertical-align:top">${esc(f.name)}</td><td style="padding:3px 0;font-weight:600">${esc(f.value)}</td></tr>`,
        )
        .join('')}</table>`
    : '';
  const code = m.code?.length
    ? `<pre style="font-family:ui-monospace,Menlo,monospace;font-size:12px;background:#f2f4f3;padding:10px;border-radius:8px;white-space:pre-wrap">${esc(m.code.join('\n'))}</pre>`
    : '';
  const link =
    m.link && safeHref(m.link)
      ? `<p style="margin:18px 0 0"><a href="${esc(m.link).replace(/"/g, '&quot;')}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:8px 16px;border-radius:999px;font-size:14px">${esc(openLabel(m))}</a></p>`
      : '';
  const html = `<!doctype html><html><body style="margin:0;background:#f6f7f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1b1d1c">
<div style="max-width:560px;margin:24px auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e3e6e4">
<div style="height:4px;background:${color}"></div>
<div style="padding:20px 24px">
<div style="font-size:17px;font-weight:600;margin:0 0 10px">${esc(`${icon(m)} ${m.title}`)}</div>
<div style="font-size:14px;line-height:1.55">${body}</div>${fields}${code}${link}
</div>
<div style="padding:12px 24px;border-top:1px solid #eef0ef;font-size:12px;color:#8a908c">${esc(org)} · <a href="${esc(panelUrl).replace(/"/g, '&quot;')}" style="color:#8a908c">${esc(panelUrl.replace(/^https?:\/\//, ''))}</a></div>
</div></body></html>`;
  return { subject: cut(`${org}: ${m.title}`, 150), text: `${plainText(m)}\n\n${panelUrl}`, html };
}

// ---------------- where a webhook may point ----------------

// The checks themselves are net-guard.ts (shared with hangar_check_url and
// the uptime monitors); these give the reasons in English (last_error, logs).

/** HANGAR_NOTIFY_ALLOW_PRIVATE: "true" (any) or a comma list of hosts that may be local/private. */
export { parseAllow, type Allow };
export const privateIp = isBlockedIp;

function reasonText(e: unknown, host: string): string {
  const reason = e instanceof BlockedUrlError ? e.reason : '';
  if (reason === 'invalid' || reason === 'scheme') return 'Invalid address.';
  if (reason === 'https') return 'The address must start with https://.';
  if (reason === 'credentials') return 'The address must not contain a user name or password.';
  if (reason === 'port') return 'This port cannot be used (80, 443 or 1024 and above).';
  if (reason === 'dns') return `${host} could not be resolved.`;
  if (reason === 'private') return `${host} resolves to a private network address; the notification was not sent.`;
  return 'Notifications are not sent to local or private network addresses (HANGAR_NOTIFY_ALLOW_PRIVATE can allow them).';
}
const hostOf = (raw: string) => {
  try {
    return new URL(raw).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
};

/** A problem with a notification address, in English, or null. */
export function urlProblem(raw: string, allow: Allow): string | null {
  try {
    checkUrl(raw, { allow, requireHttps: true });
    return null;
  } catch (e) {
    return reasonText(e, hostOf(raw));
  }
}

/** The same, after resolving the name (a public name that points inside is refused too). */
export async function resolveProblem(raw: string, allow: Allow): Promise<string | null> {
  try {
    await resolveChecked(checkUrl(raw, { allow, requireHttps: true }), { allow });
    return null;
  } catch (e) {
    return reasonText(e, hostOf(raw));
  }
}

// ---------------- sending ----------------

export type SendContext = {
  panelUrl: string;
  telegramApi?: string;
  timeoutMs?: number;
  /** Hosts that may be local/private (HANGAR_NOTIFY_ALLOW_PRIVATE); every other address must be public. */
  allow?: Allow;
};

function friendly(e: unknown, timeoutMs: number) {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError')
    return new Error(`Timed out (${Math.round(timeoutMs / 1000)} s)`);
  if (err?.cause?.code) return new Error(`Could not connect (${err.cause.code})`);
  return err instanceof Error ? err : new Error(String(e));
}

// Every address is checked and pinned (net-guard.ts), at send time too: a
// name can point somewhere else than when the channel was saved. http:// is
// not refused here (older channels), only at save time (urlProblem).
async function post(url: string, body: string, headers: Record<string, string>, ctx: SendContext) {
  const timeoutMs = ctx.timeoutMs ?? 15_000;
  let res: Response;
  try {
    ({ res } = await guardedFetch(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Hangar', ...headers },
        body,
        timeoutMs,
        maxBytes: 64_000,
      },
      { allow: ctx.allow },
    ));
  } catch (e) {
    if (e instanceof BlockedUrlError) throw new Error(reasonText(e, hostOf(url)));
    throw friendly(e, timeoutMs);
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    let detail = text.slice(0, 200);
    try {
      const j = JSON.parse(text) as { message?: string; description?: string; error?: string };
      detail = j.message ?? j.description ?? j.error ?? detail;
    } catch {}
    throw new Error(`HTTP ${res.status}${detail ? `: ${detail.replace(/\s+/g, ' ').trim()}` : ''}`);
  }
  return text;
}

export async function telegramCall<T = unknown>(
  api: string,
  token: string,
  method: string,
  body?: unknown,
  timeoutMs = 15_000,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${api}/bot${token}/${method}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw friendly(e, timeoutMs);
  }
  const j = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  if (!j.ok) throw new Error(`Telegram: ${j.description ?? `HTTP ${res.status}`}`);
  return j.result as T;
}

/**
 * A notification can quote a status message or an agent's report, and it
 * leaves Hangar (chat, e-mail, webhooks): token-like strings and named
 * secrets go first (log.ts scrub). deliver and emailContent, the two ways
 * out, both start with it.
 */
export function scrubMessage(m: Message): Message {
  const s = (t: string | undefined) => (t === undefined ? t : scrub(t));
  return {
    ...m,
    title: scrub(m.title),
    text: s(m.text),
    html: s(m.html),
    htmlBody: s(m.htmlBody),
    code: m.code?.map(scrub),
    fields: m.fields?.map((f) => ({ name: f.name, value: scrub(f.value) })),
  };
}

/** Sends one message to one channel; throws with a short reason. */
export async function deliver(t: Target, raw: Message, ctx: SendContext): Promise<void> {
  const m = scrubMessage(raw);
  const host = (() => {
    try {
      return new URL(ctx.panelUrl).host;
    } catch {
      return 'Hangar';
    }
  })();
  switch (t.type) {
    case 'telegram':
      if (!t.chatId) throw new Error('The Telegram chat is not linked.');
      await telegramCall(
        ctx.telegramApi ?? 'https://api.telegram.org',
        t.token,
        'sendMessage',
        { chat_id: t.chatId, text: telegramHtml(m), parse_mode: 'HTML', disable_web_page_preview: true },
        ctx.timeoutMs,
      );
      return;
    case 'discord':
      await post(t.url, JSON.stringify(discordPayload(m, host)), {}, ctx);
      return;
    case 'slack':
      await post(t.url, JSON.stringify(slackPayload(m, host)), {}, ctx);
      return;
    case 'ntfy':
      await post(
        `${t.server.replace(/\/+$/, '')}/`,
        JSON.stringify(ntfyPayload(m, t.topic)),
        t.token ? { authorization: `Bearer ${t.token}` } : {},
        ctx,
      );
      return;
    case 'webhook': {
      const body = JSON.stringify(webhookPayload(m, ctx.panelUrl));
      const headers: Record<string, string> = {};
      if (t.secret) {
        const ts = String(Math.floor(Date.now() / 1000));
        headers['x-hangar-timestamp'] = ts;
        headers['x-hangar-signature'] =
          `sha256=${crypto.createHmac('sha256', t.secret).update(`${ts}.${body}`).digest('hex')}`;
      }
      await post(t.url, body, headers, ctx);
      return;
    }
  }
}
