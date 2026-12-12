// i18n-pending: projects — strings here are not translated yet; translate them, then delete this line.
import { useEffect, useState } from 'react';
import { api, fmtMem, type Project } from '../api.ts';
import { useAppState } from '../App.tsx';
import { Button, ErrorBox, LoadGate, Notice, OptionCards, SettingsSection, usePoll } from '../ui.tsx';

type Limits = { memory: Record<string, { value: string; default: string }>; cpus: string };

const LABEL: Record<string, string> = {
  db: 'Veritabanı',
  realtime: 'Realtime',
  storage: 'Storage',
  rest: 'Data API',
  auth: 'Auth',
  meta: 'SQL araçları',
  'api-gw': 'API ağ geçidi',
  studio: 'Studio',
  functions: 'Edge Functions',
  imgproxy: 'Görsel dönüştürme',
  supavisor: 'Bağlantı havuzu',
};

// Presets: per-service memory. "" = the template default.
const PRESETS: { id: string; label: string; hint: string; memory: Record<string, string> }[] = [
  {
    id: 'small',
    label: 'Küçük',
    hint: 'Deneme, az trafik · ~1,5 GB',
    memory: {
      db: '512m',
      realtime: '256m',
      storage: '256m',
      rest: '256m',
      auth: '128m',
      meta: '128m',
      'api-gw': '128m',
      studio: '512m',
      functions: '512m',
    },
  },
  { id: 'default', label: 'Standart', hint: 'Varsayılan · ~3,5 GB', memory: {} },
  {
    id: 'large',
    label: 'Büyük',
    hint: 'Yoğun veritabanı · ~7 GB',
    memory: {
      db: '4g',
      realtime: '1g',
      storage: '768m',
      rest: '768m',
      auth: '384m',
      meta: '384m',
      'api-gw': '384m',
      studio: '768m',
      functions: '1g',
    },
  },
];

const toMb = (s: string) => (s.endsWith('g') ? parseFloat(s) * 1024 : parseFloat(s));

export function LimitsSection({
  p,
  id,
}: {
  p: Project & { services?: Record<string, { memBytes: number }> };
  id?: string;
}) {
  const { state } = useAppState();
  const admin = state.user?.role === 'admin';
  const { data, error, reload } = usePoll(() => api<Limits>(`/projects/${p.slug}/limits`), 0, [p.slug]);
  const [mem, setMem] = useState<Record<string, string>>({});
  const [cpus, setCpus] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [adv, setAdv] = useState(false);
  useEffect(() => {
    if (!data) return;
    setMem(Object.fromEntries(Object.entries(data.memory).map(([k, v]) => [k, v.value])));
    setCpus(data.cpus);
  }, [data]);
  if (!data) return <LoadGate error={error} onRetry={reload} variant="section" card />;
  const eff = (k: string) => mem[k] || data.memory[k].default;
  const total = Object.keys(LABEL)
    .filter(
      (k) =>
        !['functions', 'imgproxy', 'supavisor'].includes(k) ||
        (p.services && Object.keys(p.services).some((s) => s.includes(k))),
    )
    .reduce((a, k) => a + toMb(eff(k)), 0);
  const preset = PRESETS.find((x) => Object.keys(LABEL).every((k) => (x.memory[k] ?? '') === (mem[k] ?? '')))?.id;
  const save = async () => {
    setBusy(true);
    setErr(null);
    setOk(false);
    try {
      await api(`/projects/${p.slug}/limits`, { method: 'PUT', body: { memory: mem, cpus } });
      setOk(true);
      reload();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSection
      id={id}
      title="Kaynak sınırı"
      desc="Projenin kullanabileceği en fazla bellek ve işlemci. Sınıra ulaşan bileşen yavaşlar ya da yeniden başlar; diğer projeler etkilenmez."
    >
      <OptionCards
        label="Hazır boyut"
        columns={3}
        compact
        disabled={!admin}
        value={preset ?? null}
        onChange={(id) => {
          const x = PRESETS.find((y) => y.id === id)!;
          setMem(Object.fromEntries(Object.keys(LABEL).map((k) => [k, x.memory[k] ?? ''])));
        }}
        options={PRESETS.map((x) => ({ id: x.id, label: x.label, hint: x.hint }))}
      />
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="text-muted">İşlemci sınırı (bileşen başına):</span>
        <select value={cpus} disabled={!admin} onChange={(e) => setCpus(e.target.value)} className="!w-auto">
          <option value="">sınırsız</option>
          {['0.5', '1', '1.5', '2', '3', '4'].map((c) => (
            <option key={c} value={c}>
              {c} çekirdek
            </option>
          ))}
        </select>
        <span className="text-muted">
          Toplam bellek sınırı ≈ <b className="num text-[var(--text)]">{(total / 1024).toFixed(1)} GB</b>
        </span>
        <button type="button" className="text-xs text-muted underline" onClick={() => setAdv(!adv)}>
          {adv ? 'Ayrıntıları gizle' : 'Bileşen bazında ayarla'}
        </button>
      </div>
      {adv && (
        <table className="w-full text-sm">
          <thead className="text-xs text-muted">
            <tr>
              <th className="py-1 text-left font-normal">Bileşen</th>
              <th className="py-1 text-left font-normal">Şu an</th>
              <th className="py-1 text-left font-normal">Sınır</th>
            </tr>
          </thead>
          <tbody>
            {Object.keys(LABEL).map((k) => {
              const used = p.services
                ? Object.entries(p.services).find(([s]) => s === k || (k === 'supavisor' && s === 'supavisor'))?.[1]
                    .memBytes
                : undefined;
              return (
                <tr key={k} className="border-t border-line">
                  <td className="py-1.5">{LABEL[k]}</td>
                  <td className="py-1.5 text-muted">{used ? fmtMem(used) : '—'}</td>
                  <td className="py-1.5">
                    <input
                      className="!w-28 !py-1 !text-xs"
                      disabled={!admin}
                      value={mem[k] ?? ''}
                      placeholder={data.memory[k].default}
                      onChange={(e) => setMem({ ...mem, [k]: e.target.value.trim().toLowerCase() })}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <ErrorBox error={err} />
      {ok && <Notice tone="ok">Uygulandı. Değişen bileşenler yeniden başlatıldı.</Notice>}
      {admin ? (
        <div className="flex justify-end">
          <Button variant="primary" loading={busy} onClick={save} disabled={p.status !== 'running'}>
            Uygula
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted">Sınırları yöneticiler değiştirebilir.</p>
      )}
    </SettingsSection>
  );
}
