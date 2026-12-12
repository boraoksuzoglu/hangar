// Settings → Notifications: the channels alerts go to (Telegram, email,
// Discord, Slack, ntfy, a JSON webhook), each with the events it takes, and
// the weekly report. Server side: apps/server/src/notify.ts.

import { useMemo, useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link } from 'react-router';
import { api, errorText } from '../api.ts';
import { formatDate, formatList, formatRelativeTime } from '../i18n/format.ts';
import { BrandLogo } from '../brands.tsx';
import {
  ask,
  Button,
  chipClass,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Menu,
  Modal,
  Notice,
  OptionCards,
  SecretInput,
  SettingsSection,
  SettingsStack,
  Switch,
  Toggle,
  usePoll,
} from '../ui.tsx';
import { CodeBlock } from '../CodeBlock.tsx';
import { Segmented } from '../Segmented.tsx';
import { localeInfo } from '../i18n/locales.ts';

// What a webhook receives (apps/agent/src/notify-format.ts, webhookPayload),
// with the texts in the panel's language.
function webhookSample(t: TFunction<'settings-notifications'>) {
  const title = t('webhook.sample.title', { name: 'web' });
  const body = t('webhook.sample.body');
  const fields = [
    { name: t('webhook.sample.app'), value: 'web' },
    { name: t('webhook.sample.version'), value: '3f2a9c1' },
  ];
  return JSON.stringify(
    {
      source: 'hangar',
      panel: 'https://panel.example.com',
      event: 'deploy_failed',
      severity: 'critical',
      title,
      body,
      link: 'https://panel.example.com/apps/web',
      fields,
      text: [title, body, ...fields.map((x) => `${x.name}: ${x.value}`)].join('\n'),
      at: '2026-12-11T09:30:00.000Z',
    },
    null,
    2,
  );
}

type ChannelType = 'telegram' | 'email' | 'discord' | 'slack' | 'ntfy' | 'webhook';
type Channel = {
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
type Settings = {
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

const TYPES: ChannelType[] = ['telegram', 'email', 'discord', 'slack', 'ntfy', 'webhook'];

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

function useLabels() {
  const { t } = useTranslation('settings-notifications');
  return {
    type: (type: ChannelType) => t(`types.${type}.label`),
    event: (e: EventDef) => (isEventKey(e.key) ? t(`events.${e.key}`) : e.label),
    group: (s: Settings, g: string) => (isGroupId(g) ? t(`groups.${g}`) : (s.groupLabels?.[g] ?? g)),
  };
}

// ---------------- icons ----------------

function SlackLogo({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      role="img"
      aria-label="Slack" // i18n-ignore
    >
      <path
        fill="#E01E5A"
        d="M5.04 15.17a2.53 2.53 0 1 1-2.52-2.53h2.52v2.53zm1.27 0a2.53 2.53 0 0 1 5.05 0v6.31a2.53 2.53 0 1 1-5.05 0v-6.31z"
      />
      <path
        fill="#36C5F0"
        d="M8.83 5.04a2.53 2.53 0 1 1 2.53-2.52v2.52H8.83zm0 1.27a2.53 2.53 0 0 1 0 5.05H2.52a2.53 2.53 0 0 1 0-5.05h6.31z"
      />
      <path
        fill="#2EB67D"
        d="M18.96 8.83a2.53 2.53 0 1 1 2.52 2.53h-2.52V8.83zm-1.27 0a2.53 2.53 0 0 1-5.05 0V2.52a2.53 2.53 0 0 1 5.05 0v6.31z"
      />
      <path
        fill="#ECB22E"
        d="M15.17 18.96a2.53 2.53 0 1 1-2.53 2.52v-2.52h2.53zm0-1.27a2.53 2.53 0 0 1 0-5.05h6.31a2.53 2.53 0 0 1 0 5.05h-6.31z"
      />
    </svg>
  );
}

function Glyph({ type, size = 18 }: { type: ChannelType; size?: number }) {
  const { t } = useTranslation('settings-notifications');
  if (type === 'telegram' || type === 'discord' || type === 'ntfy') return <BrandLogo id={type} size={size} />;
  if (type === 'slack') return <SlackLogo size={size} />;
  const stroke = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  } as const;
  return type === 'email' ? (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label={t('types.email.label')} role="img">
      <rect x="3" y="5" width="18" height="14" rx="2.5" {...stroke} />
      <path d="m4 7 8 6 8-6" {...stroke} />
    </svg>
  ) : (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label={t('types.webhook.label')} role="img">
      <path d="M9 7.5a3 3 0 1 1 4.6 2.5L16.5 15" {...stroke} />
      <path d="M7.4 11.6 4.6 16.5A3 3 0 1 0 9 19h6" {...stroke} />
      <path d="M17 19a3 3 0 1 0-.5-5.95L13.6 8" {...stroke} />
    </svg>
  );
}

function ChannelIcon({ type }: { type: ChannelType }) {
  return (
    <span className="grid h-10 w-10 shrink-0 place-items-center rounded-tile border border-[var(--line)] bg-surface-2 text-[var(--text)]/80">
      <Glyph type={type} size={20} />
    </span>
  );
}

// ---------------- helpers ----------------

const parseTime = (s: string | null) => (s ? Date.parse(`${s.replace(' ', 'T')}Z`) : NaN);
const ago = (s: string | null) => formatRelativeTime(s, {}, '');

function useEventsSummary() {
  const { t } = useTranslation('settings-notifications');
  const label = useLabels();
  return (c: Channel, s: Settings) => {
    const keys = c.events === 'all' ? s.events.map((e) => e.key) : c.events;
    if (c.events === 'all' || keys.length === s.events.length) return { text: t('channels.allEvents'), title: '' };
    if (!keys.length) return { text: t('channels.noEvents'), title: '' };
    const groups = s.groups
      .filter((g) => s.events.some((e) => e.group === g && keys.includes(e.key)))
      .map((g) => label.group(s, g));
    const labels = s.events.filter((e) => keys.includes(e.key)).map(label.event);
    return {
      text: t('channels.someEvents', {
        count: keys.length,
        groups: `${groups.slice(0, 3).join(', ')}${groups.length > 3 ? '…' : ''}`,
      }),
      title: labels.join('\n'),
    };
  };
}

function Delivery({ c }: { c: Channel }) {
  const { t } = useTranslation('settings-notifications');
  const failed = !!c.lastError && (!c.lastOkAt || parseTime(c.lastErrorAt) >= parseTime(c.lastOkAt));
  if (failed)
    return (
      <span className="inline-flex items-center gap-1.5 text-[var(--bad-text)]">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--bad)]" aria-hidden />
        {t('channels.lastFailed', { when: ago(c.lastErrorAt) })}
      </span>
    );
  if (c.lastOkAt)
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--ok)]" aria-hidden />
        {t('channels.lastOk', { when: ago(c.lastOkAt) })}
      </span>
    );
  return <span>{t('channels.neverSent')}</span>;
}

// ---------------- page ----------------

export function NotificationsPage() {
  const { t } = useTranslation(['settings-notifications', 'common']);
  const label = useLabels();
  const eventsSummary = useEventsSummary();
  const { data, error, reload, setData } = usePoll(() => api<Settings>('/notifications'), 0);
  const [dialog, setDialog] = useState<{ edit?: Channel } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    setErr(null);
    setMsg(null);
    try {
      await fn();
      if (ok) setMsg(ok);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
      reload();
    }
  };
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const weekly = data.channels.filter((c) => c.enabled && (c.events === 'all' || c.events.includes('weekly_report')));

  const toggle = async (c: Channel, enabled: boolean) => {
    setData({ ...data, channels: data.channels.map((x) => (x.id === c.id ? { ...x, enabled } : x)) });
    await api(`/notifications/channels/${c.id}`, { method: 'PUT', body: { enabled } }).catch((e) =>
      setErr(errorText(e)),
    );
    reload();
  };

  return (
    <SettingsStack>
      <SettingsSection
        title={t('channels.title')}
        desc={
          <>
            {t('channels.desc')}
            <span className="mt-2 block text-xs">{t('channels.descServers')}</span>
          </>
        }
        aside={
          data.channels.length > 0 && (
            <Button variant="primary" onClick={() => setDialog({})}>
              {t('channels.add')}
            </Button>
          )
        }
      >
        {data.channels.length === 0 ? (
          <EmptyState
            size="compact"
            icon="bell"
            title={t('channels.empty')}
            description={t('channels.emptyHint')}
            action={{ label: t('channels.add'), onClick: () => setDialog({}) }}
          />
        ) : (
          <ul className="-my-1 divide-y divide-[var(--line)]">
            {data.channels.map((c) => {
              const ev = eventsSummary(c, data);
              const failed = !!c.lastError && (!c.lastOkAt || parseTime(c.lastErrorAt) >= parseTime(c.lastOkAt));
              return (
                <li
                  key={c.id}
                  className={`flex flex-wrap items-start gap-x-3 gap-y-2 py-3.5 ${c.enabled ? '' : 'opacity-60'}`}
                >
                  <ChannelIcon type={c.type} />
                  <div className="min-w-0 flex-1 basis-48">
                    <div className="flex min-w-0 items-baseline gap-2">
                      <span className="truncate text-sm font-medium">{c.name}</span>
                      <span className="shrink-0 text-xs text-muted">{label.type(c.type)}</span>
                    </div>
                    <div className="truncate text-sm text-muted">{c.target}</div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted">
                      <span title={ev.title}>{ev.text}</span>
                      <Delivery c={c} />
                    </div>
                    {failed && <div className="mt-1 text-xs break-words text-[var(--bad-text)]/90">{c.lastError}</div>}
                  </div>
                  <div className="ml-auto flex shrink-0 items-center gap-1.5">
                    <Button
                      className="!px-3 !py-1 !text-[13px]"
                      loading={busy === `test:${c.id}`}
                      onClick={() =>
                        act(
                          `test:${c.id}`,
                          () => api(`/notifications/channels/${c.id}/test`, { method: 'POST' }),
                          t('channels.testSent', { name: c.name }),
                        )
                      }
                    >
                      {t('common:actions.sendTest')}
                    </Button>
                    <Switch
                      checked={c.enabled}
                      onChange={(v) => toggle(c, v)}
                      label={t('channels.enabledLabel', { name: c.name })}
                    />
                    <Menu
                      label={t('channels.menuLabel', { name: c.name })}
                      items={[
                        { label: t('common:actions.edit'), onClick: () => setDialog({ edit: c }) },
                        {
                          label: t('common:actions.delete'),
                          danger: true,
                          onClick: async () =>
                            (await ask({
                              title: t('channels.deleteTitle', { name: c.name }),
                              body: t('channels.deleteBody'),
                              confirm: t('common:actions.delete'),
                            })) &&
                            act(
                              `rm:${c.id}`,
                              () => api(`/notifications/channels/${c.id}`, { method: 'DELETE' }),
                              t('channels.deleted'),
                            ),
                        },
                      ]}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {msg && <Notice tone="ok">{msg}</Notice>}
        <ErrorBox error={err} />
      </SettingsSection>

      <SettingsSection
        title={t('weekly.title')}
        desc={
          data.weeklyReport
            ? t('weekly.desc', {
                time: formatDate(new Date(2000, 0, 1, data.weeklyReport.hour), 'hourMinute'),
                tz: data.weeklyReport.tz,
              })
            : t('weekly.descDefault')
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 text-sm">
            {weekly.length ? (
              <>
                <span className="text-muted">{t('weekly.recipients')} </span>
                {formatList(weekly.map((c) => c.name))}
              </>
            ) : (
              <span className="text-muted">{t('weekly.none')}</span>
            )}
          </div>
          <Button
            loading={busy === 'report'}
            disabled={!weekly.length}
            onClick={() =>
              act('report', async () => {
                const r = await api<{ sent: number; failed: { name: string; error: string }[] }>(
                  '/notifications/weekly-report',
                  { method: 'POST' },
                );
                const sent = t('weekly.sent', { count: r.sent });
                const failed = r.failed.map((f) => `${f.name} (${f.error})`);
                setMsg(failed.length ? `${sent} ${t('weekly.failed', { channels: formatList(failed) })}` : sent);
              })
            }
          >
            {t('weekly.send')}
          </Button>
        </div>
      </SettingsSection>

      {data.locale && (data.locales?.length ?? 0) > 1 && (
        <SettingsSection title={t('language.title')} desc={t('language.desc')}>
          <Segmented
            label={t('language.title')}
            options={(data.locales ?? []).map((code) => ({ id: code, label: localeInfo(code).name }))}
            value={data.locale}
            onChange={(locale) =>
              act(
                'locale',
                () => api('/notifications/locale', { method: 'PUT', body: { locale } }),
                t('language.saved', { language: localeInfo(locale).name }),
              )
            }
          />
        </SettingsSection>
      )}

      {dialog && (
        <ChannelDialog
          s={data}
          edit={dialog.edit}
          onClose={() => setDialog(null)}
          onSaved={(text) => {
            setDialog(null);
            setErr(null);
            setMsg(text);
            reload();
          }}
        />
      )}
    </SettingsStack>
  );
}

// ---------------- add / edit ----------------

type Form = {
  name: string;
  // Telegram
  token: string;
  botName: string;
  botFrom: number | null;
  changeBot: boolean;
  chatId: string;
  chatName: string;
  // Email
  to: string;
  admins: boolean;
  // Discord, Slack, webhook
  url: string;
  secret: string;
  clearSecret: boolean;
  // ntfy
  server: string;
  topic: string;
  ntfyToken: string;
  clearToken: boolean;
};

const randomTopic = () =>
  `hangar-${Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 10)}`;

function ChannelDialog({
  s,
  edit,
  onClose,
  onSaved,
}: {
  s: Settings;
  edit?: Channel;
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const { t } = useTranslation(['settings-notifications', 'common']);
  const label = useLabels();
  const [step, setStep] = useState<1 | 2 | 3>(edit ? 2 : 1);
  const [type, setType] = useState<ChannelType | ''>(edit?.type ?? '');
  const [f, setF] = useState<Form>({
    name: edit?.name ?? '',
    token: '',
    botName: edit?.botName ?? '',
    botFrom: null,
    changeBot: false,
    chatId: '',
    chatName: edit?.chatName ?? '',
    to: (edit?.to ?? []).join(', '),
    admins: edit?.admins ?? false,
    url: '',
    secret: '',
    clearSecret: false,
    server: edit?.server ?? 'https://ntfy.sh',
    topic: edit?.topic ?? randomTopic(),
    ntfyToken: '',
    clearToken: false,
  });
  const allKeys = s.events.map((e) => e.key);
  const [events, setEvents] = useState<string[]>(edit ? (edit.events === 'all' ? allKeys : edit.events) : []);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => {
    setOk(null);
    setF((x) => ({ ...x, [k]: v }));
  };
  const bots = useMemo(() => {
    const seen = new Set<string>();
    return s.channels.filter(
      (c) => c.type === 'telegram' && c.botName && c.id !== edit?.id && !seen.has(c.botName) && seen.add(c.botName),
    );
  }, [s.channels, edit?.id]);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setErr(null);
    setOk(null);
    try {
      await fn();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const config = (): Record<string, unknown> => {
    switch (type) {
      case 'telegram':
        return {
          ...(f.token ? { token: f.token } : f.botFrom ? { botFrom: f.botFrom } : {}),
          ...(f.chatId ? { chatId: f.chatId, chatName: f.chatName } : {}),
        };
      case 'email':
        return { to: f.to, admins: f.admins };
      case 'discord':
      case 'slack':
        return f.url ? { url: f.url } : {};
      case 'webhook':
        return {
          ...(f.url ? { url: f.url } : {}),
          ...(f.secret ? { secret: f.secret } : f.clearSecret ? { secret: null } : {}),
        };
      case 'ntfy':
        return {
          server: f.server,
          topic: f.topic,
          ...(f.ntfyToken ? { token: f.ntfyToken } : f.clearToken ? { token: null } : {}),
        };
      default:
        return {};
    }
  };

  // What step 2 needs before the events (the server checks the rest).
  const missing = (): string | null => {
    if (type === 'telegram' && !f.chatId && !edit?.linked) return t('missing.chat');
    if ((type === 'discord' || type === 'slack' || type === 'webhook') && !f.url && !edit) return t('missing.url');
    if (type === 'email' && !f.to.trim() && !f.admins) return t('missing.recipients');
    if (type === 'ntfy' && !f.topic.trim()) return t('missing.topic');
    return null;
  };

  const test = () =>
    run('test', async () => {
      await api('/notifications/test', {
        method: 'POST',
        body: { id: edit?.id, type, name: f.name || undefined, config: config() },
      });
      setOk(t('dialog.testSent'));
    });

  const save = (e?: FormEvent) => {
    e?.preventDefault();
    run('save', async () => {
      const body = { type, name: f.name || undefined, config: config(), events };
      if (edit) await api(`/notifications/channels/${edit.id}`, { method: 'PUT', body });
      else await api('/notifications/channels', { method: 'POST', body });
      onSaved(edit ? t('dialog.saved') : t('dialog.added'));
    });
  };

  const next = () => {
    if (step === 1 && type) {
      setEvents(s.defaults[type] ?? []);
      setStep(2);
      return;
    }
    const m = missing();
    if (m) return setErr(m);
    setErr(null);
    setStep(3);
  };

  const steps = [t('dialog.steps.type'), t('dialog.steps.settings'), t('dialog.steps.events')];
  return (
    <Modal open onClose={onClose} title={edit ? `${edit.name} · ${label.type(edit.type)}` : t('dialog.addTitle')}>
      <ol className="mb-5 flex items-center gap-2 text-xs text-muted" aria-label={t('dialog.steps.label')}>
        {steps.map((stepLabel, i) => (
          <li key={i} className="flex items-center gap-2">
            {i > 0 && <span className="h-px w-4 bg-[var(--line-strong)]" aria-hidden />}
            <span
              aria-current={step === i + 1 ? 'step' : undefined}
              className={`inline-flex items-center gap-1.5 ${step === i + 1 ? 'font-medium text-[var(--text)]' : step > i + 1 ? 'text-[var(--text)]/70' : ''}`}
            >
              <span
                className={`grid h-5 w-5 place-items-center rounded-full border text-[11px] ${step === i + 1 ? 'border-[var(--accent-line)] text-[var(--accent-text)]' : 'border-[var(--line-strong)]'}`}
              >
                {i + 1}
              </span>
              {stepLabel}
            </span>
          </li>
        ))}
      </ol>

      <form className="space-y-4" onSubmit={(e) => (step === 3 ? save(e) : (e.preventDefault(), next()))}>
        {step === 1 && (
          <OptionCards
            label={t('dialog.typeLabel')}
            columns={2}
            value={type}
            onChange={(v) => setType(v)}
            options={TYPES.map((id) => ({
              id,
              label: (
                <span className="inline-flex items-center gap-2">
                  <Glyph type={id} size={16} />
                  {label.type(id)}
                </span>
              ),
              hint: t(`types.${id}.hint`),
            }))}
          />
        )}

        {step === 2 && type && (
          <>
            <Field label={t('common:fields.name')} hint={t('dialog.nameHint')}>
              <input
                value={f.name}
                onChange={(e) => set('name', e.target.value)}
                placeholder={label.type(type)}
                maxLength={60}
              />
            </Field>
            {type === 'telegram' && (
              <TelegramFields f={f} set={set} edit={edit} bots={bots} busy={busy} run={run} setOk={setOk} />
            )}
            {type === 'email' && (
              <>
                {!s.smtp.configured && (
                  <Notice tone="warn">
                    <Trans
                      t={t}
                      i18nKey="email.noSmtp"
                      components={{ link: <Link to="/settings/email" className="underline underline-offset-2" /> }}
                    />
                  </Notice>
                )}
                <Field label={t('email.to')} hint={t('email.toHint')}>
                  <textarea
                    rows={2}
                    value={f.to}
                    onChange={(e) => set('to', e.target.value)}
                    placeholder="ops@example.com, me@example.com" // i18n-ignore
                  />
                </Field>
                <Toggle
                  checked={f.admins}
                  onChange={(v) => set('admins', v)}
                  label={t('email.admins')}
                  hint={t('email.adminsHint')}
                />
              </>
            )}
            {(type === 'discord' || type === 'slack' || type === 'webhook') && (
              <Field
                label={t('webhook.url')}
                hint={
                  type === 'discord' ? (
                    <Trans
                      t={t}
                      i18nKey="webhook.discordHint"
                      components={{
                        a: (
                          <a
                            className="underline underline-offset-2"
                            href="https://support.discord.com/hc/articles/228383668"
                            target="_blank"
                            rel="noreferrer"
                          />
                        ),
                      }}
                    />
                  ) : type === 'slack' ? (
                    <Trans
                      t={t}
                      i18nKey="webhook.slackHint"
                      components={{
                        a: (
                          <a
                            className="underline underline-offset-2"
                            href="https://api.slack.com/messaging/webhooks"
                            target="_blank"
                            rel="noreferrer"
                          />
                        ),
                      }}
                    />
                  ) : (
                    t('webhook.jsonHint')
                  )
                }
              >
                <SecretInput
                  value={f.url}
                  onChange={(v) => set('url', v.trim())}
                  placeholder={
                    edit
                      ? t('webhook.savedPlaceholder', { target: edit.target })
                      : type === 'discord'
                        ? 'https://discord.com/api/webhooks/…'
                        : type === 'slack'
                          ? 'https://hooks.slack.com/services/…'
                          : 'https://…'
                  }
                />
              </Field>
            )}
            {type === 'webhook' && (
              <details className="group">
                <summary className="cursor-pointer text-xs text-muted select-none hover:text-strong">
                  {t('webhook.sampleTitle')}
                </summary>
                <CodeBlock lang="json" className="mt-2" maxHeight="16rem" code={webhookSample(t)} />
              </details>
            )}
            {type === 'webhook' && (
              <Field label={t('webhook.secret')} hint={t('webhook.secretHint')}>
                <div className="flex items-center gap-2">
                  <SecretInput
                    className="flex-1"
                    value={f.secret}
                    onChange={(v) => set('secret', v.trim())}
                    placeholder={edit?.signed ? t('dialog.keepSaved') : ''}
                  />
                  {edit?.signed && !f.secret && (
                    <Button type="button" variant="ghost" onClick={() => set('clearSecret', !f.clearSecret)}>
                      {f.clearSecret ? t('dialog.willRemove') : t('common:actions.remove')}
                    </Button>
                  )}
                </div>
              </Field>
            )}
            {type === 'ntfy' && (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label={t('common:fields.server')}>
                    <input
                      value={f.server}
                      onChange={(e) => set('server', e.target.value.trim())}
                      placeholder="https://ntfy.sh"
                    />
                  </Field>
                  <Field label={t('ntfy.topic')}>
                    <input value={f.topic} onChange={(e) => set('topic', e.target.value.trim())} maxLength={64} />
                  </Field>
                </div>
                <p className="text-xs text-muted">
                  <Trans
                    t={t}
                    i18nKey="ntfy.subscribe"
                    components={{
                      a: (
                        <a
                          className="underline underline-offset-2"
                          href="https://docs.ntfy.sh/subscribe/phone/"
                          target="_blank"
                          rel="noreferrer"
                        />
                      ),
                    }}
                  />
                </p>
                <Field label={t('ntfy.token')} hint={t('ntfy.tokenHint')}>
                  <div className="flex items-center gap-2">
                    <SecretInput
                      className="flex-1"
                      value={f.ntfyToken}
                      onChange={(v) => set('ntfyToken', v.trim())}
                      placeholder={edit?.hasToken ? t('dialog.keepSaved') : 'tk_…'}
                    />
                    {edit?.hasToken && !f.ntfyToken && (
                      <Button type="button" variant="ghost" onClick={() => set('clearToken', !f.clearToken)}>
                        {f.clearToken ? t('dialog.willRemove') : t('common:actions.remove')}
                      </Button>
                    )}
                  </div>
                </Field>
              </>
            )}
          </>
        )}

        {step === 3 && <EventPicker s={s} value={events} onChange={setEvents} type={type as ChannelType} />}

        <ErrorBox error={err} />
        {ok && <Notice tone="ok">{ok}</Notice>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-4">
          <div>
            {step > (edit ? 2 : 1) && (
              <Button type="button" variant="ghost" onClick={() => (setErr(null), setStep((step - 1) as 1 | 2))}>
                ← {t('common:actions.back')}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {step >= 2 && (
              <Button type="button" onClick={test} loading={busy === 'test'} disabled={!!missing()}>
                {t('common:actions.sendTest')}
              </Button>
            )}
            {step < 3 ? (
              <Button type="submit" variant="primary" disabled={step === 1 && !type}>
                {t('dialog.next')}
              </Button>
            ) : (
              <Button type="submit" variant="primary" loading={busy === 'save'} disabled={!events.length}>
                {edit ? t('common:actions.save') : t('dialog.submit')}
              </Button>
            )}
          </div>
        </div>
      </form>
    </Modal>
  );
}

function TelegramFields({
  f,
  set,
  edit,
  bots,
  busy,
  run,
  setOk,
}: {
  f: Form;
  set: <K extends keyof Form>(k: K, v: Form[K]) => void;
  edit?: Channel;
  bots: Channel[];
  busy: string | null;
  run: (key: string, fn: () => Promise<void>) => Promise<void>;
  setOk: (v: string | null) => void;
}) {
  const { t } = useTranslation('settings-notifications');
  const hasBot = !!f.botName && (!!f.token || f.botFrom !== null || (!!edit && !f.changeBot));
  const link = () =>
    run('link', async () => {
      const body = f.token ? { token: f.token } : f.botFrom ? { channel: f.botFrom } : { channel: edit?.id };
      const r = await api<{ chatId: string; chatName: string; botName: string }>('/notifications/telegram/link', {
        method: 'POST',
        body,
      });
      set('chatId', r.chatId);
      set('chatName', r.chatName);
      setOk(t('telegram.linked', { chat: r.chatName || t('telegram.chat') }));
    });
  const checkToken = (e?: FormEvent) => {
    e?.preventDefault();
    run('bot', async () => {
      const r = await api<{ botName: string }>('/notifications/telegram/bot', {
        method: 'POST',
        body: { token: f.token },
      });
      set('botName', r.botName);
      set('chatId', '');
    });
  };

  if (!hasBot)
    return (
      <div className="space-y-3">
        {bots.length > 0 && !f.token && (
          <div className="flex flex-wrap gap-2">
            {bots.map((b) => (
              <Button
                key={b.id}
                type="button"
                onClick={() => {
                  set('botFrom', b.id);
                  set('botName', b.botName ?? '');
                  set('changeBot', false);
                  set('chatId', '');
                }}
              >
                {t('telegram.useBot', { name: b.botName })}
              </Button>
            ))}
          </div>
        )}
        <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
          <li>
            <Trans
              t={t}
              i18nKey="telegram.step1"
              components={{
                a: (
                  <a
                    className="underline underline-offset-2"
                    href="https://t.me/BotFather"
                    target="_blank"
                    rel="noreferrer"
                  />
                ),
                code: <code />,
              }}
            />
          </li>
          <li>{t('telegram.step2')}</li>
        </ol>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <Field label={t('telegram.token')}>
              <SecretInput
                value={f.token}
                onChange={(v) => set('token', v.trim())}
                onKeyDown={(e) => e.key === 'Enter' && checkToken(e)}
                placeholder="123456789:AA…"
              />
            </Field>
          </div>
          <Button type="button" onClick={() => checkToken()} loading={busy === 'bot'} disabled={!f.token}>
            {t('telegram.verify')}
          </Button>
        </div>
      </div>
    );

  const linked = f.chatId || (edit?.linked && !f.changeBot && f.botFrom === null && !f.token);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-inner border border-[var(--line)] px-3.5 py-2.5 text-sm">
        <span className="min-w-0 break-words">
          <Trans t={t} i18nKey="telegram.bot" values={{ name: f.botName }} components={{ b: <b /> }} />
          {linked && <> → {f.chatName || t('telegram.chat')}</>}
        </span>
        <Button
          type="button"
          variant="ghost"
          className="!px-3 !py-1 !text-[13px]"
          onClick={() => {
            set('changeBot', true);
            set('botFrom', null);
            set('token', '');
            set('botName', '');
            set('chatId', '');
          }}
        >
          {t('telegram.changeBot')}
        </Button>
      </div>
      {!linked && (
        <Notice>
          <Trans t={t} i18nKey="telegram.start" values={{ name: f.botName }} components={{ b: <b /> }} />
        </Notice>
      )}
      <Button type="button" variant={linked ? 'secondary' : 'primary'} onClick={link} loading={busy === 'link'}>
        {linked ? t('telegram.relink') : t('telegram.link')}
      </Button>
    </div>
  );
}

function EventPicker({
  s,
  value,
  onChange,
  type,
}: {
  s: Settings;
  value: string[];
  onChange: (v: string[]) => void;
  type: ChannelType;
}) {
  const { t } = useTranslation('settings-notifications');
  const label = useLabels();
  const has = (k: string) => value.includes(k);
  const toggle = (keys: string[], on: boolean) =>
    onChange(on ? [...new Set([...value, ...keys])] : value.filter((k) => !keys.includes(k)));
  const quick: { id: 'recommended' | 'all' | 'none'; keys: string[] }[] = [
    { id: 'recommended', keys: s.defaults[type] ?? [] },
    { id: 'all', keys: s.events.map((e) => e.key) },
    { id: 'none', keys: [] },
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">{t('picker.question')}</p>
        <div className="flex gap-1.5">
          {quick.map((q) => {
            const on = q.keys.length === value.length && q.keys.every(has);
            return (
              <button key={q.id} type="button" onClick={() => onChange(q.keys)} className={chipClass(on)}>
                {t(`picker.quick.${q.id}`)}
              </button>
            );
          })}
        </div>
      </div>
      {s.groups.map((g) => {
        const items = s.events.filter((e) => e.group === g);
        if (!items.length) return null;
        const keys = items.map((e) => e.key);
        const all = keys.every(has);
        const some = keys.some(has);
        return (
          <fieldset key={g} className="space-y-1.5">
            <legend className="mb-1 flex w-full items-center gap-2 text-[13px] font-medium">
              <input
                type="checkbox"
                checked={all}
                ref={(el) => {
                  if (el) el.indeterminate = some && !all;
                }}
                onChange={(e) => toggle(keys, e.target.checked)}
                aria-label={t('picker.groupAll', { group: label.group(s, g) })}
              />
              {label.group(s, g)}
            </legend>
            {items.map((e) => (
              <label key={e.key} className="flex cursor-pointer items-start gap-2 pl-6 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={has(e.key)}
                  onChange={(x) => toggle([e.key], x.target.checked)}
                />
                <span className={has(e.key) ? '' : 'text-muted'}>{label.event(e)}</span>
              </label>
            ))}
          </fieldset>
        );
      })}
      {type !== 'email' && has('weekly_report') && s.channels.some((c) => c.type === 'email' && c.enabled) && (
        <p className="text-xs text-muted">{t('picker.weeklyHint')}</p>
      )}
    </div>
  );
}
