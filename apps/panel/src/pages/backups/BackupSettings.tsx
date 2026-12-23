// Settings → Backups: where they go, the key, how often.

import { useState, type FormEvent, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { formatDate, formatDuration } from '../../i18n/format.ts';
import { makeAgeKeyPair } from '../../lib/agekey.ts';
import { RestoreDrillSection } from './RestoreDrill.tsx';
import { LostServerSection } from './LostServer.tsx';
import { BrandLogo } from '../../components/brands.tsx';
import {
  Button,
  Dot,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Notice,
  SecretInput,
  SettingsSection,
  SettingsStack,
  Toggle,
  usePoll,
  isReadyApp,
  servicePath,
} from '../../components/ui/index.ts';

type Freq = 'off' | 'daily' | '12h' | '6h';
type Target = {
  configured: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  hasSecret: boolean;
  recipient: string;
};
type Last = { status: string; started_at: string; finished_at: string | null; message: string } | null;
type Item = {
  key: string;
  kind: 'project' | 'service' | 'app';
  slug: string;
  name: string;
  template?: string;
  category?: string;
  status: string;
  override: Freq | null;
  frequency: Freq;
  lastOk: string | null;
  last: Last;
};
type Data = {
  settings: { time: string; frequency: Freq; items: Record<string, Freq>; hangar: boolean };
  target: Target | null;
  items: Item[];
  hangar: Last;
  next: Record<string, string>;
  running: boolean;
};

const FREQS: Freq[] = ['off', 'daily', '12h', '6h'];
// Frequency → its key under `freq.` and `items.defaultFreq.`.
const FREQ_KEY = { off: 'off', daily: 'daily', '12h': 'every12h', '6h': 'every6h' } as const satisfies Record<
  Freq,
  string
>;
const when = (d: string | null | undefined) => formatDate(d, 'dayTime');
const KEY_FILE = 'hangar-backup.agekey';
// HH:MM UTC <-> the browser's local time.
const toLocal = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  const d = new Date(Date.UTC(2026, 0, 1, h, m));
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const toUtc = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  const d = new Date(2026, 0, 1, h, m);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};

function Section({
  title,
  desc,
  right,
  children,
}: {
  title: string;
  desc?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <SettingsSection title={title} desc={desc} aside={right}>
      {children}
    </SettingsSection>
  );
}

export function BackupSettingsPage() {
  const { data, error, reload } = usePoll(() => api<Data>('/backup-settings'), 0);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  return (
    <SettingsStack>
      <TargetSection target={data.target} onSaved={reload} />
      <ScheduleSection d={data} onSaved={reload} />
      <ItemsSection d={data} onSaved={reload} />
      <VerifySection configured={!!data.target?.configured} />
      <RestoreDrillSection configured={!!data.target?.configured} />
      <LostServerSection />
    </SettingsStack>
  );
}

function TargetSection({ target, onSaved }: { target: Target | null; onSaved: () => void }) {
  const { t } = useTranslation(['settings-backups', 'common']);
  const [f, setF] = useState({
    endpoint: target?.endpoint ?? '',
    region: target?.region || 'auto',
    bucket: target?.bucket ?? '',
    accessKeyId: target?.accessKeyId ?? '',
    secretAccessKey: '',
    recipient: target?.recipient ?? '',
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  // Per-server test results (only shown when there are joined servers).
  const [tested, setTested] = useState<{ name: string; ok: boolean; entries?: number; error?: string }[] | null>(null);
  const [newKey, setNewKey] = useState(false);
  const set = (k: keyof typeof f, v: string) => {
    setOk(null);
    setTested(null);
    setF({ ...f, [k]: v });
  };
  const call = async (what: 'test' | 'save', e?: FormEvent) => {
    e?.preventDefault();
    setBusy(what);
    setErr(null);
    setOk(null);
    setTested(null);
    try {
      if (what === 'test') {
        const r = await api<{
          entries: number;
          servers?: { name: string; ok: boolean; entries?: number; error?: string }[];
        }>('/backup-target/test', { method: 'POST', body: f });
        if (r.servers && r.servers.length > 1) setTested(r.servers);
        else setOk(t('target.testOk', { count: r.entries }));
      } else {
        await api('/backup-target', { method: 'PUT', body: f });
        setOk(t('target.saved'));
        onSaved();
      }
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(null);
    }
  };
  const generate = async () => {
    setErr(null);
    try {
      const k = await makeAgeKeyPair();
      // The private key goes straight to a file on this computer.
      const blob = new Blob(
        [
          `# ${t('target.keyFile.note')}\n# ${t('target.keyFile.publicKey', { recipient: k.recipient })}\n${k.identity}\n`,
        ],
        { type: 'text/plain' },
      );
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = KEY_FILE;
      a.click();
      URL.revokeObjectURL(a.href);
      set('recipient', k.recipient);
      setNewKey(true);
    } catch (e) {
      setErr(t('target.keygenFailed', { error: errorText(e) }));
    }
  };
  return (
    <Section
      title={t('target.title')}
      desc={t('target.desc')}
      right={
        target?.configured ? (
          <span className="flex items-center gap-2 text-xs">
            <Dot color="var(--ok)" size={6} /> {t('target.configured')}
          </span>
        ) : (
          <span className="flex items-center gap-2 text-xs text-[var(--warn)]">
            <Dot color="var(--warn)" size={6} /> {t('target.notConfigured')}
          </span>
        )
      }
    >
      <form className="space-y-4" onSubmit={(e) => call('save', e)}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('target.fields.endpoint')} hint={t('target.fields.endpointHint')}>
            <input
              value={f.endpoint}
              onChange={(e) => set('endpoint', e.target.value.trim())}
              placeholder="https://…"
            />
          </Field>
          <div className="grid grid-cols-[1fr_120px] gap-3">
            <Field label={t('target.fields.bucket')}>
              <input
                value={f.bucket}
                onChange={(e) => set('bucket', e.target.value.trim())}
                placeholder={t('target.fields.bucketPlaceholder')}
              />
            </Field>
            <Field label={t('target.fields.region')} hint={t('target.fields.regionHint')}>
              <input value={f.region} onChange={(e) => set('region', e.target.value.trim())} />
            </Field>
          </div>
          <Field label={t('target.fields.accessKeyId')}>
            <input
              value={f.accessKeyId}
              onChange={(e) => set('accessKeyId', e.target.value.trim())}
              autoComplete="off"
            />
          </Field>
          <Field
            label={t('target.fields.secretAccessKey')}
            hint={target?.hasSecret ? t('target.fields.secretSaved') : undefined}
          >
            <SecretInput
              value={f.secretAccessKey}
              onChange={(v) => set('secretAccessKey', v.trim())}
              placeholder={target?.hasSecret ? '••••••••' : ''}
            />
          </Field>
        </div>
        <div className="space-y-2 border-t border-line pt-4">
          <Field label={t('target.fields.recipient')} hint={t('target.fields.recipientHint')}>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                value={f.recipient}
                onChange={(e) => set('recipient', e.target.value.trim())}
                placeholder="age1…"
                className="font-mono !text-xs"
              />
              <Button type="button" onClick={generate}>
                {t('target.generate')}
              </Button>
            </div>
          </Field>
          {newKey && (
            <Notice tone="warn">
              <Trans t={t} i18nKey="target.newKey" values={{ file: KEY_FILE }} components={{ b: <b /> }} />
            </Notice>
          )}
        </div>
        <ErrorBox error={err} />
        {ok && <Notice tone="ok">{ok}</Notice>}
        {tested && (
          <Notice tone={tested.every((x) => x.ok) ? 'ok' : 'warn'}>
            {tested.map((x) => (
              <div key={x.name}>
                {x.ok ? '✓' : '✗'} {x.name}: {x.ok ? t('target.testOkServer', { count: x.entries ?? 0 }) : x.error}
              </div>
            ))}
          </Notice>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={() => call('test')} loading={busy === 'test'}>
            {t('target.test')}
          </Button>
          <Button variant="primary" type="submit" loading={busy === 'save'}>
            {t('common:actions.save')}
          </Button>
        </div>
        <p className="text-xs text-muted">{t('target.retention')}</p>
      </form>
    </Section>
  );
}

function ScheduleSection({ d, onSaved }: { d: Data; onSaved: () => void }) {
  const { t } = useTranslation(['settings-backups', 'common']);
  const [time, setTime] = useState(toLocal(d.settings.time));
  const [freq, setFreq] = useState<Freq>(d.settings.frequency);
  const [hangar, setHangar] = useState(d.settings.hangar);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const dirty = time !== toLocal(d.settings.time) || freq !== d.settings.frequency || hangar !== d.settings.hangar;
  return (
    <Section
      title={t('schedule.title')}
      desc={t('schedule.desc')}
      right={
        <Button
          loading={busy === 'run'}
          disabled={d.running || !d.target?.configured}
          onClick={async () => {
            setBusy('run');
            setErr(null);
            try {
              await api('/backups/run-nightly', { method: 'POST' });
              setMsg(t('schedule.started'));
            } catch (e) {
              setErr(errorText(e));
            } finally {
              setBusy(null);
            }
          }}
        >
          {d.running ? t('schedule.running') : t('schedule.runAll')}
        </Button>
      }
    >
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label={t('schedule.time')}>
          <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
        </Field>
        <Field label={t('schedule.frequency')} hint={t('schedule.frequencyHint')}>
          <select value={freq} onChange={(e) => setFreq(e.target.value as Freq)}>
            {FREQS.map((k) => (
              <option key={k} value={k}>
                {t(`freq.${FREQ_KEY[k]}`)}
              </option>
            ))}
          </select>
        </Field>
        <div className="space-y-1.5 pt-1">
          <div className="eyebrow">{t('schedule.next')}</div>
          <div className="text-sm">{freq === 'off' ? '—' : when(d.next[freq] ?? d.next.daily)}</div>
        </div>
      </div>
      <Toggle checked={hangar} onChange={setHangar} label={t('schedule.hangar')} hint={t('schedule.hangarHint')} />
      {d.hangar && (
        <div className="text-xs text-muted">
          {t(
            d.hangar.status === 'ok'
              ? d.hangar.message
                ? 'schedule.lastHangar.partial'
                : 'schedule.lastHangar.ok'
              : d.hangar.status === 'running'
                ? 'schedule.lastHangar.running'
                : 'schedule.lastHangar.error',
            { time: when(d.hangar.finished_at ?? d.hangar.started_at), message: d.hangar.message },
          )}
          {d.hangar.status === 'ok' && d.hangar.message && (
            <div className="mt-1 whitespace-pre-line text-[var(--warn-text)]">{d.hangar.message}</div>
          )}
        </div>
      )}
      <ErrorBox error={err} />
      {msg && <Notice tone="ok">{msg}</Notice>}
      <div className="flex justify-end">
        <Button
          variant="primary"
          disabled={!dirty}
          loading={busy === 'save'}
          onClick={async () => {
            setBusy('save');
            setErr(null);
            try {
              await api('/backup-settings', { method: 'PUT', body: { time: toUtc(time), frequency: freq, hangar } });
              setMsg(t('schedule.saved'));
              onSaved();
            } catch (e) {
              setErr(errorText(e));
            } finally {
              setBusy(null);
            }
          }}
        >
          {t('common:actions.save')}
        </Button>
      </div>
    </Section>
  );
}

function ItemsSection({ d, onSaved }: { d: Data; onSaved: () => void }) {
  const { t } = useTranslation(['settings-backups', 'common']);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const change = async (key: string, v: string) => {
    setBusy(key);
    setErr(null);
    try {
      const items: Record<string, string> = { ...d.settings.items };
      if (v === 'default') delete items[key];
      else items[key] = v;
      await api('/backup-settings', { method: 'PUT', body: { items } });
      onSaved();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Section title={t('items.title')} desc={t('items.desc')}>
      {d.items.length === 0 ? (
        <EmptyState size="compact" icon="backup" title={t('items.empty')} description={t('items.emptyHint')} />
      ) : (
        // Wide: three columns; phones: name on top, last backup and frequency below.
        <div className="text-sm">
          <div className="hidden grid-cols-[minmax(0,1fr)_9rem_12rem] gap-4 border-b border-line pb-2 text-xs text-muted sm:grid">
            <div>{t('common:fields.name')}</div>
            <div>{t('items.lastBackup')}</div>
            <div>{t('items.frequency')}</div>
          </div>
          {d.items.map((it) => (
            <div
              key={it.key}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 border-b border-line py-2.5 last:border-0 sm:grid-cols-[minmax(0,1fr)_9rem_12rem]"
            >
              <Link
                to={
                  it.kind === 'project'
                    ? `/projects/${it.slug}/backups`
                    : it.kind === 'app'
                      ? `/apps/${it.slug}/folders`
                      : servicePath(it)
                }
                className="col-span-2 flex min-w-0 items-center gap-2.5 hover:underline sm:col-span-1"
              >
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-tile bg-surface-2">
                  <BrandLogo id={it.kind === 'project' ? 'supabase' : (it.template ?? '')} size={15} />
                </span>
                <span className="truncate">{it.name}</span>
                <span className="text-xs text-muted">
                  {t(
                    it.kind === 'project'
                      ? 'kinds.project'
                      : it.kind === 'app'
                        ? 'kinds.appFolders'
                        : isReadyApp(it)
                          ? 'kinds.app'
                          : 'kinds.service',
                  )}
                </span>
              </Link>
              <div className="min-w-0 text-xs text-muted sm:text-sm">
                {it.last ? (
                  <span className="flex items-center gap-2">
                    <Dot
                      color={
                        it.last.status === 'ok'
                          ? 'var(--ok)'
                          : it.last.status === 'running'
                            ? 'var(--warn)'
                            : 'var(--bad)'
                      }
                      size={6}
                    />
                    {when(it.last.finished_at ?? it.last.started_at)}
                    {it.last.status === 'error' && (
                      <span className="truncate text-[var(--bad)]" title={it.last.message}>
                        {t('items.error')}
                      </span>
                    )}
                  </span>
                ) : (
                  t('items.none')
                )}
              </div>
              <select
                aria-label={t('items.frequencyOf', { name: it.name })}
                value={it.override ?? 'default'}
                onChange={(e) => change(it.key, e.target.value)}
                disabled={busy === it.key}
                className="!w-44 !py-1.5 text-xs sm:!w-full"
              >
                <option value="default">{t(`items.defaultFreq.${FREQ_KEY[d.settings.frequency]}`)}</option>
                {FREQS.map((k) => (
                  <option key={k} value={k}>
                    {t(`freq.${FREQ_KEY[k]}`)}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>
      )}
      <ErrorBox error={err} />
    </Section>
  );
}

type VCheck = { name: string; ok: boolean; detail: string };
type VResult = {
  key: string;
  kind: 'project' | 'service' | 'app';
  slug: string;
  source: string;
  ok: boolean;
  checks: VCheck[];
  at: string;
  durationMs: number;
};
type VView = {
  weekly: boolean;
  hasKey: boolean;
  lastRun: string | null;
  running: { done: number; total: number } | null;
  results: VResult[];
};

function VerifySection({ configured }: { configured: boolean }) {
  const { t } = useTranslation(['settings-backups', 'common']);
  const [poll, setPoll] = useState(0);
  const { data, reload } = usePoll(() => api<VView>('/backup-verify'), poll);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!data) return null;
  if (data.running && poll === 0) setPoll(4000);
  if (!data.running && poll !== 0) setPoll(0);
  const act = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    setErr(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const readFile = async (f: File | undefined) => f && setKey(await f.text());
  return (
    <Section title={t('verify.title')} desc={t('verify.desc')}>
      {data.results.length > 0 && (
        <div className="space-y-2">
          {data.results.map((r) => (
            <details key={r.key} className="rounded-row border border-line px-3 py-2 text-sm">
              <summary className="flex cursor-pointer items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <Dot color={r.ok ? 'var(--ok)' : 'var(--bad)'} />
                  {r.slug}{' '}
                  <span className="text-xs text-muted">
                    {t(r.kind === 'app' ? 'kinds.appFolders' : `kinds.${r.kind}`)}
                  </span>
                </span>
                <span className="text-xs text-muted">
                  {r.ok ? t('verify.ok') : t('verify.failed')} · {formatDate(r.at)}
                </span>
              </summary>
              <ul className="mt-2 space-y-1 text-xs">
                <li className="text-muted">
                  {t('verify.source', { source: r.source, duration: formatDuration(r.durationMs) })}
                </li>
                {r.checks.map((c, i) => (
                  <li key={i} className={c.ok ? '' : 'text-[var(--bad)]'}>
                    {c.ok ? '✓' : '✗'} {c.name}: {c.detail}
                  </li>
                ))}
              </ul>
            </details>
          ))}
        </div>
      )}
      {data.running && <Notice>{t('verify.running', { done: data.running.done, total: data.running.total })}</Notice>}
      {!configured && !data.running && <Notice>{t('notSetUp')}</Notice>}
      <div className="space-y-2">
        <textarea
          rows={2}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder={data.hasKey ? t('verify.keyStored') : t('verify.keyPlaceholder', { file: KEY_FILE })}
          className="font-mono text-xs"
        />
        <input type="file" accept=".agekey,.txt" onChange={(e) => readFile(e.target.files?.[0])} className="text-xs" />
      </div>
      <Toggle
        checked={data.weekly}
        onChange={(v) =>
          act('weekly', () =>
            api('/backup-verify/settings', {
              method: 'PUT',
              body: v ? { weekly: true, identity: key || undefined } : { weekly: false, removeKey: true },
            }),
          )
        }
        label={t('verify.weekly')}
        hint={t('verify.weeklyHint')}
      />
      <ErrorBox error={err} />
      <div className="flex justify-end">
        <Button
          variant="primary"
          loading={busy === 'run' || !!data.running}
          disabled={!configured || (!key && !data.hasKey)}
          onClick={() =>
            act('run', () =>
              api('/backup-verify/run', { method: 'POST', body: { identity: key || undefined } }).then(() =>
                setKey(''),
              ),
            )
          }
        >
          {t('verify.run')}
        </Button>
      </div>
    </Section>
  );
}
