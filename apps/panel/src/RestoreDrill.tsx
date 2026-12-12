// i18n-pending: settings-backups — strings here are not translated yet; translate them, then delete this line.
// Ayarlar → Yedekler → "Geri dönüş tatbikatı": start a restore drill (the
// private key is pasted for this run only, or the key kept for the weekly
// verification is used), follow it live, read the last report and the
// estimated recovery time. The work is done by the server (server/drill.ts).

import { useState } from 'react';
import { api } from './api.ts';
import { Button, Dot, ErrorBox, Modal, Notice, SettingsSection, Toggle, usePoll } from './ui.tsx';

type Level = 'ok' | 'warn' | 'error';
type Check = { name: string; level: Level; detail: string };
type Durations = { downloadMs: number; decryptMs: number; restoreMs: number };
type Item = {
  key: string;
  kind: 'registry' | 'project' | 'service' | 'app';
  slug: string;
  name: string;
  server: string;
  ranOn: string | null;
  source: string | null;
  backupAt: string | null;
  level: Level | 'skipped';
  checks: Check[];
  durations: Durations;
  bytes: number;
};
type EstimateServer = { name: string; main: boolean; ms: number; setupMs: number; dataMs: number; appsMs: number };
type Report = {
  id: string;
  trigger: 'manual' | 'monthly' | 'mcp';
  by: string | null;
  keySource: 'pasted' | 'stored';
  startedAt: string;
  finishedAt: string | null;
  level: Level | 'cancelled' | 'interrupted';
  durationMs: number;
  items: Item[];
  space: { server: string; free: number; needed: number; reserve: number; missingImages: string[] }[];
  estimate: { totalMs: number; servers: EstimateServer[] } | null;
  summary: string;
};
type Brief = {
  id: string;
  startedAt: string;
  level: Report['level'];
  trigger: Report['trigger'];
  durationMs: number;
  estimateMs: number | null;
  summary: string;
};
type View = {
  monthly: boolean;
  hasKey: boolean;
  nextMonthly: string | null;
  keepReports: number;
  runbookUrl: string;
  running: {
    id: string;
    startedAt: string;
    done: number;
    total: number;
    current: string | null;
    cancelling: boolean;
    items: Item[];
  } | null;
  last: Report | null;
  history: Brief[];
};

const LEVEL: Record<Report['level'] | 'skipped', { label: string; color: string; mark: string }> = {
  ok: { label: 'Sorunsuz', color: 'var(--ok)', mark: '✓' },
  warn: { label: 'Uyarılarla tamamlandı', color: 'var(--warn)', mark: '!' },
  error: { label: 'Hata var', color: 'var(--bad)', mark: '✗' },
  cancelled: { label: 'İptal edildi', color: 'var(--muted)', mark: '–' },
  interrupted: { label: 'Yarıda kaldı', color: 'var(--warn)', mark: '–' },
  skipped: { label: 'Atlandı', color: 'var(--muted)', mark: '–' },
};
const CHECK_COLOR: Record<Level, string> = { ok: '', warn: 'text-[var(--warn)]', error: 'text-[var(--bad)]' };
const KIND: Record<Item['kind'], string> = { registry: 'Hangar', project: 'proje', service: 'servis', app: 'uygulama' };
const TRIGGER: Record<Report['trigger'], string> = { manual: 'elle', monthly: 'aylık', mcp: 'MCP' };

const when = (d: string | null) =>
  d ? new Date(d).toLocaleString('tr-TR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
function dur(ms: number) {
  if (ms < 10_000) return `${(ms / 1000).toLocaleString('tr-TR', { maximumFractionDigits: 1 })} sn`;
  if (ms < 60_000) return `${Math.round(ms / 1000)} sn`;
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} dk`;
  return `${Math.floor(m / 60)} sa${m % 60 ? ` ${m % 60} dk` : ''}`;
}
const size = (b: number) =>
  b >= 1e9
    ? `${(b / 1e9).toLocaleString('tr-TR', { maximumFractionDigits: 1 })} GB`
    : `${Math.max(0, Math.round(b / 1e6))} MB`;

export function RestoreDrillSection() {
  const [poll, setPoll] = useState(0);
  const { data, reload } = usePoll(() => api<View>('/restore-drill'), poll);
  const [modal, setModal] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!data) return null;
  if (data.running && poll === 0) setPoll(3000);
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
  const r = data.running;
  return (
    <SettingsSection
      id="tatbikat"
      title="Geri dönüş tatbikatı"
      desc="Sunucu kaybolursa her şey geri gelir mi? Her şeyin son yedeği kendi sunucusunda geçici container'lara açılır, canlıyla karşılaştırılır ve silinir. Çalışan hiçbir şey etkilenmez."
      aside={
        <a
          href={data.runbookUrl}
          target="_blank"
          rel="noreferrer"
          className="text-xs text-[var(--accent)] hover:underline"
        >
          Felaket kurtarma rehberi ↗
        </a>
      }
    >
      {r ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3 text-sm">
            <span className="flex min-w-0 items-center gap-2">
              <Dot color="var(--warn)" pulse />
              <span className="truncate">
                {r.cancelling ? 'İptal ediliyor…' : `${r.current ?? 'Hazırlanıyor'} açılıyor…`}
              </span>
            </span>
            <span className="shrink-0 text-xs text-muted">
              {r.done}/{r.total}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-[var(--line)]">
            <div
              className="h-full rounded-full bg-[var(--accent)] transition-all"
              style={{ width: `${r.total ? Math.round((r.done / r.total) * 100) : 0}%` }}
            />
          </div>
          {r.items.length > 0 && <ItemList items={r.items} />}
        </div>
      ) : data.last ? (
        <ReportView r={data.last} />
      ) : (
        <p className="text-sm text-muted">
          Henüz tatbikat yapılmadı. İlki birkaç dakikadan birkaç saate kadar sürebilir (yedeklerin boyutuna göre).
        </p>
      )}
      <Toggle
        checked={data.monthly}
        onChange={(v) => act('monthly', () => api('/restore-drill/settings', { method: 'PUT', body: { monthly: v } }))}
        label="Her ay otomatik tatbikat"
        hint={
          data.hasKey
            ? `Ayın ilk pazar günü, gece yedeklerinden sonra. Hata olursa yedek bildirimleri gider.${data.nextMonthly ? ` Sıradaki: ${when(data.nextMonthly)}.` : ''}`
            : 'Yalnızca yedek anahtarı sunucuda kayıtlıyken açılabilir (Yedek doğrulama → her cumartesi otomatik doğrula).'
        }
      />
      {data.monthly && !data.hasKey && (
        <Notice tone="warn">Aylık tatbikat açık ama anahtar artık kayıtlı değil: çalışmaz.</Notice>
      )}
      <ErrorBox error={err} />
      <div className="flex flex-wrap justify-end gap-2">
        {r ? (
          <Button
            loading={busy === 'cancel'}
            disabled={r.cancelling}
            onClick={() => act('cancel', () => api('/restore-drill/cancel', { method: 'POST' }))}
          >
            İptal et
          </Button>
        ) : (
          <Button variant="primary" onClick={() => setModal(true)}>
            Tatbikatı başlat
          </Button>
        )}
      </div>
      {data.history.length > 1 && <History items={data.history.slice(1)} keep={data.keepReports} />}
      <StartModal
        open={modal}
        hasKey={data.hasKey}
        onClose={() => setModal(false)}
        onStarted={() => {
          setModal(false);
          reload();
        }}
      />
    </SettingsSection>
  );
}

function ReportView({ r }: { r: Report }) {
  const lv = LEVEL[r.level];
  const missing = r.space.filter((s) => s.missingImages.length);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-sm font-medium">
          <Dot color={lv.color} />
          {lv.label}
        </span>
        <span className="text-xs text-muted">
          {when(r.startedAt)} · {TRIGGER[r.trigger]}
          {r.durationMs ? ` · ${dur(r.durationMs)} sürdü` : ''}
        </span>
      </div>
      {r.estimate && r.level !== 'cancelled' && (
        <div className="rounded-row border border-line px-3.5 py-3">
          <div className="eyebrow">Tahmini toplam geri yükleme süresi</div>
          <div className="mt-1 text-2xl font-light tracking-tight">~{dur(r.estimate.totalMs)}</div>
          {r.estimate.servers.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-muted">
              {r.estimate.servers.map((s) => (
                <li key={s.name}>
                  {s.name} kaybolursa ~{dur(s.ms)}: kurulum ve DNS {dur(s.setupMs)}, veri {dur(s.dataMs)}
                  {s.appsMs ? `, uygulamalar ${dur(s.appsMs)}` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {r.level === 'interrupted' || r.level === 'cancelled' ? <p className="text-xs text-muted">{r.summary}</p> : null}
      {missing.length > 0 && (
        <p className="text-xs text-muted">
          İlk kullanımda indirilen imajlar:{' '}
          {missing.map((s) => `${s.server}: ${s.missingImages.join(', ')}`).join(' · ')}
        </p>
      )}
      {r.items.length > 0 && <ItemList items={r.items} />}
    </div>
  );
}

function ItemList({ items }: { items: Item[] }) {
  const servers = new Set(items.map((i) => i.server));
  return (
    <div className="space-y-1.5">
      {items.map((it) => {
        const lv = LEVEL[it.level];
        const d = it.durations;
        const total = d.downloadMs + d.decryptMs + d.restoreMs;
        return (
          <details
            key={it.key}
            open={it.level === 'error'}
            className="rounded-row border border-line px-3 py-2 text-sm"
          >
            <summary className="flex cursor-pointer items-center justify-between gap-3">
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className="w-3 shrink-0 text-center font-semibold"
                  style={{ color: lv.color }}
                  aria-label={lv.label}
                >
                  {lv.mark}
                </span>
                <span className="truncate">{it.kind === 'registry' ? 'Hangar kaydı' : it.name}</span>
                <span className="shrink-0 text-xs text-muted">
                  {KIND[it.kind]}
                  {servers.size > 1 ? ` · ${it.server}` : ''}
                </span>
              </span>
              <span className="shrink-0 text-xs text-muted">
                {total ? dur(total) : it.level === 'skipped' ? 'atlandı' : ''}
              </span>
            </summary>
            <ul className="mt-2 space-y-1 text-xs">
              {it.source && (
                <li className="text-muted">
                  Yedek: {it.source}
                  {it.backupAt ? ` (${when(it.backupAt)})` : ''}
                  {it.bytes ? ` · ${size(it.bytes)}` : ''}
                  {it.ranOn && it.ranOn !== it.server ? ` · ${it.ranOn} üzerinde açıldı` : ''}
                </li>
              )}
              {total > 0 && (
                <li className="text-muted">
                  İndirme {dur(d.downloadMs)} · çözme {dur(d.decryptMs)} · geri yükleme {dur(d.restoreMs)}
                </li>
              )}
              {it.checks.map((c, i) => (
                <li key={i} className={CHECK_COLOR[c.level]}>
                  {c.level === 'ok' ? '✓' : c.level === 'warn' ? '!' : '✗'} {c.name}: {c.detail}
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

function History({ items, keep }: { items: Brief[]; keep: number }) {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-xs text-muted">Önceki tatbikatlar (son {keep} saklanır)</summary>
      <ul className="mt-2 space-y-1 text-xs">
        {items.map((h) => (
          <li key={h.id} className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-2">
              <Dot color={LEVEL[h.level].color} size={6} />
              {when(h.startedAt)} · {LEVEL[h.level].label.toLowerCase()} · {TRIGGER[h.trigger]}
            </span>
            <span className="text-muted">{h.estimateMs ? `~${dur(h.estimateMs)}` : ''}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function StartModal({
  open,
  hasKey,
  onClose,
  onStarted,
}: {
  open: boolean;
  hasKey: boolean;
  onClose: () => void;
  onStarted: () => void;
}) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const close = () => {
    setKey('');
    setErr(null);
    onClose();
  };
  const start = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api('/restore-drill/run', { method: 'POST', body: { identity: key || undefined } });
      setKey('');
      onStarted();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={close} title="Tatbikatı başlat">
      <div className="space-y-4 text-sm">
        <p className="text-muted">
          Hangar kaydının, her projenin ve her servisin son yedeği indirilir, çözülür ve kendi sunucusunda geçici
          container'lara açılır (ağsız, portsuz); sayılar canlıyla karşılaştırılır, sonra hepsi silinir. Diskte yer
          yoksa başlamaz. Yedeklerin boyutuna göre uzun sürebilir; istediğin an iptal edebilirsin.
        </p>
        <div className="space-y-2">
          <textarea
            rows={3}
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={
              hasKey
                ? 'Anahtar sunucuda kayıtlı; boş bırakabilirsin'
                : 'AGE-SECRET-KEY-1… ya da hangar-backup.agekey içeriği'
            }
            className="font-mono text-xs"
            autoComplete="off"
            spellCheck={false}
          />
          <input
            type="file"
            accept=".agekey,.txt"
            onChange={async (e) => e.target.files?.[0] && setKey(await e.target.files[0].text())}
            className="text-xs"
          />
          <p className="text-xs text-muted">
            Anahtar yalnızca bu tatbikat için kullanılır; kaydedilmez, kayıtlara yazılmaz.
          </p>
        </div>
        <ErrorBox error={err} />
        <div className="flex justify-end gap-2">
          <Button onClick={close}>Vazgeç</Button>
          <Button variant="primary" loading={busy} disabled={!key && !hasKey} onClick={start}>
            Başlat
          </Button>
        </div>
      </div>
    </Modal>
  );
}
