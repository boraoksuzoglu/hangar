// i18n-pending: components — strings here are not translated yet; translate them, then delete this line.
// Size of a one-click service: presets that set each container's memory
// limit and the settings inside it (Postgres buffers, MongoDB cache, Redis
// maxmemory, Node heap, ClickHouse caches). Redis also has a mode.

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

export const fmtMb = (mb: number) =>
  mb >= 1024 ? `${(mb / 1024).toLocaleString('tr-TR', { maximumFractionDigits: 1 })} GB` : `${mb} MB`;

export function SizePicker({
  t,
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
  if (!t.sizes) return null;
  const cur = t.sizes.find((p) => p.id === size);
  return (
    <div className="space-y-3">
      <OptionCards
        label="Boyut"
        columns={4}
        compact
        disabled={disabled}
        value={size}
        onChange={onSize}
        options={t.sizes.map((p) => ({
          id: p.id,
          label: p.label,
          hint: <span className="tabular-nums">{p.mb ? fmtMb(p.mb) : 'sınır yok'}</span>,
        }))}
      />
      {cur && <p className="text-xs text-muted">{cur.hint}</p>}
      {t.modes && (
        <OptionCards
          label="Kullanım"
          disabled={disabled}
          value={mode}
          onChange={onMode}
          options={t.modes.map((m) => ({
            id: m.id,
            label: m.label,
            hint: m.hint,
            tag: m.id === t.defaultMode ? 'varsayılan' : undefined,
          }))}
        />
      )}
    </div>
  );
}
