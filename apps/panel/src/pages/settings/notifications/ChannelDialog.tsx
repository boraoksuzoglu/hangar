// Adding or changing a channel.

import { useMemo, useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link } from 'react-router';
import { api, errorText } from '../../../lib/api.ts';
import {
  Button,
  ErrorBox,
  Field,
  Modal,
  Notice,
  OptionCards,
  SecretInput,
  Toggle,
} from '../../../components/ui/index.ts';
import { CodeBlock } from '../../../components/CodeBlock.tsx';
import { type ChannelType, type Settings, type Channel, useLabels } from './model.ts';
import { Glyph } from './ChannelIcon.tsx';
import { EventPicker } from './EventPicker.tsx';

// What a webhook receives (apps/agent/src/servers/notify-format.ts, webhookPayload),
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

const TYPES: ChannelType[] = ['telegram', 'email', 'discord', 'slack', 'ntfy', 'webhook'];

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

export function ChannelDialog({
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
