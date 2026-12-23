// Notification channels and events: data and names.

import { useTranslation } from 'react-i18next';

export type ChannelType = 'telegram' | 'email' | 'discord' | 'slack' | 'ntfy' | 'webhook';

export type Channel = {
  id: number;
  type: ChannelType;
  name: string;
  enabled: boolean;
  events: 'all' | string[];
  target: string;
  createdAt: string;
  lastOkAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  botName?: string;
  chatName?: string;
  linked?: boolean;
  to?: string[];
  admins?: boolean;
  server?: string;
  topic?: string;
  host?: string;
  hasToken?: boolean;
  signed?: boolean;
};

type EventDef = { key: string; label: string; group: string; default: boolean };

export type Settings = {
  channels: Channel[];
  events: EventDef[];
  groups: string[];
  groupLabels?: Record<string, string>;
  defaults: Record<ChannelType, string[]>;
  smtp: { configured: boolean };
  weeklyReport?: { tz: string; hour: number; lastSent: string | null };
  /** The language of channel notifications and instance-wide mail (admin setting). */
  locale?: string;
  locales?: string[];
};

// The server sends stable event keys and group ids with English labels; the
// panel names them in its own language and falls back to the server's label
// for a key it does not know yet (a newer server).
const EVENT_KEYS = [
  'servers',
  'down',
  'resources',
  'certificate',
  'deploy_failed',
  'deploy_ok',
  'job_failed',
  'app_errors',
  'backup_failed',
  'backup_ok',
  'security',
  'login_new',
  'quota',
  'upgrade',
  'hangar_update',
  'app_updates',
  'weekly_report',
] as const;

const GROUP_IDS = ['server', 'deploy', 'backup', 'security', 'update', 'report'] as const;

type EventKey = (typeof EVENT_KEYS)[number];

type GroupId = (typeof GROUP_IDS)[number];

const isEventKey = (k: string): k is EventKey => (EVENT_KEYS as readonly string[]).includes(k);

const isGroupId = (g: string): g is GroupId => (GROUP_IDS as readonly string[]).includes(g);

export function useLabels() {
  const { t } = useTranslation('settings-notifications');
  return {
    type: (type: ChannelType) => t(`types.${type}.label`),
    event: (e: EventDef) => (isEventKey(e.key) ? t(`events.${e.key}`) : e.label),
    group: (s: Settings, g: string) => (isGroupId(g) ? t(`groups.${g}`) : (s.groupLabels?.[g] ?? g)),
  };
}
