// i18n-pending: projects — strings here are not translated yet; translate them, then delete this line.
import { useState } from 'react';
import { api, type Project } from '../api.ts';
import { Button, ErrorBox, LoadGate, Modal, Notice, SettingsSection, Spinner, Toggle, usePoll } from '../ui.tsx';

type Version = { version: string | null; commit: string; date: string };
type Plan = {
  current: Version | null;
  available: Version;
  upToDate: boolean;
  incomplete: boolean;
  changes: { service: string; from: string | null; to: string | null }[];
  envAdded: string[];
  notes: { version: string; breaking: boolean; requires: string[]; guide: string | null }[];
  blocked: string | null;
  backupConfigured: boolean;
};

const tag = (image: string | null) => (image ? image.slice(image.lastIndexOf(':') + 1) : '—');
const day = (d: string) => new Date(d).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric' });
const fmt = (v: Version | null) =>
  v ? (v.version ? `v${v.version} · ${day(v.date)}` : day(v.date)) : 'bilinmiyor (eski)';
const link = (v: Version) =>
  v.version
    ? `https://github.com/supabase/supabase/releases/tag/self-hosted/v${v.version}`
    : `https://github.com/supabase/supabase/tree/${v.commit}/docker`;
const changelog = (v: Version) => `https://github.com/supabase/supabase/blob/${v.commit}/docker/CHANGELOG.md`;

const NAMES: Record<string, string> = {
  db: 'Postgres',
  auth: 'Auth (GoTrue)',
  rest: 'REST (PostgREST)',
  realtime: 'Realtime',
  storage: 'Storage',
  meta: 'postgres-meta',
  studio: 'Studio',
  'api-gw': 'API gateway',
  kong: 'API gateway (Kong)',
  imgproxy: 'imgproxy',
  functions: 'Edge Functions',
  supavisor: 'Pooler (Supavisor)',
};

export function UpgradeSection({ p, reload, id }: { p: Project; reload: () => void; id?: string }) {
  const {
    data,
    error,
    reload: reloadPlan,
  } = usePoll(() => api<Plan>(`/projects/${p.slug}/upgrade`), p.status === 'upgrading' ? 5000 : 0, [p.slug, p.status]);
  const [open, setOpen] = useState(false);
  const [ack, setAck] = useState(false);
  const [backup, setBackup] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api(`/projects/${p.slug}/upgrade`, { method: 'POST', body: { skipBackup: !backup } });
      setOpen(false);
      reload();
      reloadPlan();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      id={id}
      title="Supabase sürümü"
      desc="Her projeyi istediğin zaman güncelle."
      aside={
        data &&
        !data.upToDate &&
        !data.blocked &&
        p.status !== 'upgrading' && (
          <span className="shrink-0 rounded-pill bg-brand-500/10 px-2.5 py-1 text-xs font-medium text-[var(--accent-text)]">
            Güncelleme var
          </span>
        )
      }
    >
      {data && <ErrorBox error={error} />}
      {!data ? (
        <LoadGate error={error} onRetry={reloadPlan} variant="section" />
      ) : (
        <>
          <div className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <div className="text-xs text-muted">Mevcut sürüm</div>
              <div>
                {data.current ? (
                  <a className="hover:underline" href={link(data.current)} target="_blank" rel="noreferrer">
                    {fmt(data.current)}
                  </a>
                ) : (
                  fmt(null)
                )}
              </div>
            </div>
            <div>
              <div className="text-xs text-muted">Son sürüm</div>
              <a className="hover:underline" href={link(data.available)} target="_blank" rel="noreferrer">
                {fmt(data.available)}
              </a>
            </div>
          </div>

          {p.status === 'upgrading' ? (
            <Notice>
              <span className="inline-flex items-center gap-2">
                <Spinner /> {p.statusMessage || 'Güncelleniyor…'}
              </span>
            </Notice>
          ) : data.upToDate ? (
            <Notice tone="ok">Proje güncel.</Notice>
          ) : data.blocked ? (
            <Notice tone="warn">
              Bu güncelleme Postgres ana sürümünü değiştirdiği için yerinde yapılamaz. Yedeği yeni bir projeye geri
              yükle.
              <div className="mt-1 font-mono text-xs">{data.blocked}</div>
            </Notice>
          ) : (
            <>
              {data.changes.length > 0 && (
                <table className="w-full text-sm">
                  <thead className="text-left text-xs text-muted">
                    <tr className="border-b border-line">
                      <th className="py-1.5 font-medium">Bileşen</th>
                      <th className="py-1.5 font-medium">Şu an</th>
                      <th className="py-1.5 font-medium">Yeni</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.changes.map((c) => (
                      <tr key={c.service} className="border-b border-line last:border-0">
                        <td className="py-1.5">{NAMES[c.service] ?? c.service}</td>
                        <td className="py-1.5 font-mono text-xs text-muted">{tag(c.from)}</td>
                        <td className="py-1.5 font-mono text-xs">{tag(c.to)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {data.changes.length === 0 && (
                <p className="text-sm text-muted">İmaj sürümleri aynı; yalnızca yapılandırma değişiyor.</p>
              )}
              {data.incomplete && (
                <Notice tone="warn">
                  Önceki güncelleme tamamlanamadı. Tekrar dene; olmazsa güncelleme öncesi yedeği <b>Yedekler</b>{' '}
                  sekmesinden yeni bir projeye geri yükle.
                </Notice>
              )}
              {data.notes.length > 0 && (
                <div className="space-y-2 rounded-inner border border-line p-3">
                  <div className="text-sm font-medium">Sürüm notları</div>
                  {data.notes.map((n) => (
                    <div key={n.version} className="text-sm">
                      <div className="font-medium">
                        v{n.version}
                        {n.breaking && (
                          <span className="ml-2 rounded-pill bg-amber-500/15 px-1.5 py-0.5 text-xs text-amber-700 dark:text-amber-400">
                            dikkat
                          </span>
                        )}
                      </div>
                      <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted">
                        {n.requires.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                      {n.guide && (
                        <a className="text-xs underline" href={n.guide} target="_blank" rel="noreferrer">
                          Ayrıntılı rehber
                        </a>
                      )}
                    </div>
                  ))}
                  <a className="text-xs underline" href={changelog(data.available)} target="_blank" rel="noreferrer">
                    Tüm değişiklikler
                  </a>
                </div>
              )}
              {data.envAdded.length > 0 && (
                <p className="text-sm text-muted">
                  Varsayılan değerleriyle eklenecek ayarlar:{' '}
                  <span className="font-mono text-xs">{data.envAdded.join(', ')}</span>
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  disabled={p.busy || !(p.status === 'running' || (p.status === 'error' && data.incomplete))}
                  onClick={() => {
                    setAck(false);
                    setOpen(true);
                  }}
                >
                  {data.incomplete ? 'Tekrar dene' : 'Güncelle'}
                </Button>
                {p.status !== 'running' && !data.incomplete && (
                  <span className="self-center text-xs text-muted">Güncellemek için proje çalışıyor olmalı.</span>
                )}
              </div>
            </>
          )}
        </>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title={`“${p.name}” güncellensin mi?`}>
        <div className="space-y-4 text-sm">
          <ul className="list-disc space-y-1 pl-5 text-muted">
            <li>Yeni imajlar indirilirken proje çalışmaya devam eder.</li>
            <li>Bileşenler yeniden başlatılırken birkaç dakika kesinti olur.</li>
            <li>Veritabanı, dosyalar ve fonksiyonlar korunur.</li>
            <li>İndirme ya da ayarlar başarısız olursa proje eski sürümde kalır.</li>
            <li>
              Yeni sürüm başladıktan sonra geri dönülmez; bazı bileşenler veritabanını tek yönlü günceller. Sorun olursa
              güncelleme öncesi yedeği kullan.
            </li>
          </ul>
          {data?.backupConfigured ? (
            <Toggle
              checked={backup}
              onChange={setBackup}
              label="Önce yedek al"
              hint="Önerilir. Yedek alınamazsa güncelleme yapılmaz."
            />
          ) : (
            <Notice tone="warn">Yedekleme ayarlı değil; güncellemeden önce yedek alınamaz.</Notice>
          )}
          {data?.notes.some((n) => n.breaking) && (
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-1" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              <span>"Dikkat" işaretli notları okudum.</span>
            </label>
          )}
          <ErrorBox error={err} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setOpen(false)}>Vazgeç</Button>
            <Button
              variant="primary"
              loading={busy}
              onClick={go}
              disabled={!!data?.notes.some((n) => n.breaking) && !ack}
            >
              Güncelle
            </Button>
          </div>
        </div>
      </Modal>
    </SettingsSection>
  );
}
