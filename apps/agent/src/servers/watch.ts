// On a joined server: watch the main server from outside. The panel's own
// alerts cannot go out when the main server is the one that is down, so this
// agent sends them itself, straight to the notification channels (Telegram,
// Discord, Slack, ntfy, webhook; not e-mail: no SMTP client here). The panel
// pushes the channels that take "servers" or "down", secrets included
// ($HANGAR_HOME/config/alerts.json, 600).
//
// The main server counts as down when the WebSocket to the panel is down AND
// the panel's address does not answer, for `downAfterMs` in a row (at least 3
// checks). One alert per outage (a reminder every `remindMs`), one message
// when it is back. Every joined server watches on its own and says who it is.

import { probe } from './uptime.ts';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { NTFY_TOPIC, TELEGRAM_TOKEN, deliver, type Message, type Target } from './notify-format.ts';
import { parseAllow } from '../lib/net-guard.ts';
import { agentConfig } from '../lib/config.ts';
import { log } from '../lib/log.ts';

type AlertEvent = 'servers' | 'down';
export type AlertChannel = Target & { id: number; name: string; events: AlertEvent[] };
export type AlertSettings = {
  channels: AlertChannel[];
  enabled: boolean;
  mainName: string;
  panelUrl: string;
  self: string;
  // Addresses to keep checking while the main server is gone (not the ones
  // the main server itself serves: its outage message covers those).
  monitors?: { id: number; name: string; url: string; keyword: string }[];
  onMain?: string[]; // names of watched addresses served by the main server
};
type State = { since: number; notifiedAt: number };

const defaultDir = () => path.join(HANGAR_HOME, 'config');
const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : null);
const httpUrl = (v: unknown) => {
  const s = str(v, 2000);
  return s && /^https?:\/\/\S+$/.test(s) ? s : null;
};

function channel(c: any): AlertChannel {
  const events = (Array.isArray(c?.events) ? c.events : ['servers', 'down']).filter(
    (e: unknown): e is AlertEvent => e === 'servers' || e === 'down',
  );
  const base = { id: Number(c?.id) || 0, name: str(c?.name, 80) ?? '', events };
  switch (c?.type) {
    case 'telegram': {
      const token = str(c.token, 100) ?? '';
      const chatId = str(c.chatId, 40) ?? '';
      if (!TELEGRAM_TOKEN.test(token) || !/^-?\d{1,20}$/.test(chatId))
        throw new AgentError(400, 'invalid telegram settings');
      return { ...base, type: 'telegram', token, chatId };
    }
    case 'discord':
    case 'slack': {
      const url = httpUrl(c.url);
      if (!url) throw new AgentError(400, `invalid ${c.type} webhook`);
      return { ...base, type: c.type, url };
    }
    case 'ntfy': {
      const server = httpUrl(c.server);
      const topic = str(c.topic, 64) ?? '';
      const token = c.token === undefined ? undefined : (str(c.token, 200) ?? '');
      if (!server || !NTFY_TOPIC.test(topic) || token === '') throw new AgentError(400, 'invalid ntfy settings');
      return { ...base, type: 'ntfy', server, topic, ...(token ? { token } : {}) };
    }
    case 'webhook': {
      const url = httpUrl(c.url);
      const secret = c.secret === undefined ? undefined : (str(c.secret, 200) ?? '');
      if (!url || secret === '') throw new AgentError(400, 'invalid webhook');
      return { ...base, type: 'webhook', url, ...(secret ? { secret } : {}) };
    }
    default:
      throw new AgentError(400, 'invalid channel type');
  }
}

export async function writeAlertSettings(input: any, dir = defaultDir()) {
  if (!agentConfig().nodeToken) throw new AgentError(409, 'only joined servers take the settings from the panel');
  // A panel before channels sent one Telegram chat and one webhook.
  const legacy = [
    ...(input?.telegram ? [{ type: 'telegram', ...input.telegram }] : []),
    ...(input?.webhook ? [{ type: 'webhook', url: input.webhook.url }] : []),
  ];
  const list = Array.isArray(input?.channels) ? input.channels : legacy;
  const s: AlertSettings = {
    channels: list.slice(0, 50).map(channel),
    enabled: input?.enabled !== false,
    mainName: str(input?.mainName, 200) ?? '',
    panelUrl: str(input?.panelUrl, 500) ?? '',
    self: str(input?.self, 80) ?? '',
    monitors: (Array.isArray(input?.monitors) ? input.monitors : [])
      .slice(0, 500)
      .map((m: any) => ({
        id: Number(m?.id) || 0,
        name: str(m?.name, 60) ?? '',
        url: str(m?.url, 2000) ?? '',
        keyword: str(m?.keyword, 100) ?? '',
      }))
      .filter((m: { id: number; url: string }) => m.id > 0 && /^https?:\/\/\S+$/.test(m.url)),
    onMain: (Array.isArray(input?.onMain) ? input.onMain : [])
      .slice(0, 500)
      .map((x: unknown) => str(x, 60))
      .filter(Boolean),
  };
  if (s.panelUrl && !/^https?:\/\/\S+$/.test(s.panelUrl)) throw new AgentError(400, 'invalid panel url');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'alerts.json');
  await fs.writeFile(`${file}.tmp`, JSON.stringify(s), { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
  return { ok: true };
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function duration(ms: number) {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}

const clock = (t: number) =>
  new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(t);

/** The panel answers its unauthenticated state endpoint (a proxy error page does not count). */
export async function panelAnswers(panelUrl: string, timeoutMs = 10_000) {
  try {
    const res = await fetch(`${panelUrl.replace(/\/$/, '')}/api/state`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
    if (!res.ok) return false;
    const j = (await res.json()) as { needsSetup?: unknown };
    return typeof j?.needsSetup === 'boolean';
  } catch {
    return false;
  }
}

/** Sends to every channel that takes `event` (each on its own); true when at least one took it. */
async function send(s: AlertSettings, event: AlertEvent, m: Message, telegramApi: string) {
  // Older files: the event list did not exist, every channel took both.
  const list = (s.channels ?? []).filter((c) => !c.events?.length || c.events.includes(event));
  const msg: Message = { ...m, event, server: s.self || undefined };
  // Same opt-in as the core's (hangar.env): webhook hosts that may be local/private.
  const results = await Promise.allSettled(
    list.map((c) =>
      deliver(c, msg, {
        panelUrl: s.panelUrl,
        telegramApi,
        timeoutMs: 15_000,
        allow: parseAllow(agentConfig().notifyAllowPrivate),
      }),
    ),
  );
  results.forEach((r, i) => {
    if (r.status === 'rejected')
      log.error('watch', `alert to ${list[i].name || list[i].type} failed: ${(r.reason as Error).message}`);
  });
  return results.some((r) => r.status === 'fulfilled');
}

export type WatchOptions = {
  linked: () => boolean;
  panelUrl?: string;
  dir?: string;
  everyMs?: number;
  downAfterMs?: number;
  remindMs?: number;
  telegramApi?: string;
};

export function startPanelWatch(o: WatchOptions) {
  const dir = o.dir ?? defaultDir();
  const everyMs = o.everyMs ?? 30_000;
  const downAfterMs = o.downAfterMs ?? 180_000;
  const remindMs = o.remindMs ?? 6 * 3600_000;
  const telegramApi = o.telegramApi ?? agentConfig().telegramApi;
  const stateFile = path.join(dir, 'alerts-state.json');
  let fails = 0;
  let downSince: number | null = null;
  // An outage already reported survives a restart of this agent.
  let state: State | null | undefined;
  let busy = false;

  const save = async (s: State | null) => {
    state = s;
    if (s) await fs.writeFile(stateFile, JSON.stringify(s), { mode: 0o600 }).catch(() => {});
    else await fs.rm(stateFile, { force: true });
  };

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if (state === undefined) state = await readJson<State>(stateFile);
      const s = await readJson<
        AlertSettings & { telegram?: { token: string; chatId: string } | null; webhook?: { url: string } | null }
      >(path.join(dir, 'alerts.json'));
      // A file written before channels (until the panel sends new settings).
      if (s && !Array.isArray(s.channels))
        s.channels = [
          ...(s.telegram ? [{ type: 'telegram' as const, ...s.telegram, id: 0, name: 'Telegram', events: [] }] : []),
          ...(s.webhook ? [{ type: 'webhook' as const, url: s.webhook.url, id: 0, name: 'Webhook', events: [] }] : []),
        ];
      const panel = (o.panelUrl ?? (agentConfig().panelUrl || undefined) ?? s?.panelUrl ?? '').replace(/\/$/, '');
      if (!panel) return;
      const now = Date.now();
      const name = s?.mainName || new URL(panel).host;
      if (o.linked() || (await panelAnswers(panel))) {
        fails = 0;
        downSince = null;
        standby.clear();
        if (state) {
          // Back: one message (kept until it goes out).
          const back: Message = {
            title: 'The main server is reachable again',
            text: `${name} — the outage lasted about ${duration(now - state.since)}.`,
            severity: 'ok',
            icon: '🟢',
            link: panel,
          };
          if (!s?.enabled || (await send(s, 'servers', back, telegramApi))) await save(null);
        }
        return;
      }
      fails++;
      downSince ??= state?.since ?? now;
      if (fails < 3 || now - downSince < downAfterMs || !s?.enabled) return;
      // While the main server is gone, this server checks the other watched addresses.
      await standbyChecks(s, telegramApi);
      if (!state) {
        const affected = s.onMain?.length
          ? `\nWatched addresses on the main server: ${s.onMain.slice(0, 15).join(', ')}${s.onMain.length > 15 ? '…' : ''}`
          : '';
        const down: Message = {
          title: 'The main server is unreachable',
          text: `${name} has not answered for ${duration(now - downSince)} (since ${clock(downSince)}).\nThe panel, notifications and the projects/apps on the main server may be affected.${affected}\nThis server keeps checking the other watched addresses.`,
          severity: 'critical',
          icon: '🔴',
          link: panel,
        };
        if (await send(s, 'servers', down, telegramApi)) await save({ since: downSince, notifiedAt: now });
      } else if (now - state.notifiedAt >= remindMs) {
        const again: Message = {
          title: 'The main server is still unreachable',
          text: `${name}, ${duration(now - state.since)}.`,
          severity: 'critical',
          icon: '🔴',
          link: panel,
        };
        if (await send(s, 'servers', again, telegramApi)) await save({ ...state, notifiedAt: now });
      }
    } catch (e) {
      log.error('watch', `panel watch: ${(e as Error).message}`);
    } finally {
      busy = false;
    }
  };

  // Standby uptime: two failed checks in a row = down (one message), first
  // success = up again. Forgotten when the panel is back (it takes over).
  const standby = new Map<number, { fails: number; down: boolean; since: number }>();
  const standbyChecks = async (s: AlertSettings, api: string) => {
    for (const m of s.monitors ?? []) {
      const r = await probe(m);
      const cur = standby.get(m.id) ?? { fails: 0, down: false, since: Date.now() };
      if (r.ok) {
        if (cur.down)
          await send(
            s,
            'down',
            {
              title: `${m.name} is up again`,
              text: `Outage: ${duration(Date.now() - cur.since)}`,
              severity: 'ok',
              icon: '🟢',
              link: m.url,
            },
            api,
          );
        standby.set(m.id, { fails: 0, down: false, since: Date.now() });
      } else {
        cur.fails++;
        if (
          cur.fails >= 2 &&
          !cur.down &&
          (await send(
            s,
            'down',
            { title: `${m.name} is unreachable`, text: r.error, severity: 'critical', icon: '🔴', link: m.url },
            api,
          ))
        ) {
          cur.down = true;
          cur.since = Date.now();
        }
        standby.set(m.id, cur);
      }
    }
  };

  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
