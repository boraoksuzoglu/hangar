// i18n-pending: jobs — strings here are not translated yet; translate them, then delete this line.
// App jobs tab: cron jobs and background workers.
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api.ts';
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
} from '../ui.tsx';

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

const PRESETS = [
  { label: 'Her gece 03:00', expr: '0 3 * * *' },
  { label: 'Saatte bir', expr: '0 * * * *' },
  { label: '15 dakikada bir', expr: '*/15 * * * *' },
  { label: 'Pazartesi 09:00', expr: '0 9 * * 1' },
  { label: "Ayın 1'i 00:00", expr: '0 0 1 * *' },
];
const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const fmt = (s: string) => new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z').toLocaleString('tr-TR');

export function JobsTab({ slug, live }: { slug: string; live: boolean }) {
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
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const crons = data.jobs.filter((j) => j.kind === 'cron');
  const workers = data.jobs.filter((j) => j.kind === 'worker');
  const wstate = (name: string) => data.workers.find((w) => w.name === name);
  return (
    <div className="space-y-8">
      {!live && <Notice tone="warn">İşler ilk başarılı deploy'dan sonra çalışır.</Notice>}
      <ErrorBox error={err} />
      <SettingsSection
        wide
        plain
        title="Zamanlanmış işler"
        desc="Uygulamanın yayındaki sürümü ve ortam değişkenleriyle çalışır."
        aside={
          <Button
            onClick={() => setEdit({ kind: 'cron', schedule: '0 3 * * *', tz: localTz, memory: '256m', enabled: 1 })}
          >
            + İş
          </Button>
        }
      >
        <Card className="divide-y divide-[var(--line)]">
          {crons.length === 0 && (
            <EmptyState
              size="compact"
              icon="clock"
              title="Henüz zamanlanmış iş yok"
              description="Yedek, temizlik, rapor gibi işleri belli saatlerde çalıştır."
            />
          )}
          {crons.map((j) => (
            <div key={j.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
              <div className="min-w-0">
                <div className="font-medium">
                  {j.name} <code className="ml-2 text-xs text-muted">{j.schedule}</code>{' '}
                  <span className="text-xs text-muted">{j.tz}</span>
                  {!j.enabled && (
                    <span className="ml-2 rounded-pill bg-surface-4 px-1.5 text-[10px] text-muted">kapalı</span>
                  )}
                </div>
                <div className="truncate font-mono text-xs text-muted">$ {j.command}</div>
                <div className="text-xs text-muted">
                  {j.last_run ? (
                    <>
                      son: {fmt(j.last_run)} ·{' '}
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
                          setLogs({ title: `${j.name} · son çıktı`, text: j.last_output || '(çıktı yok)' })
                        }
                      >
                        {j.last_status === 'running' ? 'çalışıyor…' : j.last_status} ↗
                      </button>
                    </>
                  ) : (
                    'henüz çalışmadı'
                  )}
                  {j.next[0] && <> · sıradaki: {fmt(j.next[0])}</>}
                </div>
              </div>
              <div className="flex gap-1">
                <Button
                  variant="ghost"
                  loading={busy === `r${j.id}`}
                  disabled={!live || j.last_status === 'running'}
                  onClick={() => act(`r${j.id}`, () => api(`/apps/${slug}/jobs/${j.id}/run`, { method: 'POST' }))}
                >
                  Şimdi çalıştır
                </Button>
                <Button variant="ghost" onClick={() => setEdit(j)}>
                  Düzenle
                </Button>
                <Button
                  variant="ghost"
                  onClick={async () =>
                    (await ask({ title: `${j.name} silinsin mi?`, confirm: 'Sil' })) &&
                    act(`d${j.id}`, () => api(`/apps/${slug}/jobs/${j.id}`, { method: 'DELETE' }))
                  }
                >
                  Sil
                </Button>
              </div>
            </div>
          ))}
        </Card>
      </SettingsSection>
      <SettingsSection
        wide
        plain
        title="Arka plan işçileri"
        desc="Kuyruk işleyici, bot gibi sürekli çalışan süreçler. Her deploy'da yeniden başlar."
        aside={<Button onClick={() => setEdit({ kind: 'worker', memory: '256m', enabled: 1 })}>+ İşçi</Button>}
      >
        <Card className="divide-y divide-[var(--line)]">
          {workers.length === 0 && (
            <EmptyState
              size="compact"
              icon="layers"
              title="Henüz işçi yok"
              description="Kuyruk işleyici, bot gibi sürekli çalışan bir süreç ekle."
            />
          )}
          {workers.map((j) => {
            const w = wstate(j.name);
            return (
              <div key={j.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
                <div className="min-w-0">
                  <div className="font-medium">
                    <span style={{ color: w?.state === 'running' ? 'var(--ok)' : 'var(--bad)' }}>●</span> {j.name}
                    <span className="ml-2 text-xs text-muted">
                      {!j.enabled ? 'kapalı' : w ? w.status : 'başlamadı'}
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
                          title: `${j.name} · loglar`,
                          text:
                            (await api<{ text: string }>(`/apps/${slug}/workers/${j.name}/logs?lines=300`)).text ||
                            '(boş)',
                        }),
                      )
                    }
                  >
                    Loglar
                  </Button>
                  <Button variant="ghost" onClick={() => setEdit(j)}>
                    Düzenle
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={async () =>
                      (await ask({ title: `${j.name} silinsin mi?`, confirm: 'Sil' })) &&
                      act(`d${j.id}`, () => api(`/apps/${slug}/jobs/${j.id}`, { method: 'DELETE' }))
                    }
                  >
                    Sil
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
    const t = setTimeout(
      () =>
        api<{ valid: boolean; next: string[] }>(
          `/cron/preview?expr=${encodeURIComponent(f.schedule)}&tz=${encodeURIComponent(f.tz)}`,
        )
          .then(setPreview)
          .catch(() => {}),
      300,
    );
    return () => clearTimeout(t);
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
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={job.id ? `${job.name} düzenle` : cron ? 'Yeni zamanlanmış iş' : 'Yeni işçi'}>
      <form className="space-y-4" onSubmit={save}>
        {!job.id && (
          <Field label="Ad">
            <input
              value={f.name}
              onChange={(e) => setF({ ...f, name: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })}
              placeholder={cron ? 'gece-temizlik' : 'kuyruk'}
            />
          </Field>
        )}
        <Field label="Komut" hint="Uygulamanın klasöründe sh -c ile çalışır.">
          <input
            className="font-mono"
            value={f.command}
            onChange={(e) => setF({ ...f, command: e.target.value })}
            placeholder={cron ? 'npm run cleanup' : 'node worker.js'}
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
                  {p.label}
                </button>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
              <Field label="Zamanlama (cron)" hint="dakika saat gün ay haftanın-günü">
                <input
                  className="font-mono"
                  value={f.schedule}
                  onChange={(e) => setF({ ...f, schedule: e.target.value })}
                />
              </Field>
              <Field label="Saat dilimi">
                <input value={f.tz} onChange={(e) => setF({ ...f, tz: e.target.value.trim() })} />
              </Field>
            </div>
            {preview && (
              <div className={`text-xs ${preview.valid ? 'text-muted' : 'text-[var(--bad)]'}`}>
                {preview.valid
                  ? `Sıradaki: ${preview.next.map((n) => new Date(n).toLocaleString('tr-TR')).join(' · ')}`
                  : 'Geçersiz zamanlama'}
              </div>
            )}
          </>
        )}
        <Field label="Bellek">
          <select value={f.memory} onChange={(e) => setF({ ...f, memory: e.target.value })}>
            {['128m', '256m', '512m', '1g', '2g'].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </Field>
        <Toggle checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label="Açık" />
        <ErrorBox error={err} />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            Vazgeç
          </Button>
          <Button variant="primary" type="submit" loading={busy}>
            Kaydet
          </Button>
        </div>
      </form>
    </Modal>
  );
}
