// i18n-pending: settings-notifications — strings here are not translated yet; translate them, then delete this line.
// Ayarlar → Bildirimler: the channels alerts go to (Telegram, e-mail,
// Discord, Slack, ntfy, a JSON webhook), each with the events it takes, and
// the weekly report. Server side: apps/server/src/notify.ts.

import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api } from '../api.ts';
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

// What a webhook receives (apps/agent/src/notify-format.ts, webhookPayload).
const WEBHOOK_SAMPLE = JSON.stringify(
  {
    source: 'hangar',
    panel: 'https://panel.example.com',
    event: 'deploy_failed',
    severity: 'critical',
    title: 'Deploy başarısız: web',
    body: 'Build adımı hata verdi.',
    link: 'https://panel.example.com/apps/web',
    fields: [
      { name: 'Uygulama', value: 'web' },
      { name: 'Sürüm', value: '3f2a9c1' },
    ],
    text: 'Deploy başarısız: web\nBuild adımı hata verdi.\nUygulama: web\nSürüm: 3f2a9c1',
    at: '2026-12-11T09:30:00.000Z',
  },
  null,
  2,
);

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
  defaults: Record<ChannelType, string[]>;
  smtp: { configured: boolean };
  weeklyReport?: { tz: string; hour: number; lastSent: string | null };
};

const TYPES: { id: ChannelType; label: string; hint: string }[] = [
  { id: 'telegram', label: 'Telegram', hint: 'Kendi botunla bir sohbete ya da gruba' },
  { id: 'email', label: 'E-posta', hint: 'Ortak SMTP ile seçtiğin adreslere' },
  { id: 'discord', label: 'Discord', hint: 'Kanal webhook’u, renkli kartlar' },
  { id: 'slack', label: 'Slack', hint: 'Incoming webhook ile bir kanala' },
  { id: 'ntfy', label: 'ntfy', hint: 'Telefona anlık bildirim' },
  { id: 'webhook', label: 'Webhook', hint: 'Kendi sistemine JSON (n8n, Zapier…)' },
];
const typeLabel = (t: ChannelType) => TYPES.find((x) => x.id === t)?.label ?? t;

// ---------------- icons ----------------

function SlackLogo({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" role="img" aria-label="Slack">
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
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label="E-posta" role="img">
      <rect x="3" y="5" width="18" height="14" rx="2.5" {...stroke} />
      <path d="m4 7 8 6 8-6" {...stroke} />
    </svg>
  ) : (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label="Webhook" role="img">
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
function ago(s: string | null) {
  const t = parseTime(s);
  if (Number.isNaN(t)) return '';
  const m = Math.round((Date.now() - t) / 60_000);
  return m < 1
    ? 'az önce'
    : m < 60
      ? `${m} dk önce`
      : m < 1440
        ? `${Math.round(m / 60)} sa önce`
        : `${Math.round(m / 1440)} gün önce`;
}

function eventsSummary(c: Channel, s: Settings) {
  const keys = c.events === 'all' ? s.events.map((e) => e.key) : c.events;
  if (c.events === 'all' || keys.length === s.events.length) return { text: 'Tüm olaylar', title: '' };
  if (!keys.length) return { text: 'Olay seçilmedi', title: '' };
  const groups = s.groups.filter((g) => s.events.some((e) => e.group === g && keys.includes(e.key)));
  const labels = s.events.filter((e) => keys.includes(e.key)).map((e) => e.label);
  return {
    text: `${keys.length} olay · ${groups.slice(0, 3).join(', ')}${groups.length > 3 ? '…' : ''}`,
    title: labels.join('\n'),
  };
}

function Delivery({ c }: { c: Channel }) {
  const failed = !!c.lastError && (!c.lastOkAt || parseTime(c.lastErrorAt) >= parseTime(c.lastOkAt));
  if (failed)
    return (
      <span className="inline-flex items-center gap-1.5 text-[var(--bad-text)]">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--bad)]" aria-hidden />
        Son gönderim başarısız · {ago(c.lastErrorAt)}
      </span>
    );
  if (c.lastOkAt)
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--ok)]" aria-hidden />
        Son gönderim {ago(c.lastOkAt)}
      </span>
    );
  return <span>Henüz gönderim yok</span>;
}

// ---------------- page ----------------

export function NotificationsPage() {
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
      setErr((e as Error).message);
    } finally {
      setBusy(null);
      reload();
    }
  };
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const weekly = data.channels.filter((c) => c.enabled && (c.events === 'all' || c.events.includes('weekly_report')));

  const toggle = async (c: Channel, enabled: boolean) => {
    setData({ ...data, channels: data.channels.map((x) => (x.id === c.id ? { ...x, enabled } : x)) });
    await api(`/notifications/channels/${c.id}`, { method: 'PUT', body: { enabled } }).catch((e) => setErr(e.message));
    reload();
  };

  return (
    <SettingsStack>
      <SettingsSection
        title="Kanallar"
        desc={
          <>
            Bildirimlerin gideceği yerler. Her kanal hangi olayları alacağını kendisi seçer.
            <span className="mt-2 block text-xs">
              Ana sunucuya ulaşılamazsa bağlı sunucular “Sunucuya ulaşılamıyor” olayını alan kanallara kendileri yazar
              (e-posta hariç).
            </span>
          </>
        }
        aside={
          data.channels.length > 0 && (
            <Button variant="primary" onClick={() => setDialog({})}>
              + Kanal ekle
            </Button>
          )
        }
      >
        {data.channels.length === 0 ? (
          <EmptyState
            size="compact"
            icon="bell"
            title="Henüz kanal yok"
            description="Kesintiler, başarısız deploy'lar ve yedek sorunları için bir kanal ekle: Telegram, e-posta, Discord, Slack, ntfy ya da webhook."
            action={{ label: '+ Kanal ekle', onClick: () => setDialog({}) }}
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
                      <span className="shrink-0 text-xs text-muted">{typeLabel(c.type)}</span>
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
                          `Test mesajı gönderildi: ${c.name}.`,
                        )
                      }
                    >
                      Test gönder
                    </Button>
                    <Switch checked={c.enabled} onChange={(v) => toggle(c, v)} label={`${c.name} açık`} />
                    <Menu
                      label={`${c.name} işlemleri`}
                      items={[
                        { label: 'Düzenle', onClick: () => setDialog({ edit: c }) },
                        {
                          label: 'Sil',
                          danger: true,
                          onClick: async () =>
                            (await ask({
                              title: `“${c.name}” kanalı silinsin mi?`,
                              body: 'Bu kanala artık bildirim gönderilmez.',
                              confirm: 'Sil',
                            })) &&
                            act(
                              `rm:${c.id}`,
                              () => api(`/notifications/channels/${c.id}`, { method: 'DELETE' }),
                              'Kanal silindi.',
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
        title="Haftalık rapor"
        desc={
          data.weeklyReport
            ? `Her pazartesi ${String(data.weeklyReport.hour).padStart(2, '0')}:00 (${data.weeklyReport.tz}): sunucular, yedekler, güncellemeler ve geçen haftanın özeti.`
            : 'Her pazartesi sabahı sunucular, yedekler ve geçen haftanın özeti.'
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 text-sm">
            {weekly.length ? (
              <>
                <span className="text-muted">Alan kanallar: </span>
                {weekly.map((c) => c.name).join(', ')}
              </>
            ) : (
              <span className="text-muted">
                Haftalık raporu alan bir kanal yok. Bir kanalın olaylarına “Haftalık sağlık raporu”nu ekle.
              </span>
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
                setMsg(
                  `Rapor ${r.sent} kanala gönderildi.${r.failed.length ? ` Gönderilemedi: ${r.failed.map((f) => `${f.name} (${f.error})`).join(', ')}` : ''}`,
                );
              })
            }
          >
            Şimdi gönder
          </Button>
        </div>
      </SettingsSection>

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
  // E-mail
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
      setErr((e as Error).message);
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
    if (type === 'telegram' && !f.chatId && !edit?.linked) return 'Önce sohbeti bağla.';
    if ((type === 'discord' || type === 'slack' || type === 'webhook') && !f.url && !edit)
      return 'Webhook adresini gir.';
    if (type === 'email' && !f.to.trim() && !f.admins) return 'En az bir alıcı gir ya da “Tüm yöneticiler”i seç.';
    if (type === 'ntfy' && !f.topic.trim()) return 'Konu adı gir.';
    return null;
  };

  const test = () =>
    run('test', async () => {
      await api('/notifications/test', {
        method: 'POST',
        body: { id: edit?.id, type, name: f.name || undefined, config: config() },
      });
      setOk('Test mesajı gönderildi.');
    });

  const save = (e?: FormEvent) => {
    e?.preventDefault();
    run('save', async () => {
      const body = { type, name: f.name || undefined, config: config(), events };
      if (edit) await api(`/notifications/channels/${edit.id}`, { method: 'PUT', body });
      else await api('/notifications/channels', { method: 'POST', body });
      onSaved(edit ? 'Kanal kaydedildi.' : 'Kanal eklendi.');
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

  const steps = ['Tür', 'Ayarlar', 'Olaylar'];
  return (
    <Modal open onClose={onClose} title={edit ? `${edit.name} · ${typeLabel(edit.type)}` : 'Kanal ekle'}>
      <ol className="mb-5 flex items-center gap-2 text-xs text-muted" aria-label="Adımlar">
        {steps.map((label, i) => (
          <li key={label} className="flex items-center gap-2">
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
              {label}
            </span>
          </li>
        ))}
      </ol>

      <form className="space-y-4" onSubmit={(e) => (step === 3 ? save(e) : (e.preventDefault(), next()))}>
        {step === 1 && (
          <OptionCards
            label="Kanal türü"
            columns={2}
            value={type}
            onChange={(v) => setType(v)}
            options={TYPES.map((t) => ({
              id: t.id,
              label: (
                <span className="inline-flex items-center gap-2">
                  <Glyph type={t.id} size={16} />
                  {t.label}
                </span>
              ),
              hint: t.hint,
            }))}
          />
        )}

        {step === 2 && type && (
          <>
            <Field label="Ad" hint="Listede görünür (ör. #alerts, Ekip telefonu).">
              <input
                value={f.name}
                onChange={(e) => set('name', e.target.value)}
                placeholder={typeLabel(type)}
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
                    E-postalar ortak SMTP ile gönderilir ve henüz ayarlı değil.{' '}
                    <Link to="/settings/email" className="underline underline-offset-2">
                      E-posta ayarları
                    </Link>
                  </Notice>
                )}
                <Field label="Alıcılar" hint="Virgülle ayır (en fazla 20). HTML ve düz metin olarak gider.">
                  <textarea
                    rows={2}
                    value={f.to}
                    onChange={(e) => set('to', e.target.value)}
                    placeholder="ops@example.com, me@example.com"
                  />
                </Field>
                <Toggle
                  checked={f.admins}
                  onChange={(v) => set('admins', v)}
                  label="Tüm yöneticiler"
                  hint="Panelin yöneticilerine de gönder (yeni yöneticiler dahil)."
                />
              </>
            )}
            {(type === 'discord' || type === 'slack' || type === 'webhook') && (
              <Field
                label="Webhook adresi"
                hint={
                  type === 'discord' ? (
                    <>
                      Kanal ayarları → Entegrasyonlar → Webhook’lar → Yeni Webhook → adresi kopyala.{' '}
                      <a
                        className="underline underline-offset-2"
                        href="https://support.discord.com/hc/articles/228383668"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Nasıl?
                      </a>
                    </>
                  ) : type === 'slack' ? (
                    <>
                      Bir Slack uygulamasında Incoming Webhooks’u aç ve kanala ekle.{' '}
                      <a
                        className="underline underline-offset-2"
                        href="https://api.slack.com/messaging/webhooks"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Nasıl?
                      </a>
                    </>
                  ) : (
                    'Her bildirim bu adrese JSON olarak POST edilir: title, body, severity, event, link, fields, text.'
                  )
                }
              >
                <SecretInput
                  value={f.url}
                  onChange={(v) => set('url', v.trim())}
                  placeholder={
                    edit
                      ? `Kayıtlı (${edit.target}). Değiştirmek için yeni adres gir.`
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
                  Örnek istek gövdesi
                </summary>
                <CodeBlock lang="json" className="mt-2" maxHeight="16rem" code={WEBHOOK_SAMPLE} />
              </details>
            )}
            {type === 'webhook' && (
              <Field
                label="İmza anahtarı (isteğe bağlı)"
                hint="Doluysa her isteğe X-Hangar-Signature: sha256=HMAC(anahtar, zaman.gövde) ve X-Hangar-Timestamp eklenir."
              >
                <div className="flex items-center gap-2">
                  <SecretInput
                    className="flex-1"
                    value={f.secret}
                    onChange={(v) => set('secret', v.trim())}
                    placeholder={edit?.signed ? 'Kayıtlı. Boş bırakırsan değişmez.' : ''}
                  />
                  {edit?.signed && !f.secret && (
                    <Button type="button" variant="ghost" onClick={() => set('clearSecret', !f.clearSecret)}>
                      {f.clearSecret ? 'Kaldırılacak' : 'Kaldır'}
                    </Button>
                  )}
                </div>
              </Field>
            )}
            {type === 'ntfy' && (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Sunucu">
                    <input
                      value={f.server}
                      onChange={(e) => set('server', e.target.value.trim())}
                      placeholder="https://ntfy.sh"
                    />
                  </Field>
                  <Field label="Konu">
                    <input value={f.topic} onChange={(e) => set('topic', e.target.value.trim())} maxLength={64} />
                  </Field>
                </div>
                <p className="text-xs text-muted">
                  Telefona ntfy uygulamasını kur ve bu konuya abone ol. ntfy.sh’de konular herkese açıktır: tahmin
                  edilmesi zor bir ad seç.{' '}
                  <a
                    className="underline underline-offset-2"
                    href="https://docs.ntfy.sh/subscribe/phone/"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Nasıl?
                  </a>
                </p>
                <Field label="Erişim token’ı (isteğe bağlı)" hint="Korumalı bir konu ya da kendi sunucun için.">
                  <div className="flex items-center gap-2">
                    <SecretInput
                      className="flex-1"
                      value={f.ntfyToken}
                      onChange={(v) => set('ntfyToken', v.trim())}
                      placeholder={edit?.hasToken ? 'Kayıtlı. Boş bırakırsan değişmez.' : 'tk_…'}
                    />
                    {edit?.hasToken && !f.ntfyToken && (
                      <Button type="button" variant="ghost" onClick={() => set('clearToken', !f.clearToken)}>
                        {f.clearToken ? 'Kaldırılacak' : 'Kaldır'}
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
                ← Geri
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {step >= 2 && (
              <Button type="button" onClick={test} loading={busy === 'test'} disabled={!!missing()}>
                Test gönder
              </Button>
            )}
            {step < 3 ? (
              <Button type="submit" variant="primary" disabled={step === 1 && !type}>
                İleri
              </Button>
            ) : (
              <Button type="submit" variant="primary" loading={busy === 'save'} disabled={!events.length}>
                {edit ? 'Kaydet' : 'Kanalı ekle'}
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
      setOk(`Bağlandı: ${r.chatName || 'sohbet'}. Sohbete bir onay mesajı gönderildi.`);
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
                @{b.botName} botunu kullan
              </Button>
            ))}
          </div>
        )}
        <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
          <li>
            Telegram’da{' '}
            <a className="underline underline-offset-2" href="https://t.me/BotFather" target="_blank" rel="noreferrer">
              @BotFather
            </a>
            ’a <code>/newbot</code> yaz ve bota bir ad ver.
          </li>
          <li>Verilen token’ı aşağıya yapıştır.</li>
        </ol>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <Field label="Bot token">
              <SecretInput
                value={f.token}
                onChange={(v) => set('token', v.trim())}
                onKeyDown={(e) => e.key === 'Enter' && checkToken(e)}
                placeholder="123456789:AA…"
              />
            </Field>
          </div>
          <Button type="button" onClick={() => checkToken()} loading={busy === 'bot'} disabled={!f.token}>
            Doğrula
          </Button>
        </div>
      </div>
    );

  const linked = f.chatId || (edit?.linked && !f.changeBot && f.botFrom === null && !f.token);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-inner border border-[var(--line)] px-3.5 py-2.5 text-sm">
        <span className="min-w-0 break-words">
          Bot: <b>@{f.botName}</b>
          {linked && <> → {f.chatName || 'sohbet'}</>}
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
          Botu değiştir
        </Button>
      </div>
      {!linked && (
        <Notice>
          Telegram’da <b>@{f.botName}</b> botunu aç ve <b>Start</b>’a bas. Grup için botu gruba ekleyip bir mesaj yaz.
          Sonra sohbeti bağla.
        </Notice>
      )}
      <Button type="button" variant={linked ? 'secondary' : 'primary'} onClick={link} loading={busy === 'link'}>
        {linked ? 'Sohbeti yeniden bağla' : 'Sohbeti bağla'}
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
  const has = (k: string) => value.includes(k);
  const toggle = (keys: string[], on: boolean) =>
    onChange(on ? [...new Set([...value, ...keys])] : value.filter((k) => !keys.includes(k)));
  const quick: { label: string; keys: string[] }[] = [
    { label: 'Önerilen', keys: s.defaults[type] ?? [] },
    { label: 'Tümü', keys: s.events.map((e) => e.key) },
    { label: 'Hiçbiri', keys: [] },
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">Bu kanal hangi olaylarda bildirim alsın?</p>
        <div className="flex gap-1.5">
          {quick.map((q) => {
            const on = q.keys.length === value.length && q.keys.every(has);
            return (
              <button key={q.label} type="button" onClick={() => onChange(q.keys)} className={chipClass(on)}>
                {q.label}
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
                aria-label={`${g}: hepsi`}
              />
              {g}
            </legend>
            {items.map((e) => (
              <label key={e.key} className="flex cursor-pointer items-start gap-2 pl-6 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={has(e.key)}
                  onChange={(x) => toggle([e.key], x.target.checked)}
                />
                <span className={has(e.key) ? '' : 'text-muted'}>{e.label}</span>
              </label>
            ))}
          </fieldset>
        );
      })}
      {type !== 'email' && has('weekly_report') && s.channels.some((c) => c.type === 'email' && c.enabled) && (
        <p className="text-xs text-muted">
          Haftalık rapor uzun bir mesajdır; e-posta kanalın varsa orada okumak daha rahat.
        </p>
      )}
    </div>
  );
}
