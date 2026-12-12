// i18n-pending: migrate — strings here are not translated yet; translate them, then delete this line.
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, type Project } from '../api.ts';
import { useAppState } from '../App.tsx';
import { BrandLogo } from '../brands.tsx';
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
} from '../ui.tsx';

type CloudProject = { ref: string; name: string; region: string; status: string; createdAt: string; postgres: string };
type Step = { at: string; text: string; tone?: 'ok' | 'warn' | 'error' };
type Job = {
  id: string;
  kind: 'import' | 'export';
  ref: string;
  project: string;
  status: 'running' | 'done' | 'failed';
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
  const { data, error, reload } = usePoll(() => api<State>('/migrate'), 0);
  const [mode, setMode] = useState<'import' | 'export'>('import');
  const running = data?.jobs.find((j) => j.status === 'running');
  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-3 text-4xl font-light tracking-tight">
          <BrandLogo id="supabase" size={30} /> Taşıma
        </h1>
        <p className="text-sm text-muted">
          Projeleri supabase.com ile Hangar arasında taşı: veritabanı, kullanıcılar, dosyalar, Edge Functions ve Auth
          ayarları.
        </p>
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
                  supabase.com → Hangar
                </button>
                <button
                  type="button"
                  className={tabClass({ isActive: mode === 'export' })}
                  onClick={() => setMode('export')}
                >
                  Hangar → supabase.com
                </button>
              </Tabs>
              {data.error && <ErrorBox error={data.error} />}
              {running ? (
                <Notice tone="warn">Bir taşıma sürüyor. Bitince yenisini başlatabilirsin.</Notice>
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
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (s.hasToken)
    return (
      <Card className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
        <span>
          supabase.com hesabı bağlı · <span className="num">{s.projects.length}</span> proje
        </span>
        <Button
          variant="ghost"
          onClick={async () => {
            await api('/migrate/token', { method: 'DELETE' });
            onChange();
          }}
        >
          Bağlantıyı kaldır
        </Button>
      </Card>
    );
  return (
    <Section
      title="supabase.com hesabını bağla"
      desc={
        <>
          <a
            className="underline"
            href="https://supabase.com/dashboard/account/tokens"
            target="_blank"
            rel="noreferrer"
          >
            supabase.com → Account → Access Tokens
          </a>{' '}
          sayfasında bir anahtar oluştur ve buraya yapıştır. Şifreli saklanır.
        </>
      }
    >
      <form className="flex flex-wrap gap-2" onSubmit={save}>
        <SecretInput className="min-w-0 flex-1" value={tok} onChange={(v) => setTok(v.trim())} placeholder="sbp_…" />
        <Button variant="primary" type="submit" loading={busy} disabled={!tok}>
          Kaydet
        </Button>
      </form>
      <ErrorBox error={err} />
    </Section>
  );
}

function AiHint() {
  return (
    <Notice>
      <b>Yapay zekâyla taşı:</b>{' '}
      <Link to="/settings/ai" className="underline">
        MCP ile bağlı
      </Link>{' '}
      bir asistanda “move_from_supabase” ya da “move_to_supabase” komutunu kullan. Asistan taşımayı başlatır, sonucu
      doğrular ve eksik ayarları seninle tamamlar.
    </Notice>
  );
}

function Password({ value, onChange, hint }: { value: string; onChange: (v: string) => void; hint: string }) {
  return (
    <Field label="Veritabanı şifresi" hint={hint}>
      <SecretInput value={value} onChange={onChange} />
    </Field>
  );
}

function ImportForm({ cloud, onStarted }: { cloud: CloudProject[]; onStarted: () => void }) {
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
    <Section
      title="supabase.com projesini Hangar'a al"
      desc="Yeni bir proje oluşturulur. supabase.com projesi yalnızca okunur, değişmez."
    >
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
            setErr((e2 as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <CloudPicker cloud={cloud} value={ref} onChange={pick} />
        <Password
          value={pw}
          onChange={setPw}
          hint="supabase.com → Project Settings → Database. Unuttuysan orada sıfırlayabilirsin."
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Proje adı">
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Kısa ad" hint={state.domainSuffix ? `${slug || 'kisa-ad'}.${state.domainSuffix}` : undefined}>
            <input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
          </Field>
        </div>
        <ServerPicker value={server} onChange={setServer} hint="Yeni proje bu sunucuda oluşturulur." />
        <Notice>
          Edge Function sırları, OAuth ve SMTP şifreleri, loglar ve yedekler aktarılmaz; sırlar için sonunda bir liste
          gösterilir. Kullanıcılar bir kez yeniden giriş yapar, şifreleri değişmez.
        </Notice>
        <ErrorBox error={err} />
        <div className="flex justify-end">
          <Button variant="primary" type="submit" loading={busy} disabled={!ref || !pw || !slug}>
            Taşımayı başlat
          </Button>
        </div>
      </form>
    </Section>
  );
}

function ExportForm({ cloud, onStarted }: { cloud: CloudProject[]; onStarted: () => void }) {
  const { data } = usePoll(() => api<{ projects: Project[] }>('/projects'), 0);
  const [project, setProject] = useState('');
  const [ref, setRef] = useState('');
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const running = (data?.projects ?? []).filter((p) => p.status === 'running');
  return (
    <Section
      title="Hangar projesini supabase.com'a gönder"
      desc="Önce supabase.com'da aynı ya da daha yeni Postgres sürümüyle boş bir proje oluştur. Kaynak proje değişmez."
    >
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
            setErr((e2 as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="Hangar projesi">
          <select value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">Seç…</option>
            {running.map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.name} ({p.slug})
              </option>
            ))}
          </select>
        </Field>
        <CloudPicker cloud={cloud} value={ref} onChange={setRef} label="Hedef supabase.com projesi" />
        <Password value={pw} onChange={setPw} hint="Hedef projeyi oluştururken belirlediğin şifre." />
        <Notice>Sırlar ve şifreler dahil her şey aktarılır. Hedef proje boş değilse taşıma başlamaz.</Notice>
        <ErrorBox error={err} />
        <div className="flex justify-end">
          <Button variant="primary" type="submit" loading={busy} disabled={!project || !ref || !pw}>
            Taşımayı başlat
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
  label = 'supabase.com projesi',
}: {
  cloud: CloudProject[];
  value: string;
  onChange: (v: string) => void;
  label?: string;
}) {
  return (
    <Field label={label}>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Seç…</option>
        {cloud.map((p) => (
          <option key={p.ref} value={p.ref} disabled={p.status !== 'ACTIVE_HEALTHY'}>
            {p.name} · {p.region} · Postgres {p.postgres.split('.')[0] || '?'}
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
  const [open, setOpen] = useState<string | null>(jobs[0]?.id ?? null);
  return (
    <Section title="Taşımalar">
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
  const badge = j.status === 'running' ? 'sürüyor' : j.status === 'done' ? 'bitti' : 'hata';
  return (
    <div className="rounded-inner border border-line">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left text-sm"
      >
        <span className="flex items-center gap-2">
          {j.status === 'running' && <Spinner />}
          {j.kind === 'import'
            ? `supabase.com (${j.ref}) → Hangar “${j.project}”`
            : `Hangar “${j.project}” → supabase.com (${j.ref})`}
        </span>
        <span className="text-xs text-muted">
          {badge} · {new Date(j.startedAt).toLocaleString('tr-TR')}
        </span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-line px-4 py-3">
          <ol className="space-y-1 font-mono text-xs">
            {j.steps.map((s, i) => (
              <li key={i} className={s.tone ? TONE[s.tone] : 'text-muted'}>
                <span className="mr-2 opacity-50">{new Date(s.at).toLocaleTimeString('tr-TR')}</span>
                {s.text}
              </li>
            ))}
          </ol>
          {j.todo.length > 0 && j.status !== 'running' && (
            <Notice tone="warn">
              <div className="mb-1 font-medium">Yapılacaklar</div>
              <ul className="list-disc space-y-1 pl-5">
                {j.todo.map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
              </ul>
            </Notice>
          )}
          {j.kind === 'import' && j.status !== 'running' && (
            <Link to={`/projects/${j.project}`} className="text-sm underline">
              Projeye git →
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
