// i18n-pending: settings-uptime — strings here are not translated yet; translate them, then delete this line.
import { useState, type FormEvent } from 'react';
import { api } from '../api.ts';
import {
  ask,
  Button,
  Card,
  EmptyState,
  ErrorBox,
  Field,
  LoadGate,
  SettingsSection,
  SettingsStack,
  Switch,
  Toggle,
  usePoll,
} from '../ui.tsx';
import { UptimeBars } from './Status.tsx';

type Monitor = {
  id: number;
  name: string;
  url: string;
  interval_s: number;
  keyword: string;
  public: number;
  state: 'up' | 'down' | 'partial' | 'unknown';
  locations?: {
    loc: number;
    server: string;
    ok: boolean;
    ms: number | null;
    code: number | null;
    error: string;
    ts: number;
  }[];
  last_check: number | null;
  last_ms: number | null;
  last_error: string;
  since: number | null;
  days: { day: string; uptime: number; ms: number }[];
  uptime90: number | null;
  last24: { t: number; ms: number; ok: number }[];
};
type Data = { monitors: Monitor[]; suggestions: { name: string; url: string; target: string }[]; auto?: boolean };

const ago = (s: number | null) => {
  if (!s) return '—';
  const m = Math.round((Date.now() / 1000 - s) / 60);
  return m < 1 ? 'az önce' : m < 60 ? `${m} dk` : m < 1440 ? `${Math.round(m / 60)} sa` : `${Math.round(m / 1440)} gün`;
};

function Spark({ pts }: { pts: { ms: number; ok: number }[] }) {
  if (pts.length < 2) return <div className="h-8" />;
  const max = Math.max(...pts.map((p) => p.ms), 1);
  const w = 160;
  const h = 32;
  const d = pts
    .map(
      (p, i) =>
        `${i ? 'L' : 'M'}${((i / (pts.length - 1)) * w).toFixed(1)},${(h - 2 - (p.ms / max) * (h - 4)).toFixed(1)}`,
    )
    .join('');
  return (
    <svg width={w} height={h} className="overflow-visible" aria-label="son 24 saat cevap süresi">
      <path d={d} fill="none" stroke="var(--cyan)" strokeWidth={2} strokeLinejoin="round" />
    </svg>
  );
}

export function UptimePage() {
  const { data, error, reload, setData } = usePoll(() => api<Data>('/uptime'), 30_000);
  const [f, setF] = useState({ name: '', url: '', interval: 60, keyword: '', public: false });
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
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
  const add = (e: FormEvent) => {
    e.preventDefault();
    act('add', async () => {
      await api('/uptime', { method: 'POST', body: f });
      setF({ name: '', url: '', interval: 60, keyword: '', public: false });
    });
  };
  // Shown at once; put back if the server refuses.
  const setPublic = async (m: Monitor, on: boolean) => {
    const patch = (v: number) =>
      setData((d) => (d ? { ...d, monitors: d.monitors.map((x) => (x.id === m.id ? { ...x, public: v } : x)) } : d));
    patch(on ? 1 : 0);
    setErr(null);
    try {
      await api(`/uptime/${m.id}`, { method: 'PATCH', body: { public: on } });
    } catch (e) {
      patch(m.public);
      setErr((e as Error).message);
    }
  };
  const statusUrl = `${location.origin}/status`;
  const shown = data.monitors.filter((m) => m.public).length;
  return (
    <SettingsStack>
      <SettingsSection
        title="Durum sayfası"
        desc="Herkese açık sayfa. Yalnızca “Durum sayfasında göster” işaretli izlemeler görünür; ad ve durum gösterilir, adres ve hata gösterilmez."
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <a
            href={statusUrl}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 font-medium break-all hover:underline"
          >
            {statusUrl} ↗
          </a>
          <span className="text-xs text-muted">
            {shown ? `${shown} izleme gösteriliyor` : 'Hiçbiri işaretli değil; sayfa boş görünür.'}
          </span>
        </div>
      </SettingsSection>
      <SettingsSection
        wide
        plain
        title="İzlenen adresler"
        desc="Adresler her sunucudan ayrı kontrol edilir; hiçbir sunucudan art arda iki kez ulaşılamazsa erişilemiyor sayılır."
      >
        <div className="space-y-4">
          <ErrorBox error={err} />
          {data.monitors.length === 0 && (
            <EmptyState
              icon="list"
              title="Henüz izlenen adres yok"
              description="Aşağıdan bir adres ekle ya da otomatik izlemeyi aç."
            />
          )}
          {data.monitors.length > 0 && (
            <Card>
              <div className="divide-y divide-[var(--line)]">
                {data.monitors.map((m) => (
                  <div key={m.id} className="space-y-2 px-5 py-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 font-medium">
                          <span
                            style={{
                              color:
                                m.state === 'up'
                                  ? 'var(--accent-text)'
                                  : m.state === 'down'
                                    ? 'var(--bad)'
                                    : m.state === 'partial'
                                      ? 'var(--warn)'
                                      : undefined,
                            }}
                          >
                            ●
                          </span>
                          {m.name}
                          <span className="text-xs font-normal text-muted">
                            {m.state === 'up'
                              ? 'çalışıyor'
                              : m.state === 'down'
                                ? `erişilemiyor (${ago(m.since)})`
                                : m.state === 'partial'
                                  ? `bazı sunuculardan erişilemiyor (${ago(m.since)})`
                                  : 'bekleniyor'}
                          </span>
                        </div>
                        <div className="truncate text-xs text-muted">{m.url}</div>
                        {m.last_error && <div className="text-xs break-words text-[var(--bad)]">{m.last_error}</div>}
                        {(m.locations?.length ?? 0) > 1 && (
                          <div className="mt-1 flex flex-wrap gap-1.5 text-[11px]">
                            {m.locations!.map((l) => (
                              <span
                                key={l.loc}
                                title={l.error || `HTTP ${l.code ?? '—'}`}
                                className="flex items-center gap-1 rounded-pill bg-surface-2 px-2 py-0.5"
                              >
                                <span
                                  className="h-1.5 w-1.5 rounded-full"
                                  style={{ background: l.ok ? 'var(--ok)' : 'var(--bad)' }}
                                />
                                {l.server}
                                <span className="text-muted tabular-nums">{l.ok ? `${l.ms} ms` : 'erişilemedi'}</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                        <Spark pts={m.last24} />
                        <div className="text-right text-xs">
                          <div className="num text-base">{m.last_ms ?? '—'} ms</div>
                          <div className="text-muted">
                            %{m.uptime90 !== null ? (m.uptime90 * 100).toFixed(2) : '—'} · 90 gün
                          </div>
                        </div>
                        <label className="flex items-center gap-2 text-xs text-muted">
                          <Switch
                            checked={!!m.public}
                            onChange={(v) => setPublic(m, v)}
                            label={`${m.name}: durum sayfasında göster`}
                          />
                          <span className="whitespace-nowrap">Durum sayfasında göster</span>
                        </label>
                        <Button
                          variant="ghost"
                          onClick={async () =>
                            (await ask({ title: `${m.name} izlemesi silinsin mi?`, confirm: 'Sil' })) &&
                            act(`d${m.id}`, () => api(`/uptime/${m.id}`, { method: 'DELETE' }))
                          }
                        >
                          Sil
                        </Button>
                      </div>
                    </div>
                    <UptimeBars days={m.days} />
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      </SettingsSection>
      <SettingsSection
        title="Otomatik izleme"
        desc="Yeni bir proje ya da uygulama açıldığında adresi kendiliğinden izlemeye alınır."
      >
        <Toggle
          checked={!!data.auto}
          onChange={(v) => act('auto', () => api('/uptime/auto', { method: 'PUT', body: { enabled: v } }))}
          label="Yeni eklenenleri otomatik izle"
          hint="Yeni projeler ve uygulamalar (hazır uygulamalar dahil) için gizli bir izleme eklenir."
        />
      </SettingsSection>
      {data.suggestions.length > 0 && (
        <SettingsSection
          title="İzlenmeyen adresler"
          desc="Hangar'daki projelerin ve uygulamaların henüz izlenmeyen adresleri. Tıkla, izlemeye al."
        >
          <div className="flex flex-wrap gap-2">
            {data.suggestions.map((s) => (
              <button
                key={s.url}
                type="button"
                className="rounded-control-sm border border-line px-3 py-1 text-xs hover:border-[var(--line-strong)]"
                onClick={() =>
                  act(`s${s.url}`, () =>
                    api('/uptime', { method: 'POST', body: { name: s.name, url: s.url, target: s.target } }),
                  )
                }
              >
                + {s.name}
              </button>
            ))}
            <Button
              variant="ghost"
              loading={busy === 'all'}
              onClick={() =>
                act('all', async () => {
                  for (const s of data.suggestions)
                    await api('/uptime', { method: 'POST', body: { name: s.name, url: s.url, target: s.target } });
                })
              }
            >
              Tümünü izle
            </Button>
          </div>
        </SettingsSection>
      )}
      <SettingsSection
        title="Adres ekle"
        desc="Hangar dışındaki siteler de olur. Adres düzenli aralıkla çağrılır; yanıt gelmezse ya da beklenen kelime yoksa bildirim gider."
      >
        <form className="space-y-4" onSubmit={add}>
          <div className="grid gap-3 sm:grid-cols-[1fr_2fr_120px]">
            <Field label="Ad">
              <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Web sitesi" />
            </Field>
            <Field label="Adres">
              <input
                value={f.url}
                onChange={(e) => setF({ ...f, url: e.target.value.trim() })}
                placeholder="https://example.com"
              />
            </Field>
            <Field label="Aralık">
              <select value={f.interval} onChange={(e) => setF({ ...f, interval: Number(e.target.value) })}>
                {[30, 60, 120, 300, 600].map((s) => (
                  <option key={s} value={s}>
                    {s < 60 ? `${s} sn` : `${s / 60} dk`}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="Beklenen kelime" hint="İsteğe bağlı. Boşsa 2xx/3xx yanıtı yeterli.">
            <input value={f.keyword} onChange={(e) => setF({ ...f, keyword: e.target.value })} />
          </Field>
          <Toggle
            checked={f.public}
            onChange={(v) => setF({ ...f, public: v })}
            label="Durum sayfasında göster"
            hint="Yalnızca ad ve durum gösterilir."
          />
          <div className="flex justify-end">
            <Button variant="primary" type="submit" loading={busy === 'add'} disabled={!f.url}>
              Ekle
            </Button>
          </div>
        </form>
      </SettingsSection>
    </SettingsStack>
  );
}
