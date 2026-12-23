// The app's Jobs tab: cron jobs and background workers.
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { formatDate } from '../../i18n/format.ts';
import {
  ask,
  Button,
  chipClass,
  Card,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  LogBox,
  Modal,
  Notice,
  SettingsSection,
  Toggle,
  usePoll,
} from '../../components/ui/index.ts';

type Job = {
  id: number;
  kind: 'cron' | 'worker';
  name: string;
  command: string;
  schedule: string;
  tz: string;
  enabled: number;
  memory: string;
  last_run: string | null;
  last_status: string;
  last_output: string;
  next: string[];
};
type Worker = { name: string; state: string; status: string };

type Preset = 'nightly' | 'hourly' | 'quarterHour' | 'monday' | 'monthly';
const PRESETS: { id: Preset; expr: string }[] = [
  { id: 'nightly', expr: '0 3 * * *' },
  { id: 'hourly', expr: '0 * * * *' },
  { id: 'quarterHour', expr: '*/15 * * * *' },
  { id: 'monday', expr: '0 9 * * 1' },
  { id: 'monthly', expr: '0 0 1 * *' },
];
const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const fmt = (s: string) => formatDate(s);

// The server's result of the last run: ok, timeout, error or "exit <code>".
type KnownResult = 'ok' | 'timeout' | 'error';
const isKnownResult = (s: string): s is KnownResult => s === 'ok' || s === 'timeout' || s === 'error';

// Laravel's own background processes, offered while the app has none like it.
const LARAVEL_WORKERS = [
  { id: 'queue', command: 'php artisan queue:work --tries=3 --max-time=3600', like: /artisan\s+(queue:|horizon)/ },
  { id: 'scheduler', command: 'php artisan schedule:work', like: /artisan\s+schedule:/ },
] as const;

export function JobsTab({ slug, live, framework }: { slug: string; live: boolean; framework?: string | null }) {
  const { t } = useTranslation(['jobs', 'common']);
  const { data, error, reload } = usePoll(() => api<{ jobs: Job[]; workers: Worker[] }>(`/apps/${slug}/jobs`), 10_000, [
    slug,
  ]);
  const [edit, setEdit] = useState<Partial<Job> | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [logs, setLogs] = useState<{ title: string; text: string } | null>(null);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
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
  const crons = data.jobs.filter((j) => j.kind === 'cron');
  const workers = data.jobs.filter((j) => j.kind === 'worker');
  const offered =
    framework === 'laravel' ? LARAVEL_WORKERS.filter((w) => !data.jobs.some((j) => w.like.test(j.command))) : [];
  const wstate = (name: string) => data.workers.find((w) => w.name === name);
  const result = (s: string) => {
    if (s === 'running') return t('result.running');
    if (isKnownResult(s)) return t(`result.${s}`);
    const exit = /^exit (-?\d+)$/.exec(s);
    return exit ? t('result.exit', { code: exit[1] }) : s;
  };
  return (
    <div className="space-y-8">
      {!live && <Notice tone="warn">{t('notLive')}</Notice>}
      <ErrorBox error={err} />
      {offered.length > 0 && (
        <Notice>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="font-medium">{t('laravel.title')}</div>
              <div className="text-muted">{t('laravel.desc')}</div>
            </div>
            <div className="flex flex-wrap gap-2">
              {offered.map((w) => (
                <Button
                  key={w.id}
                  onClick={() =>
                    setEdit({ kind: 'worker', name: w.id, command: w.command, memory: '256m', enabled: 1 })
                  }
                >
                  {t(`laravel.${w.id}`)}
                </Button>
              ))}
            </div>
          </div>
        </Notice>
      )}
      <SettingsSection
        wide
        plain
        title={t('cron.title')}
        desc={t('cron.desc')}
        aside={
          <Button
            onClick={() => setEdit({ kind: 'cron', schedule: '0 3 * * *', tz: localTz, memory: '256m', enabled: 1 })}
          >
            {t('cron.add')}
          </Button>
        }
      >
        <Card className="divide-y divide-[var(--line)]">
          {crons.length === 0 && (
            <EmptyState size="compact" icon="clock" title={t('cron.empty')} description={t('cron.emptyHint')} />
          )}
          {crons.map((j) => (
            <div key={j.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
              <div className="min-w-0">
                <div className="font-medium">
                  {j.name} <code className="ml-2 text-xs text-muted">{j.schedule}</code>{' '}
                  <span className="text-xs text-muted">{j.tz}</span>
                  {!j.enabled && (
                    <span className="ml-2 rounded-pill bg-surface-4 px-1.5 text-[10px] text-muted">{t('off')}</span>
                  )}
                </div>
                <div className="truncate font-mono text-xs text-muted">$ {j.command}</div>
                <div className="text-xs text-muted">
                  {j.last_run ? (
                    <>
                      {t('lastRun', { time: fmt(j.last_run) })} ·{' '}
                      <button
                        type="button"
                        className={
                          j.last_status === 'ok'
                            ? 'text-[var(--accent-text)]'
                            : j.last_status === 'running'
                              ? ''
                              : 'text-[var(--bad)]'
                        }
                        onClick={() =>
                          setLogs({ title: t('lastOutput', { name: j.name }), text: j.last_output || t('noOutput') })
                        }
                      >
                        {result(j.last_status)} ↗
                      </button>
                    </>
                  ) : (
                    t('neverRun')
                  )}
                  {j.next[0] && <> · {t('nextRun', { time: fmt(j.next[0]) })}</>}
                </div>
              </div>
              <div className="flex gap-1">
                <Button
                  variant="ghost"
                  loading={busy === `r${j.id}`}
                  disabled={!live || j.last_status === 'running'}
                  onClick={() => act(`r${j.id}`, () => api(`/apps/${slug}/jobs/${j.id}/run`, { method: 'POST' }))}
                >
                  {t('cron.runNow')}
                </Button>
                <Button variant="ghost" onClick={() => setEdit(j)}>
                  {t('common:actions.edit')}
                </Button>
                <Button
                  variant="ghost"
                  onClick={async () =>
                    (await ask({
                      title: t('common:confirm.delete', { name: j.name }),
                      confirm: t('common:actions.delete'),
                    })) && act(`d${j.id}`, () => api(`/apps/${slug}/jobs/${j.id}`, { method: 'DELETE' }))
                  }
                >
                  {t('common:actions.delete')}
                </Button>
              </div>
            </div>
          ))}
        </Card>
      </SettingsSection>
      <SettingsSection
        wide
        plain
        title={t('workers.title')}
        desc={t('workers.desc')}
        aside={
          <Button onClick={() => setEdit({ kind: 'worker', memory: '256m', enabled: 1 })}>{t('workers.add')}</Button>
        }
      >
        <Card className="divide-y divide-[var(--line)]">
          {workers.length === 0 && (
            <EmptyState size="compact" icon="layers" title={t('workers.empty')} description={t('workers.emptyHint')} />
          )}
          {workers.map((j) => {
            const w = wstate(j.name);
            return (
              <div key={j.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
                <div className="min-w-0">
                  <div className="font-medium">
                    <span style={{ color: w?.state === 'running' ? 'var(--ok)' : 'var(--bad)' }}>●</span> {j.name}
                    <span className="ml-2 text-xs text-muted">
                      {!j.enabled ? t('off') : w ? w.status : t('workers.notStarted')}
                    </span>
                  </div>
                  <div className="truncate font-mono text-xs text-muted">$ {j.command}</div>
                </div>
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    onClick={() =>
                      act(`l${j.id}`, async () =>
                        setLogs({
                          title: t('workers.logsTitle', { name: j.name }),
                          text:
                            (await api<{ text: string }>(`/apps/${slug}/workers/${j.name}/logs?lines=300`)).text ||
                            t('emptyOutput'),
                        }),
                      )
                    }
                  >
                    {t('common:fields.logs')}
                  </Button>
                  <Button variant="ghost" onClick={() => setEdit(j)}>
                    {t('common:actions.edit')}
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={async () =>
                      (await ask({
                        title: t('common:confirm.delete', { name: j.name }),
                        confirm: t('common:actions.delete'),
                      })) && act(`d${j.id}`, () => api(`/apps/${slug}/jobs/${j.id}`, { method: 'DELETE' }))
                    }
                  >
                    {t('common:actions.delete')}
                  </Button>
                </div>
              </div>
            );
          })}
        </Card>
      </SettingsSection>

      {edit && (
        <JobForm slug={slug} job={edit} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), reload())} />
      )}
      <Modal open={!!logs} onClose={() => setLogs(null)} title={logs?.title ?? ''}>
        <LogBox>{logs?.text}</LogBox>
      </Modal>
    </div>
  );
}

function JobForm({
  slug,
  job,
  onClose,
  onSaved,
}: {
  slug: string;
  job: Partial<Job>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation(['jobs', 'common']);
  const [f, setF] = useState({
    name: job.name ?? '',
    command: job.command ?? '',
    schedule: job.schedule ?? '',
    tz: job.tz ?? localTz,
    memory: job.memory ?? '256m',
    enabled: job.enabled !== 0,
  });
  const [preview, setPreview] = useState<{ valid: boolean; next: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const cron = job.kind === 'cron';
  useEffect(() => {
    if (!cron) return;
    const timer = setTimeout(
      () =>
        api<{ valid: boolean; next: string[] }>(
          `/cron/preview?expr=${encodeURIComponent(f.schedule)}&tz=${encodeURIComponent(f.tz)}`,
        )
          .then(setPreview)
          .catch(() => {}),
      300,
    );
    return () => clearTimeout(timer);
  }, [f.schedule, f.tz, cron]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const body = { ...f, kind: job.kind };
      if (job.id) await api(`/apps/${slug}/jobs/${job.id}`, { method: 'PATCH', body });
      else await api(`/apps/${slug}/jobs`, { method: 'POST', body });
      onSaved();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={job.id ? t('form.editTitle', { name: job.name }) : cron ? t('form.newCron') : t('form.newWorker')}
    >
      <form className="space-y-4" onSubmit={save}>
        {!job.id && (
          <Field label={t('common:fields.name')}>
            <input
              value={f.name}
              onChange={(e) => setF({ ...f, name: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })}
              placeholder={cron ? t('form.namePlaceholderCron') : t('form.namePlaceholderWorker')}
            />
          </Field>
        )}
        <Field label={t('form.command')} hint={t('form.commandHint')}>
          <input
            className="font-mono"
            value={f.command}
            onChange={(e) => setF({ ...f, command: e.target.value })}
            placeholder={cron ? 'npm run cleanup' : 'node worker.js'} // i18n-ignore
          />
        </Field>
        {cron && (
          <>
            <div className="flex flex-wrap gap-1.5">
              {PRESETS.map((p) => (
                <button
                  key={p.expr}
                  type="button"
                  onClick={() => setF({ ...f, schedule: p.expr })}
                  aria-pressed={f.schedule === p.expr}
                  className={chipClass(f.schedule === p.expr)}
                >
                  {t(`presets.${p.id}`)}
                </button>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
              <Field label={t('form.schedule')} hint={t('form.scheduleHint')}>
                <input
                  className="font-mono"
                  value={f.schedule}
                  onChange={(e) => setF({ ...f, schedule: e.target.value })}
                />
              </Field>
              <Field label={t('form.timezone')}>
                <input value={f.tz} onChange={(e) => setF({ ...f, tz: e.target.value.trim() })} />
              </Field>
            </div>
            {preview && (
              <div className={`text-xs ${preview.valid ? 'text-muted' : 'text-[var(--bad)]'}`}>
                {preview.valid
                  ? t('form.next', { times: preview.next.map((n) => fmt(n)).join(' · ') })
                  : t('form.invalid')}
              </div>
            )}
          </>
        )}
        <Field label={t('common:fields.memory')}>
          <select value={f.memory} onChange={(e) => setF({ ...f, memory: e.target.value })}>
            {['128m', '256m', '512m', '1g', '2g'].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </Field>
        <Toggle checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label={t('form.enabled')} />
        <ErrorBox error={err} />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button variant="primary" type="submit" loading={busy}>
            {t('common:actions.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
