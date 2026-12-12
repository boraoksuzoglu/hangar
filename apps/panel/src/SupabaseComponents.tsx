// i18n-pending: projects — strings here are not translated yet; translate them, then delete this line.
// Which Supabase services a project runs. The database and the gateway always
// run; Studio, the SQL tools (postgres-meta) and Edge Functions start when they
// are needed. Everything else is a choice: each costs memory.
import { chipClass, Switch } from './ui.tsx';

export type Components = { auth: boolean; rest: boolean; storage: boolean; imgproxy: boolean; realtime: boolean };
export const DEFAULT_COMPONENTS: Components = {
  auth: true,
  rest: true,
  storage: true,
  imgproxy: false,
  realtime: false,
};

// Measured on a running project (MB, idle).
const BASE_MB = 140; // Postgres + gateway
export const COMPONENT_INFO: { key: keyof Components; label: string; mb: number; what: string; off: string }[] = [
  { key: 'auth', label: 'Auth', mb: 15, what: 'Kayıt, giriş ve oturumlar', off: 'Giriş ve kayıt çalışmaz.' },
  {
    key: 'rest',
    label: 'Data API',
    mb: 130,
    what: 'supabase.from() ile tablolara RLS korumalı erişim',
    off: 'supabase.from() çalışmaz. Veritabanına yalnızca doğrudan bağlanılır.',
  },
  {
    key: 'storage',
    label: 'Storage',
    mb: 85,
    what: 'Dosya yükleme ve indirme',
    off: 'Dosya yükleme ve indirme çalışmaz.',
  },
  {
    key: 'imgproxy',
    label: 'Görsel dönüştürme',
    mb: 60,
    what: "Storage'daki görselleri boyutlandırır. Storage gerekir.",
    off: 'Görseller olduğu gibi sunulur.',
  },
  {
    key: 'realtime',
    label: 'Realtime',
    mb: 245,
    what: 'Tablo değişiklikleri, broadcast ve presence',
    off: 'Canlı güncellemeler çalışmaz.',
  },
];

export const PRESETS: { label: string; hint: string; c: Components }[] = [
  {
    label: 'Database only',
    hint: 'Yalnızca Postgres',
    c: { auth: false, rest: false, storage: false, imgproxy: false, realtime: false },
  },
  {
    label: 'Lite',
    hint: 'Postgres ve Auth',
    c: { auth: true, rest: false, storage: false, imgproxy: false, realtime: false },
  },
  { label: 'Standard', hint: 'Auth, Data API ve Storage', c: DEFAULT_COMPONENTS },
  {
    label: 'Full',
    hint: 'Tüm bileşenler',
    c: { auth: true, rest: true, storage: true, imgproxy: true, realtime: true },
  },
];

export const estimateMb = (c: Components) =>
  BASE_MB + COMPONENT_INFO.reduce((a, x) => a + (c[x.key] && (x.key !== 'imgproxy' || c.storage) ? x.mb : 0), 0);

export function ComponentsPicker({
  value,
  onChange,
  disabled,
  presets = true,
}: {
  value: Components;
  onChange: (c: Components) => void;
  disabled?: boolean;
  presets?: boolean;
}) {
  const set = (k: keyof Components, v: boolean) => {
    const next = { ...value, [k]: v };
    if (k === 'storage' && !v) next.imgproxy = false;
    if (k === 'imgproxy' && v) next.storage = true;
    onChange(next);
  };
  const same = (a: Components, b: Components) => (Object.keys(a) as (keyof Components)[]).every((k) => a[k] === b[k]);
  const on = COMPONENT_INFO.filter((x) => value[x.key]).length;
  return (
    <div className="space-y-3">
      {presets && (
        <div role="group" aria-label="Hazır seçimler" className="flex flex-wrap gap-1.5">
          {PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              disabled={disabled}
              title={p.hint}
              aria-pressed={same(value, p.c)}
              onClick={() => onChange(p.c)}
              className={chipClass(same(value, p.c))}
            >
              {p.label}
            </button>
          ))}
        </div>
      )}
      <div className="overflow-hidden rounded-inner border border-[var(--line)]">
        {/* What always runs: marked, not a choice. */}
        <div className="flex items-start gap-3 bg-surface-0 px-3.5 py-3 sm:px-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-sm font-medium">Veritabanı + gateway</span>
              <span className="inline-flex items-center gap-1 rounded-pill border border-[var(--line)] px-2 py-px text-[11px] text-muted">
                <svg
                  width="10"
                  height="10"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden
                >
                  <path d="M7 11V8a5 5 0 0 1 10 0v3M5.5 11h13v9h-13z" />
                </svg>
                her zaman açık
              </span>
            </div>
            <div className="mt-0.5 text-xs text-muted">
              Postgres ve API gateway. Studio, SQL araçları ve Edge Functions gerektiğinde açılır.
            </div>
          </div>
          <MbBadge mb={BASE_MB} on />
        </div>
        <ul className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
          {COMPONENT_INFO.map((x) => {
            const checked = value[x.key];
            return (
              <li key={x.key}>
                {/* The whole row toggles: a label forwards clicks to its switch. */}
                <label
                  className={`flex items-start gap-3 px-3.5 py-3 transition sm:px-4 ${disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-surface-0'}`}
                >
                  <span className="min-w-0 flex-1">
                    <span className={`block text-sm font-medium transition ${checked ? '' : 'text-muted'}`}>
                      {x.label}
                    </span>
                    <span className="mt-0.5 block text-xs text-muted">{checked ? x.what : `Kapalı: ${x.off}`}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-3">
                    <MbBadge mb={x.mb} on={checked} />
                    <Switch checked={checked} onChange={(v) => set(x.key, v)} label={x.label} disabled={disabled} />
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
        <div className="flex items-center justify-between gap-4 border-t border-[var(--line)] bg-surface-0 px-3.5 py-3 sm:px-4">
          <div className="min-w-0">
            <div className="text-[13px] font-medium">Tahmini bellek</div>
            <div className="text-xs text-muted">
              {on} / {COMPONENT_INFO.length} bileşen açık · boşta ölçülen değerler
            </div>
          </div>
          <div className="num shrink-0 text-[26px] leading-none text-strong">
            ~{estimateMb(value)}
            <span className="ml-1 text-xs tracking-normal text-muted">MB</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** A component's memory as a quiet badge; struck through while it is off. */
function MbBadge({ mb, on }: { mb: number; on: boolean }) {
  return (
    <span
      className={`rounded-pill border border-[var(--line)] bg-surface-1 px-2 py-0.5 text-[11px] whitespace-nowrap tabular-nums transition ${
        on ? 'text-[var(--text)]/80' : 'text-muted line-through decoration-[var(--muted)]/60'
      }`}
    >
      ~{mb} MB
    </span>
  );
}
