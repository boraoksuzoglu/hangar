// Settings → Notifications: the channels alerts go to (Telegram, email,
// Discord, Slack, ntfy, a JSON webhook), each with the events it takes, and
// the weekly report. Server side: apps/server/src/monitoring/notify.ts.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { formatDate, formatList, formatRelativeTime } from '../../i18n/format.ts';
import {
  ask,
  Button,
  EmptyState,
  ErrorBox,
  LoadGate,
  Menu,
  Notice,
  SettingsSection,
  SettingsStack,
  Switch,
  usePoll,
} from '../../components/ui/index.ts';
import { Segmented } from '../../components/Segmented.tsx';
import { localeInfo } from '../../i18n/locales.ts';
import { useLabels, type Channel, type Settings } from './notifications/model.ts';
import { ChannelIcon } from './notifications/ChannelIcon.tsx';
import { ChannelDialog } from './notifications/ChannelDialog.tsx';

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
