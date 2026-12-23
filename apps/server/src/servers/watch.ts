// Servers watch each other.
// - The main server notices a joined server that stays disconnected (event
//   'servers'); a reconnect within the grace period (its own update or
//   restart) is not reported.
// - Joined servers watch the main one from outside and alert on their own
//   (apps/agent/src/servers/watch.ts): the panel pushes them where alerts go (the
//   channels that take "servers" or "down", e-mail excepted).

import { config } from '../lib/config.ts';
import * as nodes from './nodes.ts';
import { standbyList } from '../monitoring/uptime.ts';
import { agentChannels, notify, onNotifySettingsChange } from '../monitoring/notify.ts';
import { notifyLocale, notifyT } from '../lib/locale.ts';
import { log } from '../../../agent/src/lib/log.ts';

const GRACE_MS = config.serverGraceMs;
const REMIND_MS = 6 * 3600_000;
const boot = Date.now();

/** What a joined server needs to alert when the main server is gone. */
export function alertSettingsFor(id: number) {
  const channels = agentChannels();
  // The first Telegram chat and webhook in the older shape too (an agent
  // not yet updated to channels keeps alerting).
  const tg = channels.find((c) => c.type === 'telegram' && c.events.includes('servers'));
  const wh = channels.find((c) => c.type === 'webhook' && c.events.includes('servers'));
  return {
    channels,
    telegram: tg?.type === 'telegram' ? { token: tg.token, chatId: tg.chatId } : null,
    webhook: wh?.type === 'webhook' ? { url: wh.url } : null,
    enabled: channels.some((c) => c.events.includes('servers')),
    mainName:
      nodes.mainName() ||
      (config.orgName && config.orgName !== 'Hangar' ? `${config.orgName} (${config.panelHost})` : config.panelHost),
    panelUrl: config.panelUrl,
    self: nodes.serverName(id) ?? `#${id}`,
    ...standbyList(),
  };
}

export async function pushAlertSettings(id?: number) {
  for (const s of nodes.listServers())
    if (s.online && (id === undefined || s.id === id))
      await nodes.agentOn(s.id, 'PUT', '/alerts/settings', alertSettingsFor(s.id), 30_000);
}

export function duration(ms: number) {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return notifyT('monitor:duration.minutes', { m });
  const h = Math.floor(m / 60);
  if (h < 48)
    return m % 60
      ? notifyT('monitor:duration.hoursMinutes', { h, m: m % 60 })
      : notifyT('monitor:duration.hours', { h });
  return notifyT('monitor:duration.days', { d: Math.round(h / 24) });
}

export function clock(t: number) {
  return new Intl.DateTimeFormat(notifyLocale(), {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(t);
}

const away = new Map<number, { since: number; notifiedAt: number | null }>();

function tick() {
  const now = Date.now();
  const list = nodes.listServers();
  const link = `${config.panelUrl}/settings/servers`;
  for (const s of list) {
    const st = away.get(s.id);
    if (s.online) {
      if (st?.notifiedAt)
        notify(
          'servers',
          {
            title: notifyT('monitor:serverBack', { name: s.name }),
            text: notifyT('monitor:serverBackText', { duration: duration(now - st.since) }),
            severity: 'ok',
            icon: '🟢',
            link,
          },
          { key: `server:${s.id}:up`, everyMs: 0 },
        );
      away.delete(s.id);
      continue;
    }
    if (!s.lastSeen) continue; // never connected yet (just added)
    // Disconnected since its last message, but not before this core started
    // (a core restart drops every connection for a moment).
    const d = st ?? { since: Math.max(Date.parse(s.lastSeen.replace(' ', 'T') + 'Z') || now, boot), notifiedAt: null };
    away.set(s.id, d);
    if (now - d.since < GRACE_MS) continue;
    if (d.notifiedAt === null) {
      d.notifiedAt = now;
      notify(
        'servers',
        {
          title: notifyT('monitor:serverDown', { name: s.name }),
          text: notifyT('monitor:serverDownText', { duration: duration(now - d.since) }),
          severity: 'critical',
          icon: '🔴',
          link,
          fields: [
            { name: notifyT('monitor:lastSeen'), value: clock(d.since) },
            ...(s.lastIp ? [{ name: 'IP', value: s.lastIp }] : []),
          ],
        },
        { key: `server:${s.id}`, everyMs: 0 },
      );
    } else if (now - d.notifiedAt >= REMIND_MS) {
      d.notifiedAt = now;
      notify(
        'servers',
        {
          title: notifyT('monitor:serverStillDown', { name: s.name }),
          text: notifyT('monitor:serverStillDownText', { duration: duration(now - d.since) }),
          severity: 'critical',
          icon: '🔴',
          link,
        },
        { key: `server:${s.id}`, everyMs: 0 },
      );
    }
  }
  for (const id of away.keys()) if (!list.some((s) => s.id === id)) away.delete(id);
}

export function startServerWatch() {
  nodes.onNodeHello((id) => {
    pushAlertSettings(id).catch((e) => log.error('watch', `server ${id} alert settings: ${e.message}`));
  });
  onNotifySettingsChange(() => {
    pushAlertSettings().catch((e) => log.error('watch', `alert settings to servers: ${e.message}`));
  });
  setInterval(tick, Math.min(15_000, Math.max(250, GRACE_MS / 4))).unref();
}
