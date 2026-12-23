// Size of a one-click service: presets that set each container's memory
// limit and the settings inside it (Postgres buffers, MongoDB cache, Redis
// maxmemory, Node heap, ClickHouse caches). Redis also has a mode.

import { useTranslation } from 'react-i18next';
import enSizes from '../../../../server/src/locales/en/sizes.json';
import { formatMb } from '../../i18n/format.ts';
import { OptionCards } from '../../components/ui/index.ts';

export type SizePreset = { id: string; label: string; hint: string; containers: Record<string, number>; mb: number };
export type ServiceMode = { id: string; label: string; hint: string };
export type Sizing = {
  id?: string; // the template id
  sizes?: SizePreset[];
  defaultSize?: string;
  modes?: ServiceMode[];
  defaultMode?: string;
  tuning?: string[];
};

/** An amount in MB ("512 MB", "1.5 GB"); kept for the pages that import it from here. */
export const fmtMb = formatMb;

// A dynamic key of the server's catalogs (sizes:…, templates:…); typed as one known key.
type CatalogKey = 'sizes:labels.small';
const enTuning: Record<string, string[] | undefined> = enSizes.tuning;

/**
 * The texts of a one-click service in the panel's language. The server sends
 * them in English, with the template, size and mode ids; the translations are
 * the server's own catalogs (apps/server/src/locales/<lng>/sizes.json and
 * templates.json, the `sizes` and `templates` namespaces). A text with no
 * translation (a template newer than the panel) is shown as the server sent it.
 */
export function useServiceTexts() {
  const { t, i18n } = useTranslation(['sizes', 'templates']);
  const pick = (key: string, fallback: string) => (i18n.exists(key) ? t(key as CatalogKey) : fallback);
  return {
    description: (tpl: string, fallback: string) => pick(`templates:${tpl}.description`, fallback),
    firstRun: (tpl: string, fallback: string) => pick(`templates:${tpl}.firstRun`, fallback),
    sizeLabel: (p: { id: string; label: string }) => pick(`sizes:labels.${p.id}`, p.label),
    sizeHint: (tpl: string | undefined, p: { id: string; hint: string }) =>
      p.id === 'unlimited' ? pick('sizes:hints.unlimited', p.hint) : pick(`sizes:hints.${tpl}.${p.id}`, p.hint),
    modeLabel: (tpl: string | undefined, m: { id: string; label: string }) =>
      pick(`sizes:modes.${tpl}.${m.id}.label`, m.label),
    modeHint: (tpl: string | undefined, m: { id: string; hint: string }) =>
      pick(`sizes:modes.${tpl}.${m.id}.hint`, m.hint),
    // Tuning notes have no ids: a note is translated when it is the catalog's English note at that place.
    tuning: (tpl: string | undefined, notes: string[]) =>
      notes.map((x, i) => (tpl && enTuning[tpl]?.[i] === x ? pick(`sizes:tuning.${tpl}.${i}`, x) : x)),
  };
}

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
  const texts = useServiceTexts();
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
          label: texts.sizeLabel(p),
          hint: <span className="tabular-nums">{p.mb ? formatMb(p.mb) : t('size.noLimit')}</span>,
        }))}
      />
      {cur && <p className="text-xs text-muted">{texts.sizeHint(sizing.id, cur)}</p>}
      {sizing.modes && (
        <OptionCards
          label={t('size.mode')}
          disabled={disabled}
          value={mode}
          onChange={onMode}
          options={sizing.modes.map((m) => ({
            id: m.id,
            label: texts.modeLabel(sizing.id, m),
            hint: texts.modeHint(sizing.id, m),
            tag: m.id === sizing.defaultMode ? t('size.default') : undefined,
          }))}
        />
      )}
    </div>
  );
}
