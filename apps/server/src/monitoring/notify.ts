// Notifications: a list of channels (Telegram, e-mail, Discord, Slack, ntfy,
// a JSON webhook), each with the categories it receives. Kept in the
// notify_channels table; secrets (bot token, webhook URLs, access tokens,
// signing secret) encrypted, never sent back to the browser.
//
// Call sites send `notify(category, message, {key, everyMs})`: a structured
// Message (title, body, severity, link, fields) or, from the older call
// sites, Telegram HTML that fromHtml() turns into one. Each channel type
// renders it its own way (apps/agent/src/servers/notify-format.ts, shared with joined
// servers, which alert on their own when the main server is gone).
//
// Telegram setup: create a bot with @BotFather, paste its token, send any
// message to the bot, press "link" -> Hangar reads the chat id from getUpdates.

import fs from 'node:fs';
import path from 'node:path';
import { config } from '../lib/config.ts';
import { audit, db, kvGet, kvSet, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { notifyT } from '../lib/locale.ts';
import { decrypt, encrypt } from '../users/security.ts';
import { adminEmails, legacyNotifyOn, sendMail, smtpConfigured } from '../supabase/smtp.ts';
import {
  CHANNEL_TYPES,
  NTFY_TOPIC,
  TELEGRAM_TOKEN,
  deliver,
  emailContent,
  esc,
  fromHtml,
  parseAllow,
  telegramCall,
  urlProblem,
  type ChannelType,
  type Message,
  type Target,
} from '../../../agent/src/servers/notify-format.ts';
import { BlockedUrlError, checkUrl as guardUrl, resolveChecked } from '../../../agent/src/lib/net-guard.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { heldBack, inRehearsal } from '../backups/rehearsal.ts';

export { esc, type Message };

const LEGACY_FILE = path.join(config.dataDir, 'notify.json');
const TG = config.telegramApi;
// Webhook-type channels may not point at this machine or a private network
// (the core would become a way into it) unless the host is listed here.
const ALLOW = parseAllow(config.notifyAllowPrivate);
const TIMEOUT_MS = config.notifyTimeoutMs;

// Group ids are stable (the panel translates them: notify:groups.<id>, and
// notify:events.<key> for the labels); the labels here are the English ones.
export const GROUPS = ['server', 'deploy', 'backup', 'security', 'update', 'report'] as const;
export const GROUP_LABELS: Record<(typeof GROUPS)[number], string> = {
  server: 'Server',
  deploy: 'Deploy',
  backup: 'Backup',
  security: 'Security',
  update: 'Updates',
  report: 'Report',
};
export const EVENTS = {
  servers: { label: 'Server unreachable / reconnected', group: 'server', default: true },
  failover: { label: 'A server took over / failover needs attention', group: 'server', default: true },
  down: { label: 'Project / app down or recovered', group: 'server', default: true },
  resources: { label: 'Disk above 85% / RAM above 90%', group: 'server', default: true },
  certificate: { label: 'Certificate / address problem', group: 'server', default: true },
  deploy_failed: { label: 'Deploy failed', group: 'deploy', default: true },
  deploy_ok: { label: 'Deploy succeeded', group: 'deploy', default: false },
  job_failed: { label: 'Scheduled job failed / worker stopped', group: 'deploy', default: true },
  app_errors: { label: 'Error spike in an app or a Supabase API (5xx / logs)', group: 'deploy', default: true },
  backup_failed: { label: 'Backup, verification or restore drill failed', group: 'backup', default: true },
  backup_ok: { label: 'Backup, verification and drill summary (successful)', group: 'backup', default: false },
  security: { label: 'Many failed sign-ins to the panel', group: 'security', default: true },
  login_new: { label: 'Sign-in to the panel from a new device or network', group: 'security', default: true },
  quota: {
    label: 'A member reached their quota (resource count, memory, CPU, disk)',
    group: 'security',
    default: true,
  },
  upgrade: { label: 'Supabase version upgrade', group: 'update', default: true },
  hangar_update: { label: 'Hangar update available', group: 'update', default: true },
  app_updates: { label: "Updates to apps' base images (weekly)", group: 'update', default: true },
  weekly_report: { label: 'Weekly health report (Monday morning)', group: 'report', default: true },
} as const;
export type EventName = keyof typeof EVENTS;
const isEvent = (k: unknown): k is EventName => typeof k === 'string' && Object.hasOwn(EVENTS, k);

const TYPE_LABEL: Record<ChannelType, string> = {
  telegram: 'Telegram',
  email: 'Email',
  discord: 'Discord',
  slack: 'Slack',
  ntfy: 'ntfy',
  webhook: 'Webhook',
};

type Config = {
  botName?: string;
  chatId?: string;
  chatName?: string;
  to?: string[];
  admins?: boolean;
  hint?: string;
  server?: string;
  topic?: string;
  host?: string;
  /** Carried over from the old settings: its address is used as it was (no private-network check). */
  migrated?: boolean;
};
type Secrets = { token?: string; url?: string; secret?: string };
type Row = {
  id: number;
  type: ChannelType;
  name: string;
  config: string;
  secrets: string;
  events: string;
  enabled: number;
  created_at: string;
  last_ok_at: string | null;
  last_error: string;
  last_error_at: string | null;
};
export type Channel = {
  id: number;
  type: ChannelType;
  name: string;
  config: Config;
  secrets: Secrets;
  events: 'all' | EventName[];
  enabled: boolean;
  createdAt: string;
  lastOkAt: string | null;
  lastError: string;
  lastErrorAt: string | null;
};

// ---------------- storage ----------------

const changeHooks: (() => void)[] = [];
/** Called after every change of the channels. */
export function onNotifySettingsChange(fn: () => void) {
  changeHooks.push(fn);
}
const changed = () => {
  for (const fn of changeHooks) fn();
};

const parseEvents = (s: string): 'all' | EventName[] => {
  try {
    const v = JSON.parse(s);
    return v === 'all' ? 'all' : Array.isArray(v) ? v.filter(isEvent) : [];
  } catch {
    return [];
  }
};

function fromRow(r: Row): Channel {
  let secrets: Secrets = {};
  try {
    secrets = r.secrets ? (JSON.parse(decrypt(r.secrets)) as Secrets) : {};
  } catch {
    // A secret key that changed: the channel stays listed but cannot send.
  }
  return {
    id: r.id,
    type: r.type,
    name: r.name,
    config: JSON.parse(r.config || '{}') as Config,
    secrets,
    events: parseEvents(r.events),
    enabled: !!r.enabled,
    createdAt: r.created_at,
    lastOkAt: r.last_ok_at,
    lastError: r.last_error,
    lastErrorAt: r.last_error_at,
  };
}

function insert(c: {
  type: ChannelType;
  name: string;
  config: Config;
  secrets: Secrets;
  events: 'all' | EventName[];
  enabled: boolean;
}) {
  const r = db
    .prepare('INSERT INTO notify_channels (type, name, config, secrets, events, enabled) VALUES (?, ?, ?, ?, ?, ?)')
    .run(
      c.type,
      c.name,
      JSON.stringify(c.config),
      Object.keys(c.secrets).length ? encrypt(JSON.stringify(c.secrets)) : '',
      JSON.stringify(c.events),
      c.enabled ? 1 : 0,
    );
  return Number(r.lastInsertRowid);
}

const legacyEvents = (ev: Partial<Record<string, boolean>> | undefined) =>
  (Object.keys(EVENTS) as EventName[]).filter((k) => ev?.[k] ?? EVENTS[k].default);

/**
 * The settings before channels (notify.json: one Telegram bot + chat, one
 * webhook, one list of event switches; the SMTP page's "e-mail too" switch)
 * become channels with the same events, once. notify.json is left in place.
 */
let migrated = false;
function migrateLegacy() {
  if (migrated) return;
  migrated = true;
  if (kvGet('notify_channels_migrated')) return;
  type Legacy = {
    telegram?: { token: string; chatId?: string; botName?: string; chatName?: string };
    webhook?: { url: string };
    events?: Record<string, boolean>;
  };
  let s: Legacy = {};
  try {
    s = JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf8')) as Legacy;
  } catch {}
  const events = legacyEvents(s.events);
  db.exec('BEGIN');
  try {
    if (s.telegram?.token)
      insert({
        type: 'telegram',
        name: s.telegram.chatName ? `Telegram · ${s.telegram.chatName}`.slice(0, 60) : 'Telegram',
        config: {
          botName: s.telegram.botName ?? '',
          chatId: s.telegram.chatId ?? '',
          chatName: s.telegram.chatName ?? '',
        },
        secrets: { token: s.telegram.token },
        events,
        enabled: !!s.telegram.chatId,
      });
    if (s.webhook?.url) {
      let host = '';
      try {
        host = new URL(s.webhook.url).host;
      } catch {}
      insert({
        type: 'webhook',
        name: 'Webhook',
        config: { host, migrated: true },
        secrets: { url: s.webhook.url },
        events,
        enabled: true,
      });
    }
    if (legacyNotifyOn())
      insert({
        type: 'email',
        name: 'Email (admins)',
        config: { to: [], admins: true },
        secrets: {},
        events,
        enabled: true,
      });
    kvSet('notify_channels_migrated', new Date().toISOString());
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    migrated = false;
    log.error('notify', `notification settings migration: ${(e as Error).message}`);
  }
}

export function channels(): Channel[] {
  migrateLegacy();
  return (db.prepare('SELECT * FROM notify_channels ORDER BY id').all() as Row[]).map(fromRow);
}
function channel(id: number) {
  migrateLegacy();
  const r = db.prepare('SELECT * FROM notify_channels WHERE id = ?').get(id) as Row | undefined;
  if (!r) throw new HttpError(404, 'NOTIFY_CHANNEL_NOT_FOUND');
  return fromRow(r);
}

const subscribed = (c: Channel, event: EventName) => c.enabled && (c.events === 'all' || c.events.includes(event));

// ---------------- sending ----------------

function target(c: Channel): Target | null {
  switch (c.type) {
    case 'telegram':
      return c.secrets.token ? { type: 'telegram', token: c.secrets.token, chatId: c.config.chatId ?? '' } : null;
    case 'discord':
    case 'slack':
      return c.secrets.url ? { type: c.type, url: c.secrets.url } : null;
    case 'ntfy':
      return c.config.server && c.config.topic
        ? {
            type: 'ntfy',
            server: c.config.server,
            topic: c.config.topic,
            ...(c.secrets.token ? { token: c.secrets.token } : {}),
          }
        : null;
    case 'webhook':
      return c.secrets.url
        ? { type: 'webhook', url: c.secrets.url, ...(c.secrets.secret ? { secret: c.secrets.secret } : {}) }
        : null;
    default:
      return null;
  }
}

const recipients = (c: Channel) => [
  ...new Set([...(c.config.admins ? adminEmails() : []), ...(c.config.to ?? [])].map((x) => x.toLowerCase())),
];

async function sendTo(c: Channel, msg: Message): Promise<void> {
  const m: Message = { openLabel: notifyT('notify:openInPanel'), ...msg };
  if (c.type === 'email') {
    await sendMail(recipients(c), emailContent(m, config.panelUrl, config.orgName));
    return;
  }
  const t = target(c);
  if (!t) throw new Error('The channel is not fully set up.');
  // Every webhook address is checked and pinned when it is sent to (older,
  // migrated channels too): only public addresses or the ones in ALLOW.
  await deliver(t, m, { panelUrl: config.panelUrl, telegramApi: TG, timeoutMs: TIMEOUT_MS, allow: ALLOW });
}

function record(id: number, error: string | null) {
  if (!id) return;
  if (error === null)
    db.prepare(`UPDATE notify_channels SET last_ok_at = datetime('now'), last_error = '' WHERE id = ?`).run(id);
  else
    db.prepare(`UPDATE notify_channels SET last_error = ?, last_error_at = datetime('now') WHERE id = ?`).run(
      error.slice(0, 300),
      id,
    );
}

/** Sends to each channel on its own (one failing or slow channel never holds up the others); records the outcome. */
async function fanOut(list: Channel[], m: Message) {
  const results = await Promise.allSettled(
    list.map(async (c) => {
      try {
        await sendTo(c, m);
        record(c.id, null);
      } catch (e) {
        const msg = (e as Error).message;
        record(c.id, msg);
        log.error('notify', `notification to "${c.name}" (${c.type}) failed: ${msg}`);
        throw new Error(msg);
      }
    }),
  );
  return results.map((r, i) => ({
    channel: list[i],
    error: r.status === 'rejected' ? (r.reason as Error).message : null,
  }));
}

// Same key at most once per `everyMs` (no floods while something stays broken).
const lastSent = new Map<string, number>();

/** Is there an enabled channel for the category? (Skip costly checks otherwise.) */
export function wants(event: EventName) {
  return channels().some((c) => subscribed(c, event));
}

export function notify(event: EventName, msg: string | Message, opts: { key?: string; everyMs?: number } = {}) {
  if (inRehearsal()) return heldBack('notifications');
  let list: Channel[];
  try {
    list = channels().filter((c) => subscribed(c, event));
  } catch (e) {
    log.error('notify', `${(e as Error).message}`);
    return;
  }
  if (!list.length) return;
  const m: Message = typeof msg === 'string' ? fromHtml(msg, { event }) : { ...msg, event };
  const key = `${event}:${opts.key ?? (typeof msg === 'string' ? msg : `${m.title}\n${m.text ?? ''}`)}`;
  const now = Date.now();
  if (now - (lastSent.get(key) ?? 0) < (opts.everyMs ?? 30 * 60_000)) return;
  lastSent.set(key, now);
  void fanOut(list, m);
}

/** "Send now" (weekly report): to every enabled channel that takes the category. */
export async function sendNow(event: EventName, msg: string | Message) {
  if (inRehearsal()) throw new HttpError(409, 'REHEARSAL_ACTIVE');
  const list = channels().filter((c) => subscribed(c, event));
  if (!list.length) throw new HttpError(400, 'NOTIFY_NO_CHANNEL_FOR_EVENT', { event });
  const m: Message = typeof msg === 'string' ? fromHtml(msg, { event }) : { ...msg, event };
  const res = await fanOut(list, m);
  const failed = res.filter((r) => r.error);
  if (failed.length === res.length)
    throw new HttpError(400, 'NOTIFY_ALL_CHANNELS_FAILED', {
      detail: failed.map((f) => `${f.channel.name}: ${f.error}`).join(' · '),
    });
  return {
    sent: res.length - failed.length,
    failed: failed.map((f) => ({ id: f.channel.id, name: f.channel.name, error: f.error })),
  };
}

// ---------------- channels: view, validation, changes ----------------

function summary(c: Channel) {
  switch (c.type) {
    case 'telegram':
      return c.config.chatId
        ? `${c.config.chatName || 'chat'}${c.config.botName ? ` · @${c.config.botName}` : ''}`
        : 'Chat not linked';
    case 'email': {
      const to = c.config.to ?? [];
      const head = [c.config.admins ? 'Admins' : '', ...to.slice(0, 2)].filter(Boolean);
      const rest = to.length - Math.min(2, to.length);
      return `${head.join(', ')}${rest > 0 ? ` +${rest}` : ''}`;
    }
    case 'ntfy':
      return `${c.config.topic} · ${(c.config.server ?? '').replace(/^https?:\/\//, '')}`;
    default:
      return c.config.hint || c.config.host || '';
  }
}

export function publicChannel(c: Channel) {
  return {
    id: c.id,
    type: c.type,
    name: c.name,
    enabled: c.enabled,
    events: c.events,
    target: summary(c),
    createdAt: c.createdAt,
    lastOkAt: c.lastOkAt,
    lastError: c.lastError || null,
    lastErrorAt: c.lastErrorAt,
    // What the edit form may show (never a secret).
    botName: c.config.botName,
    chatName: c.config.chatName,
    linked: c.type === 'telegram' ? !!c.config.chatId : undefined,
    to: c.config.to,
    admins: c.config.admins,
    server: c.config.server,
    topic: c.config.topic,
    host: c.config.host,
    hasToken: c.type === 'ntfy' ? !!c.secrets.token : undefined,
    signed: c.type === 'webhook' ? !!c.secrets.secret : undefined,
  };
}

/** Default categories of a new channel: the important ones; the weekly report goes to e-mail when there is an e-mail channel. */
export function defaultEvents(type: ChannelType, existing = channels()): EventName[] {
  const hasEmail = type === 'email' || existing.some((c) => c.type === 'email' && c.enabled);
  return (Object.keys(EVENTS) as EventName[]).filter(
    (k) => EVENTS[k].default && (k !== 'weekly_report' || type === 'email' || !hasEmail),
  );
}

export function publicSettings() {
  const list = channels();
  return {
    channels: list.map(publicChannel),
    events: (Object.keys(EVENTS) as EventName[]).map((k) => ({
      key: k,
      label: EVENTS[k].label,
      group: EVENTS[k].group,
      default: EVENTS[k].default,
    })),
    groups: GROUPS,
    groupLabels: GROUP_LABELS,
    defaults: Object.fromEntries(CHANNEL_TYPES.map((t) => [t, defaultEvents(t, list)])),
    smtp: { configured: smtpConfigured() },
  };
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const EMAIL = /^[^\s@,;<>"']+@[^\s@,;<>"']+\.[^\s@,;<>"']+$/;

function events(v: unknown, type: ChannelType): 'all' | EventName[] {
  if (v === undefined) return defaultEvents(type);
  if (v === 'all') return 'all';
  if (!Array.isArray(v)) throw new HttpError(400, 'NOTIFY_EVENTS_INVALID');
  const bad = v.find((x) => !isEvent(x));
  if (bad !== undefined) throw new HttpError(400, 'NOTIFY_EVENT_UNKNOWN', { event: String(bad).slice(0, 40) });
  return [...new Set(v as EventName[])];
}

/** Why a notification address is refused, as an API error. */
function blockedUrl(e: unknown, raw: string): HttpError {
  let host = '';
  try {
    host = new URL(raw).hostname.replace(/^\[|\]$/g, '');
  } catch {}
  const reason = e instanceof BlockedUrlError ? e.reason : '';
  if (reason === 'invalid' || reason === 'scheme') return new HttpError(400, 'NOTIFY_URL_INVALID');
  if (reason === 'https') return new HttpError(400, 'NOTIFY_URL_HTTPS_REQUIRED');
  if (reason === 'credentials') return new HttpError(400, 'URL_CREDENTIALS_NOT_ALLOWED');
  if (reason === 'port') return new HttpError(400, 'NOTIFY_URL_PORT_NOT_ALLOWED');
  if (reason === 'dns') return new HttpError(400, 'NOTIFY_URL_DNS', { host });
  if (reason === 'private') return new HttpError(400, 'NOTIFY_URL_PRIVATE', { host });
  return new HttpError(400, 'NOTIFY_URL_LOCAL_BLOCKED');
}

/** The address itself (scheme, port, literal IPs). */
function checkUrlSyntax(raw: string) {
  try {
    guardUrl(raw, { allow: ALLOW, requireHttps: true });
  } catch (e) {
    throw blockedUrl(e, raw);
  }
}

/** Then where the name points (a public name that points inside is refused too). */
async function checkUrl(raw: string) {
  try {
    await resolveChecked(guardUrl(raw, { allow: ALLOW, requireHttps: true }), { allow: ALLOW });
  } catch (e) {
    throw blockedUrl(e, raw);
  }
}

type Input = { type?: unknown; name?: unknown; enabled?: unknown; events?: unknown; config?: Record<string, unknown> };

/** A channel from the form: the stored one (`cur`) keeps the secrets the form leaves empty. */
async function build(input: Input, cur?: Channel) {
  const type = (cur?.type ?? input.type) as ChannelType;
  if (!CHANNEL_TYPES.includes(type)) throw new HttpError(400, 'NOTIFY_CHANNEL_TYPE_INVALID');
  const f = (input.config ?? {}) as Record<string, unknown>;
  const name = input.name === undefined && cur ? cur.name : str(input.name, 60) || TYPE_LABEL[type];
  const config: Config = { ...(cur?.config ?? {}) };
  const secrets: Secrets = { ...(cur?.secrets ?? {}) };
  switch (type) {
    case 'telegram': {
      let token = str(f.token, 100);
      if (!token && f.botFrom !== undefined) {
        const from = channel(Number(f.botFrom));
        if (from.type !== 'telegram' || !from.secrets.token) throw new HttpError(400, 'NOTIFY_TELEGRAM_BOT_NOT_FOUND');
        token = from.secrets.token;
        config.botName = from.config.botName;
      }
      if (token && token !== secrets.token) {
        if (!TELEGRAM_TOKEN.test(token)) throw new HttpError(400, 'NOTIFY_TELEGRAM_TOKEN_FORMAT');
        const me = await telegramCall<{ username: string }>(TG, token, 'getMe').catch((e) => {
          throw new HttpError(400, 'NOTIFY_TELEGRAM_ERROR', { detail: (e as Error).message });
        });
        secrets.token = token;
        config.botName = me.username;
      }
      if (!secrets.token) throw new HttpError(400, 'NOTIFY_TELEGRAM_TOKEN_REQUIRED');
      if (f.chatId !== undefined) {
        const chatId = str(f.chatId, 30);
        if (!/^-?\d{1,20}$/.test(chatId)) throw new HttpError(400, 'NOTIFY_TELEGRAM_CHAT_NOT_LINKED');
        config.chatId = chatId;
        config.chatName = str(f.chatName, 100);
      }
      if (!config.chatId) throw new HttpError(400, 'NOTIFY_TELEGRAM_CHAT_NOT_LINKED');
      break;
    }
    case 'email': {
      if (f.to !== undefined) {
        const list = (Array.isArray(f.to) ? f.to : String(f.to ?? '').split(/[\s,;]+/))
          .map((x) => String(x).trim().toLowerCase())
          .filter(Boolean);
        const bad = list.find((x) => !EMAIL.test(x) || x.length > 200);
        if (bad) throw new HttpError(400, 'NOTIFY_EMAIL_INVALID', { email: bad.slice(0, 60) });
        if (list.length > 20) throw new HttpError(400, 'NOTIFY_EMAIL_TOO_MANY', { max: 20 });
        config.to = [...new Set(list)];
      }
      if (f.admins !== undefined) config.admins = f.admins === true;
      config.to ??= [];
      if (!config.to.length && !config.admins) throw new HttpError(400, 'NOTIFY_EMAIL_NO_RECIPIENT');
      break;
    }
    case 'discord':
    case 'slack':
    case 'webhook': {
      const url = str(f.url, 2000);
      if (url) {
        checkUrlSyntax(url);
        const u = new URL(url);
        if (type === 'discord') {
          const m = /\/api\/webhooks\/(\d+)\/[\w-]+\/?$/.exec(u.pathname);
          if (!m) throw new HttpError(400, 'NOTIFY_DISCORD_URL_FORMAT');
          config.hint = `${u.host} · webhook …${m[1].slice(-4)}`;
        } else if (type === 'slack') {
          const local = urlProblem(url, { all: false, hosts: new Set() }) !== null;
          if (u.hostname !== 'hooks.slack.com' && !local) throw new HttpError(400, 'NOTIFY_SLACK_URL_FORMAT');
          const seg = u.pathname.split('/').filter(Boolean);
          config.hint = `${u.host}${seg[2] ? ` · ${seg[2].slice(0, 6)}…` : ''}`;
        } else config.host = u.host;
        // Then where the name points (a public name for a private address is refused too).
        await checkUrl(url);
        secrets.url = url;
        delete config.migrated;
      }
      if (!secrets.url) throw new HttpError(400, 'NOTIFY_WEBHOOK_URL_REQUIRED');
      if (type === 'webhook') {
        if (f.secret === null || f.secret === '') delete secrets.secret;
        else if (typeof f.secret === 'string') {
          const s = f.secret.trim();
          if (s.length < 8 || s.length > 200 || /\s/.test(s)) throw new HttpError(400, 'NOTIFY_WEBHOOK_SECRET_INVALID');
          secrets.secret = s;
        }
      }
      break;
    }
    case 'ntfy': {
      if (f.topic !== undefined) config.topic = str(f.topic, 64);
      if (!config.topic || !NTFY_TOPIC.test(config.topic)) throw new HttpError(400, 'NOTIFY_NTFY_TOPIC_INVALID');
      if (f.server !== undefined || !config.server) {
        const server = (str(f.server, 500) || 'https://ntfy.sh').replace(/\/+$/, '');
        checkUrlSyntax(server);
        if (/[?#]/.test(server)) throw new HttpError(400, 'NOTIFY_NTFY_SERVER_INVALID');
        await checkUrl(server);
        config.server = server;
      }
      if (f.token === null) delete secrets.token;
      else if (typeof f.token === 'string' && f.token.trim()) {
        const t = f.token.trim();
        if (t.length > 200 || !/^[\x21-\x7e]+$/.test(t)) throw new HttpError(400, 'NOTIFY_NTFY_TOKEN_INVALID');
        secrets.token = t;
      }
      break;
    }
  }
  return {
    type,
    name,
    config,
    secrets,
    events: input.events === undefined && cur ? cur.events : events(input.events, type),
    enabled: input.enabled === undefined ? (cur?.enabled ?? true) : input.enabled === true,
  };
}

export async function createChannel(user: User, input: Input) {
  if (channels().length >= 50) throw new HttpError(400, 'NOTIFY_CHANNEL_LIMIT', { max: 50 });
  const c = await build(input);
  const id = insert(c);
  audit(user.id, 'notify.channel.create', `${c.type}:${c.name}`);
  changed();
  return publicChannel(channel(id));
}

export async function updateChannel(user: User, id: number, input: Input) {
  const cur = channel(id);
  // Only the switch or the events: no need to check the target again.
  const keys = Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined);
  const c = keys.every((k) => k === 'enabled' || k === 'events')
    ? {
        ...cur,
        enabled: input.enabled === undefined ? cur.enabled : input.enabled === true,
        events: input.events === undefined ? cur.events : events(input.events, cur.type),
      }
    : await build(input, cur);
  db.prepare('UPDATE notify_channels SET name = ?, config = ?, secrets = ?, events = ?, enabled = ? WHERE id = ?').run(
    c.name,
    JSON.stringify(c.config),
    Object.keys(c.secrets).length ? encrypt(JSON.stringify(c.secrets)) : '',
    JSON.stringify(c.events),
    c.enabled ? 1 : 0,
    id,
  );
  audit(user.id, 'notify.channel.update', `${cur.type}:${c.name}`, keys.join(','));
  changed();
  return publicChannel(channel(id));
}

export function deleteChannel(user: User, id: number) {
  const c = channel(id);
  db.prepare('DELETE FROM notify_channels WHERE id = ?').run(id);
  audit(user.id, 'notify.channel.delete', `${c.type}:${c.name}`);
  changed();
}

const testMessage = (name: string): Message => ({
  title: notifyT('notify:test.title'),
  text: notifyT('notify:test.text', { name }),
  severity: 'info',
  icon: '🔔',
  link: config.panelUrl,
  event: 'test',
});

/** "Send test" on a saved channel (records the outcome like any delivery). */
export async function testChannel(user: User, id: number) {
  const c = channel(id);
  try {
    await sendTo(c, testMessage(c.name));
    record(c.id, null);
  } catch (e) {
    record(c.id, (e as Error).message);
    throw new HttpError(400, 'SEND_FAILED', { detail: (e as Error).message });
  }
  audit(user.id, 'notify.channel.test', `${c.type}:${c.name}`);
  return publicChannel(channel(id));
}

/** "Send test" in the form, before saving (`id`: the channel being edited, its stored secrets fill the gaps). */
export async function testDraft(user: User, input: Input & { id?: unknown }) {
  const cur = input.id !== undefined && input.id !== null ? channel(Number(input.id)) : undefined;
  const c = await build(input, cur);
  try {
    await sendTo({ ...c, id: 0, createdAt: '', lastOkAt: null, lastError: '', lastErrorAt: null }, testMessage(c.name));
  } catch (e) {
    throw new HttpError(400, 'SEND_FAILED', { detail: (e as Error).message });
  }
  audit(user.id, 'notify.channel.test', `${c.type}:${c.name}`, 'draft');
  return { ok: true };
}

// ---------------- Telegram bot setup ----------------

/** Step 1: the bot token (checked with getMe). */
export async function telegramBot(token: unknown) {
  const t = str(token, 100);
  if (!TELEGRAM_TOKEN.test(t)) throw new HttpError(400, 'NOTIFY_TELEGRAM_TOKEN_FORMAT');
  const me = await telegramCall<{ username: string }>(TG, t, 'getMe').catch((e) => {
    throw new HttpError(400, 'NOTIFY_TELEGRAM_ERROR', { detail: (e as Error).message });
  });
  return { botName: me.username };
}

/** Step 2: the chat that last wrote to the bot (token from the form, or the bot of a saved channel). */
export async function telegramLink(user: User, input: { token?: unknown; channel?: unknown }) {
  let token = str(input.token, 100);
  if (!token && input.channel !== undefined) {
    const c = channel(Number(input.channel));
    if (c.type !== 'telegram') throw new HttpError(400, 'NOTIFY_NOT_TELEGRAM');
    token = c.secrets.token ?? '';
  }
  const { botName } = await telegramBot(token);
  const updates = await telegramCall<any[]>(TG, token, 'getUpdates').catch((e) => {
    throw new HttpError(400, 'NOTIFY_TELEGRAM_ERROR', { detail: (e as Error).message });
  });
  const msg = [...updates]
    .reverse()
    .map((u) => u.message ?? u.my_chat_member ?? u.channel_post)
    .find((m) => m?.chat?.id);
  if (!msg) throw new HttpError(400, 'NOTIFY_TELEGRAM_NO_MESSAGE', { bot: botName });
  const chatId = String(msg.chat.id);
  const chatName = String(
    msg.chat.title ?? ([msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ') || msg.chat.username || ''),
  ).slice(0, 100);
  await telegramCall(TG, token, 'sendMessage', {
    chat_id: chatId,
    text: notifyT('notify:telegramLinked'),
    parse_mode: 'HTML',
  }).catch(() => {});
  audit(user.id, 'notify.telegram.link', chatName);
  return { chatId, chatName, botName };
}

// ---------------- joined servers ----------------

/**
 * Where a joined server sends its own alerts (the main server is gone, and
 * the addresses it keeps checking meanwhile): enabled channels that take
 * "servers" or "down", secrets included. E-mail is not among them (joined
 * servers have no SMTP client); the agent keeps them in a 600 file.
 */
export function agentChannels() {
  const out: (Target & { id: number; name: string; events: EventName[] })[] = [];
  for (const c of channels()) {
    if (c.type === 'email' || !c.enabled) continue;
    const ev = (['servers', 'down'] as const).filter((e) => subscribed(c, e));
    const t = target(c);
    if (!ev.length || !t || (t.type === 'telegram' && !t.chatId)) continue;
    out.push({ ...t, id: c.id, name: c.name, events: [...ev] });
  }
  return out;
}
