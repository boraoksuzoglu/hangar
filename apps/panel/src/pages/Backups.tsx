// i18n-pending: backups — strings here are not translated yet; translate them, then delete this line.
import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { api, fmtBytes, type Project } from '../api.ts';
import { useAppState } from '../App.tsx';
import {
  ask,
  Button,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  Modal,
  Notice,
  ServerPicker,
  SettingsSection,
  SettingsStack,
  Spinner,
  Toggle,
  usePoll,
} from '../ui.tsx';

export type Backup = {
  id: number;
  project_slug: string;
  prefix: string | null;
  status: 'running' | 'ok' | 'error';
  trigger: 'nightly' | 'manual' | 'before-delete';
  started_at: string;
  finished_at: string | null;
  bytes: number;
  message: string;
};

const fmtDate = (s: string | null) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString('tr-TR') : '—');
const TRIGGER = { nightly: 'Gece', manual: 'Elle', 'before-delete': 'Silmeden önce' } as const;

export function ProjectBackups({ p }: { p: Project }) {
  const { data, error, reload } = usePoll(
    () =>
      api<{ status: { configured: boolean; bucket: string | null }; backups: Backup[] }>(`/projects/${p.slug}/backups`),
    5000,
    [p.slug],
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [restoreFrom, setRestoreFrom] = useState<string | null>(null);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  const runningNow = data.backups.some((b) => b.status === 'running');

  return (
    <div className="space-y-8">
      {!data.status.configured && (
        <Notice tone="warn">Yedekleme ayarlanmamış. Ayarlar → Yedekler'den yapılandırılabilir.</Notice>
      )}
      <SettingsStack>
        <SettingsSection
          wide
          title="Yedekler"
          desc={
            <>
              Veritabanı, dosyalar ve ayarlar her gece şifrelenip{' '}
              {data.status.bucket ? <code>{data.status.bucket}</code> : 'depoya'} yedeklenir.
            </>
          }
          aside={
            <Button
              variant="primary"
              loading={busy || runningNow}
              disabled={!data.status.configured || p.status !== 'running'}
              onClick={async () => {
                setBusy(true);
                setErr(null);
                try {
                  await api(`/projects/${p.slug}/backups`, { method: 'POST' });
                  setTimeout(reload, 800);
                } catch (e) {
                  setErr((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {runningNow ? 'Yedek alınıyor…' : 'Şimdi yedek al'}
            </Button>
          }
        >
          <ErrorBox error={err} />
          <BackupTable backups={data.backups} onRestore={setRestoreFrom} />
        </SettingsSection>
        {data.status.configured && <PitrSection p={p} />}
      </SettingsStack>
      <RestoreModal source={restoreFrom} sourceProject={p} onClose={() => setRestoreFrom(null)} />
    </div>
  );
}

function BackupTable({ backups, onRestore }: { backups: Backup[]; onRestore: (prefix: string) => void }) {
  if (!backups.length) return <EmptyState size="compact" icon="backup" title="Henüz yedek yok" />;
  return (
    <table className="w-full text-sm">
      <thead className="text-left text-xs text-muted">
        <tr className="border-b border-line">
          <th className="py-2 font-medium">Tarih</th>
          <th className="py-2 font-medium">Tür</th>
          <th className="py-2 font-medium">Boyut</th>
          <th className="py-2 font-medium">Durum</th>
          <th className="py-2" />
        </tr>
      </thead>
      <tbody>
        {backups.map((b) => (
          <tr key={b.id} className="border-b border-line last:border-0">
            <td className="py-2">{fmtDate(b.finished_at ?? b.started_at)}</td>
            <td className="py-2 text-muted">{TRIGGER[b.trigger] ?? b.trigger}</td>
            <td className="py-2 tabular-nums">{b.status === 'ok' ? fmtBytes(b.bytes) : '—'}</td>
            <td className="py-2">
              {b.status === 'ok' ? (
                '✓'
              ) : b.status === 'running' ? (
                <Spinner />
              ) : (
                <span className="text-[var(--bad)]" title={b.message}>
                  Hata: {b.message.slice(0, 80)}
                </span>
              )}
            </td>
            <td className="py-2 text-right">
              {b.status === 'ok' && b.prefix && (
                <Button variant="ghost" onClick={() => onRestore(b.prefix!)}>
                  Geri yükle…
                </Button>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// Restore always creates a NEW project, so the original stays untouched.
export function RestoreModal({
  source,
  sourceProject,
  onClose,
}: {
  source: string | null;
  sourceProject?: Project;
  onClose: () => void;
}) {
  const { state } = useAppState();
  const navigate = useNavigate();
  const srcSlug = source?.split('/')[0] ?? '';
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [domain, setDomain] = useState('');
  const [keepKeys, setKeepKeys] = useState(true);
  const [identity, setIdentity] = useState('');
  const [server, setServer] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!source) return;
    const base = `${srcSlug}-restore`.slice(0, 32);
    setName(`${sourceProject?.name ?? srcSlug} (yedekten)`);
    setSlug(base);
    setDomain('');
    setIdentity('');
    // Next to the original by default (main server when it is gone).
    setServer(sourceProject?.serverName ?? '');
    setError(null);
  }, [source, srcSlug, sourceProject?.name, sourceProject?.serverName]);
  const suggested = state.domainSuffix && slug ? `${slug}.${state.domainSuffix}` : '';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ project: Project }>('/restore', {
        method: 'POST',
        body: { source, name, slug, domain: domain || suggested, keepKeys, identity, server },
      });
      setIdentity('');
      onClose();
      navigate(`/projects/${r.project.slug}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={!!source} onClose={onClose} title="Yedekten geri yükle">
      <form className="space-y-4" onSubmit={submit}>
        <Notice>
          Yedek <b>yeni bir projeye</b> yüklenir; mevcut proje değişmez. <code className="text-xs">{source}</code>
        </Notice>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Yeni proje adı">
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field label="Kısa ad">
            <input
              value={slug}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
              pattern="[a-z][a-z0-9-]{1,30}[a-z0-9]"
              required
            />
          </Field>
        </div>
        <Field label="Alan adı">
          <input
            value={domain}
            onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
            placeholder={suggested || 'api.example.com'}
          />
        </Field>
        <ServerPicker value={server} onChange={setServer} hint="Yeni proje bu sunucuda oluşturulur." />
        <Toggle
          checked={keepKeys}
          onChange={setKeepKeys}
          label="Eski anahtarları ve ayarları koru"
          hint="Açıksa uygulamalar aynı anahtarlarla çalışmaya devam eder. Kapalıysa yeni anahtarlar üretilir; kopya ya da test için."
        />
        <Field label="Yedek anahtarı" hint="AGE-SECRET-KEY-1… ile başlayan anahtar ya da dosyanın tamamı. Kaydedilmez.">
          <textarea
            value={identity}
            onChange={(e) => setIdentity(e.target.value)}
            rows={3}
            required
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-xs"
            placeholder="AGE-SECRET-KEY-1…"
          />
          <input
            type="file"
            className="mt-2 text-xs"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) setIdentity(await f.text());
              e.target.value = '';
            }}
          />
        </Field>
        <ErrorBox error={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            Vazgeç
          </Button>
          <Button variant="primary" type="submit" loading={busy} disabled={!identity.includes('AGE-SECRET-KEY-1')}>
            Geri yükle
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// Projects page: restore from any backup, including deleted projects (admin).
export function RestoreFromBackupButton() {
  const [open, setOpen] = useState(false);
  const [slug, setSlug] = useState('');
  const [source, setSource] = useState<string | null>(null);
  const sources = usePoll(() => api<{ sources: { slug: string; n: number; last: string }[] }>('/backups/sources'), 0, [
    open,
  ]);
  const backups = usePoll(
    () => (slug ? api<{ backups: Backup[] }>(`/backups/source/${slug}`) : Promise.resolve({ backups: [] as Backup[] })),
    0,
    [slug],
  );
  if (!sources.data?.sources.length) return null;
  return (
    <>
      <Button onClick={() => setOpen(true)}>Yedekten geri yükle</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Yedek seç">
        <div className="space-y-4">
          <Field label="Proje">
            <select value={slug} onChange={(e) => setSlug(e.target.value)}>
              <option value="">Seç…</option>
              {sources.data.sources.map((s) => (
                <option key={s.slug} value={s.slug}>
                  {s.slug} ({s.n} yedek)
                </option>
              ))}
            </select>
          </Field>
          {slug &&
            (backups.data ? (
              <BackupTable
                backups={backups.data.backups}
                onRestore={(prefix) => {
                  setOpen(false);
                  setSource(prefix);
                }}
              />
            ) : (
              <LoadGate error={backups.error} onRetry={backups.reload} variant="rows" count={3} />
            ))}
        </div>
      </Modal>
      <RestoreModal source={source} onClose={() => setSource(null)} />
    </>
  );
}

type Pitr = {
  enabled: boolean;
  enabledAt?: string;
  lastBase?: string;
  lastShippedAt?: string;
  lastError?: string;
  pending: number;
  range: { from: string | null; to: string | null; bases: number };
};

const toLocalInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

function PitrSection({ p }: { p: Project }) {
  const navigate = useNavigate();
  const { state } = useAppState();
  const { data, error, reload } = usePoll(() => api<Pitr>(`/projects/${p.slug}/pitr`), 30_000, [p.slug]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [when, setWhen] = useState(toLocalInput(new Date(Date.now() - 3600_000)));
  const [identity, setIdentity] = useState('');
  const [slug, setSlug] = useState(`${p.slug}-once`.slice(0, 32));
  const fmt = (s?: string | null) => (s ? new Date(s).toLocaleString('tr-TR') : '—');
  if (!data) return error ? <ErrorBox error={error} /> : null;
  const toggle = async (on: boolean) => {
    if (
      !(await ask(
        on
          ? {
              title: 'Belirli bir ana dönüş açılsın mı?',
              body: 'Veritabanı birkaç saniyeliğine yeniden başlar.',
              confirm: 'Aç',
              danger: false,
            }
          : {
              title: 'Belirli bir ana dönüş kapatılsın mı?',
              body: 'Mevcut arşiv depoda kalır, yeni değişiklikler arşivlenmez. Veritabanı birkaç saniyeliğine yeniden başlar.',
              confirm: 'Kapat',
            },
      ))
    )
      return;
    setBusy('toggle');
    setErr(null);
    try {
      await api(`/projects/${p.slug}/pitr`, { method: 'PUT', body: { enabled: on } });
      reload();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <SettingsSection
      title="Belirli bir ana dönüş (PITR)"
      desc="Veritabanının geçmişteki herhangi bir anına dön. Değişiklikler 5 dakikada bir arşivlenir; dönüş canlı projeyi değiştirmeden yeni bir proje oluşturur."
    >
      <Toggle
        checked={data.enabled}
        onChange={toggle}
        label={busy === 'toggle' ? 'Bekle…' : data.enabled ? 'Açık' : 'Kapalı'}
      />
      <div className="space-y-3 text-sm">
        {data.enabled ? (
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <div className="eyebrow">Dönülebilecek en eski an</div>
                {fmt(data.range.from)}
              </div>
              <div>
                <div className="eyebrow">En yeni arşiv</div>
                {fmt(data.range.to ?? data.lastShippedAt)}
              </div>
              <div>
                <div className="eyebrow">Taban yedek / bekleyen</div>
                {data.range.bases} taban · {data.pending} dosya bekliyor
              </div>
            </div>
            {data.lastError && <Notice tone="warn">Son hata: {data.lastError}</Notice>}
            <Button onClick={() => setOpen(true)} disabled={!data.range.from}>
              Belirli bir andan kopya oluştur
            </Button>
          </>
        ) : (
          <p className="text-muted">Kapalı. Gece yedekleri bundan bağımsız olarak alınır.</p>
        )}
        <ErrorBox error={err} />
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title={`${p.name}: belirli bir andan kopya`}>
        <form
          className="space-y-4"
          onSubmit={async (e: FormEvent) => {
            e.preventDefault();
            setBusy('restore');
            setErr(null);
            try {
              await api(`/projects/${p.slug}/pitr/restore`, {
                method: 'POST',
                body: {
                  time: new Date(when).toISOString(),
                  identity,
                  name: `${p.name} (${new Date(when).toLocaleString('tr-TR')})`,
                  slug,
                },
              });
              setIdentity('');
              navigate(`/projects/${slug}`);
            } catch (e2) {
              setErr((e2 as Error).message);
            } finally {
              setBusy(null);
            }
          }}
        >
          <Field label="Zaman" hint={`En erken ${fmt(data.range.from)}, en geç ${fmt(data.range.to)}.`}>
            <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
          </Field>
          <Field label="Yeni projenin kısa adı" hint={state.domainSuffix ? `${slug}.${state.domainSuffix}` : undefined}>
            <input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
          </Field>
          <Field label="Yedek anahtarı" hint="hangar-backup.agekey dosyasının içeriği. Kaydedilmez.">
            <textarea
              rows={2}
              className="font-mono text-xs"
              value={identity}
              onChange={(e) => setIdentity(e.target.value)}
              placeholder="AGE-SECRET-KEY-1…"
            />
          </Field>
          <Notice>
            Kopya, kaynak projenin anahtarlarını kullanır. Storage dosyaları ve Edge Functions seçilen andan değil,
            kaynağın şu anki halinden kopyalanır.
          </Notice>
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setOpen(false)}>
              Vazgeç
            </Button>
            <Button variant="primary" type="submit" loading={busy === 'restore'} disabled={!identity || !slug}>
              Kopyayı oluştur
            </Button>
          </div>
        </form>
      </Modal>
    </SettingsSection>
  );
}
