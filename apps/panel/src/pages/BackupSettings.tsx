// i18n-pending: settings-backups — strings here are not translated yet; translate them, then delete this line.
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../api.ts';
import { makeAgeKeyPair } from '../agekey.ts';
import { RestoreDrillSection } from '../RestoreDrill.tsx';
import { LostServerSection } from '../LostServer.tsx';
import { BrandLogo } from '../brands.tsx';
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
} from '../ui.tsx';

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
  kind: 'project' | 'service';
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

const FREQ: Record<Freq, string> = { off: 'Kapalı', daily: 'Günde bir', '12h': '12 saatte bir', '6h': '6 saatte bir' };
const utc = (d: string) => new Date(d.replace(' ', 'T') + (d.includes('Z') ? '' : 'Z'));
const when = (d: string | null | undefined) =>
  d ? utc(d).toLocaleString('tr-TR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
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
      <TargetSection t={data.target} onSaved={reload} />
      <ScheduleSection d={data} onSaved={reload} />
      <ItemsSection d={data} onSaved={reload} />
      <VerifySection />
      <RestoreDrillSection />
      <LostServerSection />
    </SettingsStack>
  );
}

function TargetSection({ t, onSaved }: { t: Target | null; onSaved: () => void }) {
  const [f, setF] = useState({
    endpoint: t?.endpoint ?? '',
    region: t?.region || 'auto',
    bucket: t?.bucket ?? '',
    accessKeyId: t?.accessKeyId ?? '',
    secretAccessKey: '',
    recipient: t?.recipient ?? '',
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
        else setOk(`Bağlantı başarılı. Kökte ${r.entries} öğe var.`);
      } else {
        await api('/backup-target', { method: 'PUT', body: f });
        setOk('Kaydedildi. Sonraki yedekler buraya alınır.');
        onSaved();
      }
    } catch (e2) {
      setErr((e2 as Error).message);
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
          `# Hangar yedek anahtarı (age). Geri yükleme için gerekir; kaybolursa yedekler açılamaz.\n# Açık anahtar: ${k.recipient}\n${k.identity}\n`,
        ],
        { type: 'text/plain' },
      );
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'hangar-backup.agekey';
      a.click();
      URL.revokeObjectURL(a.href);
      set('recipient', k.recipient);
      setNewKey(true);
    } catch (e) {
      setErr(
        `Bu tarayıcı anahtar üretemedi: ${(e as Error).message}. Anahtarı bilgisayarında tools/age-keygen.mjs ile üretebilirsin.`,
      );
    }
  };
  return (
    <Section
      title="Yedek deposu"
      desc="S3 uyumlu herhangi bir depo: Cloudflare R2, AWS S3, Backblaze B2, MinIO. Yedekler gönderilmeden önce şifrelenir; depo içeriği okuyamaz."
      right={
        t?.configured ? (
          <span className="flex items-center gap-2 text-xs">
            <Dot color="var(--ok)" size={6} /> ayarlı
          </span>
        ) : (
          <span className="flex items-center gap-2 text-xs text-[var(--warn)]">
            <Dot color="var(--warn)" size={6} /> ayarlı değil
          </span>
        )
      }
    >
      <form className="space-y-4" onSubmit={(e) => call('save', e)}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Endpoint" hint="R2: https://<hesap-id>.r2.cloudflarestorage.com">
            <input
              value={f.endpoint}
              onChange={(e) => set('endpoint', e.target.value.trim())}
              placeholder="https://…"
            />
          </Field>
          <div className="grid grid-cols-[1fr_120px] gap-3">
            <Field label="Bucket">
              <input value={f.bucket} onChange={(e) => set('bucket', e.target.value.trim())} placeholder="my-backups" />
            </Field>
            <Field label="Bölge" hint="R2: auto">
              <input value={f.region} onChange={(e) => set('region', e.target.value.trim())} />
            </Field>
          </div>
          <Field label="Access key ID">
            <input
              value={f.accessKeyId}
              onChange={(e) => set('accessKeyId', e.target.value.trim())}
              autoComplete="off"
            />
          </Field>
          <Field label="Secret access key" hint={t?.hasSecret ? 'Kayıtlı. Boş bırakırsan değişmez.' : undefined}>
            <SecretInput
              value={f.secretAccessKey}
              onChange={(v) => set('secretAccessKey', v.trim())}
              placeholder={t?.hasSecret ? '••••••••' : ''}
            />
          </Field>
        </div>
        <div className="space-y-2 border-t border-line pt-4">
          <Field
            label="Şifreleme anahtarı"
            hint="Yedekler bu açık anahtarla şifrelenir. Açmak için gereken özel anahtar sunucuda değil, sende durur."
          >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                value={f.recipient}
                onChange={(e) => set('recipient', e.target.value.trim())}
                placeholder="age1…"
                className="font-mono !text-xs"
              />
              <Button type="button" onClick={generate}>
                Yeni anahtar üret
              </Button>
            </div>
          </Field>
          {newKey && (
            <Notice tone="warn">
              Özel anahtar <b>hangar-backup.agekey</b> olarak yalnızca bilgisayarına indirildi. Parola yöneticine
              kaydet: kaybolursa bu anahtarla alınan yedekler açılamaz. Daha önce alınan yedekler için eski özel anahtar
              gerekir.
            </Notice>
          )}
        </div>
        <ErrorBox error={err} />
        {ok && <Notice tone="ok">{ok}</Notice>}
        {tested && (
          <Notice tone={tested.every((x) => x.ok) ? 'ok' : 'warn'}>
            {tested.map((x) => (
              <div key={x.name}>
                {x.ok ? '✓' : '✗'} {x.name}: {x.ok ? `bağlantı başarılı, kökte ${x.entries} öğe` : x.error}
              </div>
            ))}
          </Notice>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={() => call('test')} loading={busy === 'test'}>
            Bağlantıyı dene
          </Button>
          <Button variant="primary" type="submit" loading={busy === 'save'}>
            Kaydet
          </Button>
        </div>
        <p className="text-xs text-muted">
          Saklama süresini deponun lifecycle kuralı belirler. Object lock açıksa yedekler bu süre boyunca kimse
          tarafından silinemez.
        </p>
      </form>
    </Section>
  );
}

function ScheduleSection({ d, onSaved }: { d: Data; onSaved: () => void }) {
  const [time, setTime] = useState(toLocal(d.settings.time));
  const [freq, setFreq] = useState<Freq>(d.settings.frequency);
  const [hangar, setHangar] = useState(d.settings.hangar);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const dirty = time !== toLocal(d.settings.time) || freq !== d.settings.frequency || hangar !== d.settings.hangar;
  return (
    <Section
      title="Zamanlama"
      desc="Günün ilk yedeği bu saatte alınır. Kaçırılan yedek, sunucu açılınca alınır."
      right={
        <Button
          loading={busy === 'run'}
          disabled={d.running || !d.target?.configured}
          onClick={async () => {
            setBusy('run');
            setErr(null);
            try {
              await api('/backups/run-nightly', { method: 'POST' });
              setMsg('Yedekleme başladı.');
            } catch (e) {
              setErr((e as Error).message);
            } finally {
              setBusy(null);
            }
          }}
        >
          {d.running ? 'Yedek alınıyor…' : 'Tümünü şimdi yedekle'}
        </Button>
      }
    >
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Saat">
          <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
        </Field>
        <Field label="Varsayılan sıklık" hint="Her biri için ayrıca değiştirilebilir.">
          <select value={freq} onChange={(e) => setFreq(e.target.value as Freq)}>
            {(Object.keys(FREQ) as Freq[]).map((k) => (
              <option key={k} value={k}>
                {FREQ[k]}
              </option>
            ))}
          </select>
        </Field>
        <div className="space-y-1.5 pt-1">
          <div className="eyebrow">Sıradaki</div>
          <div className="text-sm">{freq === 'off' ? '—' : when(d.next[freq] ?? d.next.daily)}</div>
        </div>
      </div>
      <Toggle
        checked={hangar}
        onChange={setHangar}
        label="Hangar ayarlarını da yedekle"
        hint="Kullanıcılar, ayarlar, ortam değişkenleri, servis şifreleri ve bağlantılar. Sunucu tamamen kaybolursa yeniden kurmak için gerekir."
      />
      {d.hangar && (
        <div className="text-xs text-muted">
          Son ayar yedeği: {when(d.hangar.finished_at ?? d.hangar.started_at)} ·{' '}
          {d.hangar.status === 'ok'
            ? d.hangar.message
              ? 'alındı, eksikler var:'
              : 'başarılı'
            : d.hangar.status === 'running'
              ? 'sürüyor'
              : `hata: ${d.hangar.message}`}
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
              setMsg('Kaydedildi.');
              onSaved();
            } catch (e) {
              setErr((e as Error).message);
            } finally {
              setBusy(null);
            }
          }}
        >
          Kaydet
        </Button>
      </div>
    </Section>
  );
}

function ItemsSection({ d, onSaved }: { d: Data; onSaved: () => void }) {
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
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Section
      title="Yedeklenenler"
      desc="Projeler, servisler ve hazır uygulamalar. Kendi kodunla kurulan uygulamalar kaynaktan yeniden kurulur; ortam değişkenleri Hangar ayarlarıyla yedeklenir."
    >
      {d.items.length === 0 ? (
        <EmptyState
          size="compact"
          icon="backup"
          title="Henüz proje ya da servis yok"
          description="Oluşturduğun projeler ve servisler burada listelenir."
        />
      ) : (
        // Wide: three columns; phones: name on top, last backup and frequency below.
        <div className="text-sm">
          <div className="hidden grid-cols-[minmax(0,1fr)_9rem_12rem] gap-4 border-b border-line pb-2 text-xs text-muted sm:grid">
            <div>Ad</div>
            <div>Son yedek</div>
            <div>Sıklık</div>
          </div>
          {d.items.map((it) => (
            <div
              key={it.key}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 border-b border-line py-2.5 last:border-0 sm:grid-cols-[minmax(0,1fr)_9rem_12rem]"
            >
              <Link
                to={it.kind === 'project' ? `/projects/${it.slug}/backups` : servicePath(it)}
                className="col-span-2 flex min-w-0 items-center gap-2.5 hover:underline sm:col-span-1"
              >
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-tile bg-surface-2">
                  <BrandLogo id={it.kind === 'project' ? 'supabase' : (it.template ?? '')} size={15} />
                </span>
                <span className="truncate">{it.name}</span>
                <span className="text-xs text-muted">
                  {it.kind === 'project' ? 'proje' : isReadyApp(it) ? 'uygulama' : 'servis'}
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
                        hata
                      </span>
                    )}
                  </span>
                ) : (
                  'henüz yok'
                )}
              </div>
              <select
                aria-label={`${it.name} yedek sıklığı`}
                value={it.override ?? 'default'}
                onChange={(e) => change(it.key, e.target.value)}
                disabled={busy === it.key}
                className="!w-44 !py-1.5 text-xs sm:!w-full"
              >
                <option value="default">Varsayılan ({FREQ[d.settings.frequency].toLowerCase()})</option>
                {(Object.keys(FREQ) as Freq[]).map((k) => (
                  <option key={k} value={k}>
                    {FREQ[k]}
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
  kind: string;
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

function VerifySection() {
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
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const readFile = async (f: File | undefined) => f && setKey(await f.text());
  return (
    <Section
      title="Yedek doğrulama"
      desc="Son yedekler geçici bir veritabanına geri yüklenir ve satır sayıları karşılaştırılır. Çalışan projeler etkilenmez."
    >
      {data.results.length > 0 && (
        <div className="space-y-2">
          {data.results.map((r) => (
            <details key={r.key} className="rounded-row border border-line px-3 py-2 text-sm">
              <summary className="flex cursor-pointer items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <Dot color={r.ok ? 'var(--ok)' : 'var(--bad)'} />
                  {r.slug} <span className="text-xs text-muted">{r.kind === 'project' ? 'proje' : 'servis'}</span>
                </span>
                <span className="text-xs text-muted">
                  {r.ok ? 'doğrulandı' : 'sorunlu'} · {new Date(r.at).toLocaleString('tr-TR')}
                </span>
              </summary>
              <ul className="mt-2 space-y-1 text-xs">
                <li className="text-muted">
                  Yedek: {r.source} · {Math.round(r.durationMs / 1000)} sn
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
      {data.running && (
        <Notice>
          Doğrulanıyor: {data.running.done}/{data.running.total}…
        </Notice>
      )}
      <div className="space-y-2">
        <textarea
          rows={2}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder={
            data.hasKey ? 'Anahtar kayıtlı; boş bırakabilirsin' : 'AGE-SECRET-KEY-1… ya da hangar-backup.agekey içeriği'
          }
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
        label="Her cumartesi otomatik doğrula"
        hint="Anahtar sunucuda şifreli olarak saklanır; sunucu ele geçirilirse yedekler de okunabilir. Kapatınca anahtar silinir."
      />
      <ErrorBox error={err} />
      <div className="flex justify-end">
        <Button
          variant="primary"
          loading={busy === 'run' || !!data.running}
          disabled={!key && !data.hasKey}
          onClick={() =>
            act('run', () =>
              api('/backup-verify/run', { method: 'POST', body: { identity: key || undefined } }).then(() =>
                setKey(''),
              ),
            )
          }
        >
          Şimdi doğrula
        </Button>
      </div>
    </Section>
  );
}
