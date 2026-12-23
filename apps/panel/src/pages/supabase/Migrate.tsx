// Moving a project from supabase.com, or to it.

import { useState, type FormEvent, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api, errorText, type Project } from '../../lib/api.ts';
import { formatDate } from '../../i18n/format.ts';
import { useAppState } from '../../lib/app-state.ts';
import { BrandLogo } from '../../components/brands.tsx';
import {
  Button,
  Card,
  ErrorBox,
  Field,
  LoadGate,
  Notice,
  SecretInput,
  ServerPicker,
  SettingsSection,
  Spinner,
  Tabs,
  tabClass,
  usePoll,
} from '../../components/ui/index.ts';

type CloudProject = { ref: string; name: string; region: string; status: string; createdAt: string; postgres: string };
type Step = { at: string; text: string; tone?: 'ok' | 'warn' | 'error' };
type Job = {
  id: string;
  kind: 'import' | 'export';
  ref: string;
  project: string;
  status: 'running' | 'done' | 'partial' | 'failed';
  startedAt: string;
  finishedAt?: string;
  steps: Step[];
  todo: string[];
  error?: string;
};
type State = { hasToken: boolean; projects: CloudProject[]; error: string | null; jobs: Job[] };

// A step of the page: the title above, the content in a card (SettingsSection, wide).
function Section({ title, desc, children }: { title: string; desc?: ReactNode; children: ReactNode }) {
  return (
    <SettingsSection wide title={title} desc={desc}>
      {children}
    </SettingsSection>
  );
}

export function MigratePage() {
  const { t } = useTranslation('migrate');
  const { data, error, reload } = usePoll(() => api<State>('/migrate'), 0);
  const [mode, setMode] = useState<'import' | 'export'>('import');
  const running = data?.jobs.find((j) => j.status === 'running');
  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-3 text-4xl font-light tracking-tight">
          <BrandLogo id="supabase" size={30} /> {t('title')}
        </h1>
        <p className="text-sm text-muted">{t('desc')}</p>
      </div>
      {data ? <ErrorBox error={error} /> : <LoadGate error={error} onRetry={reload} />}
      {data && (
        <>
          <TokenSection s={data} onChange={reload} />
          {data.hasToken && (
            <>
              <AiHint />
              <Tabs>
                <button
                  type="button"
                  className={tabClass({ isActive: mode === 'import' })}
                  onClick={() => setMode('import')}
                >
                  {t('tabs.import')}
                </button>
                <button
                  type="button"
                  className={tabClass({ isActive: mode === 'export' })}
                  onClick={() => setMode('export')}
                >
                  {t('tabs.export')}
                </button>
              </Tabs>
              {data.error && <ErrorBox error={data.error} />}
              {running ? (
                <Notice tone="warn">{t('running')}</Notice>
              ) : mode === 'import' ? (
                <ImportForm cloud={data.projects} onStarted={reload} />
              ) : (
                <ExportForm cloud={data.projects} onStarted={reload} />
              )}
            </>
          )}
          {data.jobs.length > 0 && <Jobs jobs={data.jobs} onDone={reload} />}
        </>
      )}
    </div>
  );
}

function TokenSection({ s, onChange }: { s: State; onChange: () => void }) {
  const { t } = useTranslation(['migrate', 'common']);
  const [tok, setTok] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api('/migrate/token', { method: 'PUT', body: { token: tok } });
      setTok('');
      onChange();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  if (s.hasToken)
    return (
      <Card className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
        <span>
          <Trans
            t={t}
            i18nKey="token.connected"
            count={s.projects.length}
            values={{ count: s.projects.length }}
            components={{ num: <span className="num" /> }}
          />
        </span>
        <Button
          variant="ghost"
          onClick={async () => {
            await api('/migrate/token', { method: 'DELETE' });
            onChange();
          }}
        >
          {t('token.disconnect')}
        </Button>
      </Card>
    );
  return (
    <Section
      title={t('token.title')}
      desc={
        <Trans
          t={t}
          i18nKey="token.desc"
          components={{
            tokens: (
              <a
                className="underline"
                href="https://supabase.com/dashboard/account/tokens"
                target="_blank"
                rel="noreferrer"
              />
            ),
          }}
        />
      }
    >
      <form className="flex flex-wrap gap-2" onSubmit={save}>
        <SecretInput className="min-w-0 flex-1" value={tok} onChange={(v) => setTok(v.trim())} placeholder="sbp_…" />
        <Button variant="primary" type="submit" loading={busy} disabled={!tok}>
          {t('common:actions.save')}
        </Button>
      </form>
      <ErrorBox error={err} />
    </Section>
  );
}

function AiHint() {
  const { t } = useTranslation('migrate');
  return (
    <Notice>
      <Trans t={t} i18nKey="ai" components={{ b: <b />, mcp: <Link to="/settings/ai" className="underline" /> }} />
    </Notice>
  );
}

function Password({ value, onChange, hint }: { value: string; onChange: (v: string) => void; hint: string }) {
  const { t } = useTranslation('migrate');
  return (
    <Field label={t('password')} hint={hint}>
      <SecretInput value={value} onChange={onChange} />
    </Field>
  );
}

function ImportForm({ cloud, onStarted }: { cloud: CloudProject[]; onStarted: () => void }) {
  const { t } = useTranslation(['migrate', 'common']);
  const { state } = useAppState();
  const [ref, setRef] = useState('');
  const [pw, setPw] = useState('');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [server, setServer] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pick = (r: string) => {
    setRef(r);
    const p = cloud.find((x) => x.ref === r);
    if (p) {
      setName(p.name);
      setSlug(
        p.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^[^a-z]+|-+$/g, '')
          .slice(0, 32),
      );
    }
  };
  return (
    <Section title={t('import.title')} desc={t('import.desc')}>
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          try {
            await api('/migrate/import', { method: 'POST', body: { ref, dbPassword: pw, name, slug, server } });
            setPw('');
            onStarted();
          } catch (e2) {
            setErr(errorText(e2));
          } finally {
            setBusy(false);
          }
        }}
      >
        <CloudPicker cloud={cloud} value={ref} onChange={pick} />
        <Password value={pw} onChange={setPw} hint={t('import.passwordHint')} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('import.name')}>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field
            label={t('common:fields.shortName')}
            hint={state.domainSuffix ? `${slug || t('import.slugExample')}.${state.domainSuffix}` : undefined}
          >
            <input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
          </Field>
        </div>
        <ServerPicker value={server} onChange={setServer} hint={t('import.serverHint')} />
        <Notice>{t('import.notice')}</Notice>
        <ErrorBox error={err} />
        <div className="flex justify-end">
          <Button variant="primary" type="submit" loading={busy} disabled={!ref || !pw || !slug}>
            {t('start')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

function ExportForm({ cloud, onStarted }: { cloud: CloudProject[]; onStarted: () => void }) {
  const { t } = useTranslation(['migrate', 'common']);
  const { data } = usePoll(() => api<{ projects: Project[] }>('/projects'), 0);
  const [project, setProject] = useState('');
  const [ref, setRef] = useState('');
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const running = (data?.projects ?? []).filter((p) => p.status === 'running');
  return (
    <Section title={t('export.title')} desc={t('export.desc')}>
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          try {
            await api('/migrate/export', { method: 'POST', body: { project, ref, dbPassword: pw } });
            setPw('');
            onStarted();
          } catch (e2) {
            setErr(errorText(e2));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label={t('export.project')}>
          <select value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">{t('common:actions.select')}</option>
            {running.map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.name} ({p.slug})
              </option>
            ))}
          </select>
        </Field>
        <CloudPicker cloud={cloud} value={ref} onChange={setRef} label={t('export.target')} />
        <Password value={pw} onChange={setPw} hint={t('export.passwordHint')} />
        <Notice>{t('export.notice')}</Notice>
        <ErrorBox error={err} />
        <div className="flex justify-end">
          <Button variant="primary" type="submit" loading={busy} disabled={!project || !ref || !pw}>
            {t('start')}
          </Button>
        </div>
      </form>
    </Section>
  );
}

function CloudPicker({
  cloud,
  value,
  onChange,
  label,
}: {
  cloud: CloudProject[];
  value: string;
  onChange: (v: string) => void;
  label?: string;
}) {
  const { t } = useTranslation(['migrate', 'common']);
  return (
    <Field label={label ?? t('cloudProject')}>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t('common:actions.select')}</option>
        {cloud.map((p) => (
          <option key={p.ref} value={p.ref} disabled={p.status !== 'ACTIVE_HEALTHY'}>
            {t('cloudOption', { name: p.name, region: p.region, version: p.postgres.split('.')[0] || '?' })}
            {p.status !== 'ACTIVE_HEALTHY' ? ` (${p.status})` : ''}
          </option>
        ))}
      </select>
    </Field>
  );
}

const TONE: Record<string, string> = {
  ok: 'text-[var(--accent-text)]',
  warn: 'text-[var(--warn-text)]',
  error: 'text-[var(--bad)]',
};

function Jobs({ jobs, onDone }: { jobs: Job[]; onDone: () => void }) {
  const { t } = useTranslation('migrate');
  const [open, setOpen] = useState<string | null>(jobs[0]?.id ?? null);
  return (
    <Section title={t('jobs.title')}>
      <div className="space-y-2">
        {jobs.map((j) => (
          <JobRow
            key={j.id}
            job={j}
            open={open === j.id}
            onToggle={() => setOpen(open === j.id ? null : j.id)}
            onDone={onDone}
          />
        ))}
      </div>
    </Section>
  );
}

function JobRow({
  job,
  open,
  onToggle,
  onDone,
}: {
  job: Job;
  open: boolean;
  onToggle: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation('migrate');
  const { data } = usePoll(
    async () => {
      const j = (await api<{ job: Job }>(`/migrate/jobs/${job.id}`)).job;
      if (j.status !== 'running' && job.status === 'running') onDone();
      return j;
    },
    job.status === 'running' ? 3000 : 0,
    [job.id, job.status],
  );
  const j = data ?? job;
  const badge = t(`jobs.status.${j.status}`);
  return (
    <div className="rounded-inner border border-line">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left text-sm"
      >
        <span className="flex items-center gap-2">
          {j.status === 'running' && <Spinner />}
          {t(j.kind === 'import' ? 'jobs.importTitle' : 'jobs.exportTitle', { ref: j.ref, project: j.project })}
        </span>
        <span className="text-xs text-muted">
          {badge} · {formatDate(j.startedAt)}
        </span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-line px-4 py-3">
          <ol className="space-y-1 font-mono text-xs">
            {j.steps.map((s, i) => (
              <li key={i} className={s.tone ? TONE[s.tone] : 'text-muted'}>
                <span className="mr-2 opacity-50">{formatDate(s.at, 'time')}</span>
                {s.text}
              </li>
            ))}
          </ol>
          {j.todo.length > 0 && j.status !== 'running' && (
            <Notice tone="warn">
              <div className="mb-1 font-medium">{t('jobs.todo')}</div>
              <ul className="list-disc space-y-1 pl-5">
                {j.todo.map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
              </ul>
            </Notice>
          )}
          {j.kind === 'import' && j.status !== 'running' && (
            <Link to={`/projects/${j.project}`} className="text-sm underline">
              {t('jobs.openProject')}
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
