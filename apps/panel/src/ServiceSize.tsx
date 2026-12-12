// Size of a one-click service: presets that set each container's memory
// limit and the settings inside it (Postgres buffers, MongoDB cache, Redis
// maxmemory, Node heap, ClickHouse caches). Redis also has a mode.

import { useTranslation } from 'react-i18next';
import { formatMb } from './i18n/format.ts';
import { OptionCards } from './ui.tsx';

export type SizePreset = { id: string; label: string; hint: string; containers: Record<string, number>; mb: number };
export type ServiceMode = { id: string; label: string; hint: string };
export type Sizing = {
  sizes?: SizePreset[];
  defaultSize?: string;
  modes?: ServiceMode[];
  defaultMode?: string;
  tuning?: string[];
};

/** An amount in MB ("512 MB", "1.5 GB"); kept for the pages that import it from here. */
export const fmtMb = formatMb;

export function SizePicker({
  t: sizing,
  size,
  mode,
  onSize,
  onMode,
  disabled,
}: {
  t: Sizing;
  size: string;
  mode: string;
  onSize: (s: string) => void;
  onMode: (m: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation('components');
  if (!sizing.sizes) return null;
  const cur = sizing.sizes.find((p) => p.id === size);
  return (
    <div className="space-y-3">
      <OptionCards
        label={t('size.label')}
        columns={4}
        compact
        disabled={disabled}
        value={size}
        onChange={onSize}
        options={sizing.sizes.map((p) => ({
          id: p.id,
          label: p.label,
          hint: <span className="tabular-nums">{p.mb ? formatMb(p.mb) : t('size.noLimit')}</span>,
        }))}
      />
      {cur && <p className="text-xs text-muted">{cur.hint}</p>}
      {sizing.modes && (
        <OptionCards
          label={t('size.mode')}
          disabled={disabled}
          value={mode}
          onChange={onMode}
          options={sizing.modes.map((m) => ({
            id: m.id,
            label: m.label,
            hint: m.hint,
            tag: m.id === sizing.defaultMode ? t('size.default') : undefined,
          }))}
        />
      )}
    </div>
  );
}
