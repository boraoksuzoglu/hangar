// Which events a channel gets.

import { useTranslation } from 'react-i18next';
import { chipClass } from '../../../components/ui/index.ts';
import { type Settings, type ChannelType, useLabels } from './model.ts';

export function EventPicker({
  s,
  value,
  onChange,
  type,
}: {
  s: Settings;
  value: string[];
  onChange: (v: string[]) => void;
  type: ChannelType;
}) {
  const { t } = useTranslation('settings-notifications');
  const label = useLabels();
  const has = (k: string) => value.includes(k);
  const toggle = (keys: string[], on: boolean) =>
    onChange(on ? [...new Set([...value, ...keys])] : value.filter((k) => !keys.includes(k)));
  const quick: { id: 'recommended' | 'all' | 'none'; keys: string[] }[] = [
    { id: 'recommended', keys: s.defaults[type] ?? [] },
    { id: 'all', keys: s.events.map((e) => e.key) },
    { id: 'none', keys: [] },
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">{t('picker.question')}</p>
        <div className="flex gap-1.5">
          {quick.map((q) => {
            const on = q.keys.length === value.length && q.keys.every(has);
            return (
              <button key={q.id} type="button" onClick={() => onChange(q.keys)} className={chipClass(on)}>
                {t(`picker.quick.${q.id}`)}
              </button>
            );
          })}
        </div>
      </div>
      {s.groups.map((g) => {
        const items = s.events.filter((e) => e.group === g);
        if (!items.length) return null;
        const keys = items.map((e) => e.key);
        const all = keys.every(has);
        const some = keys.some(has);
        return (
          <fieldset key={g} className="space-y-1.5">
            <legend className="mb-1 flex w-full items-center gap-2 text-[13px] font-medium">
              <input
                type="checkbox"
                checked={all}
                ref={(el) => {
                  if (el) el.indeterminate = some && !all;
                }}
                onChange={(e) => toggle(keys, e.target.checked)}
                aria-label={t('picker.groupAll', { group: label.group(s, g) })}
              />
              {label.group(s, g)}
            </legend>
            {items.map((e) => (
              <label key={e.key} className="flex cursor-pointer items-start gap-2 pl-6 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={has(e.key)}
                  onChange={(x) => toggle([e.key], x.target.checked)}
                />
                <span className={has(e.key) ? '' : 'text-muted'}>{label.event(e)}</span>
              </label>
            ))}
          </fieldset>
        );
      })}
      {type !== 'email' && has('weekly_report') && s.channels.some((c) => c.type === 'email' && c.enabled) && (
        <p className="text-xs text-muted">{t('picker.weeklyHint')}</p>
      )}
    </div>
  );
}
