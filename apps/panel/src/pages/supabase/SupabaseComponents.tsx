// Which Supabase services a project runs. The database and the gateway always
// run; Studio, the SQL tools (postgres-meta) and Edge Functions start when they
// are needed. Everything else is a choice: each costs memory.
import { useTranslation } from 'react-i18next';
import { formatMb, formatNumber } from '../../i18n/format.ts';
import { chipClass, Switch } from '../../components/ui/index.ts';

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
// The texts are in the projects namespace: picker.items.<key>.label / what / off.
export const COMPONENT_INFO: { key: keyof Components; mb: number }[] = [
  { key: 'auth', mb: 15 },
  { key: 'rest', mb: 130 },
  { key: 'storage', mb: 85 },
  { key: 'imgproxy', mb: 60 },
  { key: 'realtime', mb: 245 },
];

type PresetId = 'databaseOnly' | 'lite' | 'standard' | 'full';
export const PRESETS: { id: PresetId; c: Components }[] = [
  { id: 'databaseOnly', c: { auth: false, rest: false, storage: false, imgproxy: false, realtime: false } },
  { id: 'lite', c: { auth: true, rest: false, storage: false, imgproxy: false, realtime: false } },
  { id: 'standard', c: DEFAULT_COMPONENTS },
  { id: 'full', c: { auth: true, rest: true, storage: true, imgproxy: true, realtime: true } },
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
  const { t } = useTranslation(['projects', 'common']);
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
        <div role="group" aria-label={t('picker.presets.label')} className="flex flex-wrap gap-1.5">
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={disabled}
              title={t(`picker.presets.${p.id}.hint`)}
              aria-pressed={same(value, p.c)}
              onClick={() => onChange(p.c)}
              className={chipClass(same(value, p.c))}
            >
              {t(`picker.presets.${p.id}.label`)}
            </button>
          ))}
        </div>
      )}
      <div className="overflow-hidden rounded-inner border border-[var(--line)]">
        {/* What always runs: marked, not a choice. */}
        <div className="flex items-start gap-3 bg-surface-0 px-3.5 py-3 sm:px-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-sm font-medium">{t('picker.base.label')}</span>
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
                {t('picker.base.alwaysOn')}
              </span>
            </div>
            <div className="mt-0.5 text-xs text-muted">{t('picker.base.desc')}</div>
          </div>
          <MbBadge mb={BASE_MB} on />
        </div>
        <ul className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
          {COMPONENT_INFO.map((x) => {
            const checked = value[x.key];
            const label = t(`picker.items.${x.key}.label`);
            return (
              <li key={x.key}>
                {/* The whole row toggles: a label forwards clicks to its switch. */}
                <label
                  className={`flex items-start gap-3 px-3.5 py-3 transition sm:px-4 ${disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-surface-0'}`}
                >
                  <span className="min-w-0 flex-1">
                    <span className={`block text-sm font-medium transition ${checked ? '' : 'text-muted'}`}>
                      {label}
                    </span>
                    <span className="mt-0.5 block text-xs text-muted">
                      {checked
                        ? t(`picker.items.${x.key}.what`)
                        : t('picker.off', { text: t(`picker.items.${x.key}.off`) })}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-3">
                    <MbBadge mb={x.mb} on={checked} />
                    <Switch checked={checked} onChange={(v) => set(x.key, v)} label={label} disabled={disabled} />
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
        <div className="flex items-center justify-between gap-4 border-t border-[var(--line)] bg-surface-0 px-3.5 py-3 sm:px-4">
          <div className="min-w-0">
            <div className="text-[13px] font-medium">{t('picker.estimate')}</div>
            <div className="text-xs text-muted">
              {t('picker.onCount', { on: formatNumber(on), total: formatNumber(COMPONENT_INFO.length) })}
            </div>
          </div>
          <div className="num shrink-0 text-[26px] leading-none text-strong">
            ~{formatNumber(estimateMb(value))}
            <span className="ml-1 text-xs tracking-normal text-muted">{t('common:units.mb')}</span>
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
      ~{formatMb(mb)}
    </span>
  );
}
