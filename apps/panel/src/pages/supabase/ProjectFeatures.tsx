// Which parts of Supabase run, and what could be saved.

import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { COMPONENT_INFO, ComponentsPicker, type Components } from './SupabaseComponents.tsx';
import { api, errorText } from '../../lib/api.ts';
import { formatMb, formatNumber } from '../../i18n/format.ts';
import { ask, Button, ErrorBox, SettingsSection, usePoll } from '../../components/ui/index.ts';

// Unused components (after a grace period, only for projects with traffic):
// a suggestion with the memory it would free; nothing is turned off by itself.
function Savings({ slug, onApply }: { slug: string; onApply: (k: keyof Components) => void }) {
  const { t } = useTranslation(['projects', 'common']);
  const { data, reload } = usePoll(
    () =>
      api<{
        savings: { component: keyof Components; mb: number; days: number; requests: number }[];
      }>(`/projects/${slug}/savings`),
    0,
    [slug],
  );
  if (!data?.savings.length) return null;
  return (
    <div className="space-y-2">
      {data.savings.map((s) => (
        <div
          key={s.component}
          className="flex flex-wrap items-center justify-between gap-3 rounded-inner border border-[var(--accent-line)]/25 bg-[var(--accent)]/[0.06] px-4 py-3 text-sm"
        >
          <span>
            <Trans
              t={t}
              i18nKey="savings.unused"
              values={{ component: t(`picker.items.${s.component}.label`) }}
              components={{ b: <b /> }}
            />{' '}
            <span className="text-muted">
              {t('savings.detail', {
                count: s.days,
                requests: formatNumber(s.requests),
                component: t(`picker.items.${s.component}.label`),
                size: formatMb(s.mb),
              })}
            </span>
          </span>
          <span className="flex shrink-0 gap-2">
            <Button
              variant="ghost"
              onClick={() =>
                api(`/projects/${slug}/savings/dismiss`, { method: 'POST', body: { component: s.component } }).then(
                  reload,
                )
              }
            >
              {t('common:actions.hide')}
            </Button>
            <Button onClick={() => onApply(s.component)}>{t('savings.turnOff')}</Button>
          </span>
        </div>
      ))}
    </div>
  );
}

// Which Supabase services the project runs (only what it needs).
export function Features({ slug, id }: { slug: string; id?: string }) {
  const { t } = useTranslation(['projects', 'common']);
  const { data, reload } = usePoll(() => api<Components & { functions: boolean }>(`/projects/${slug}/features`), 0, [
    slug,
  ]);
  const [draft, setDraft] = useState<Components | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!data) return null;
  const cur: Components = {
    auth: data.auth,
    rest: data.rest,
    storage: data.storage,
    imgproxy: data.imgproxy,
    realtime: data.realtime,
  };
  const value = draft ?? cur;
  const changed = (Object.keys(cur) as (keyof Components)[]).filter((k) => value[k] !== cur[k]);
  const save = async () => {
    const off = COMPONENT_INFO.filter((x) => cur[x.key] && !value[x.key]);
    if (
      off.length &&
      !(await ask({
        title:
          off.length === 1
            ? t('features.confirmOne', { component: t(`picker.items.${off[0].key}.label`) })
            : t('features.confirmMany', { count: off.length }),
        body: (
          <ul className="space-y-1.5">
            {off.map((x) => (
              <li key={x.key}>
                <b className="font-medium text-[var(--text)]">{t(`picker.items.${x.key}.label`)}:</b>{' '}
                {t(`picker.items.${x.key}.off`)}
              </li>
            ))}
            <li>{t('features.dataKept')}</li>
          </ul>
        ),
        confirm: t('features.confirm'),
      }))
    )
      return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/projects/${slug}/features`, {
        method: 'PUT',
        body: Object.fromEntries(changed.map((k) => [k, value[k]])),
      });
      setDraft(null);
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSection id={id} title={t('features.title')} desc={t('features.desc')}>
      <Savings
        slug={slug}
        onApply={(k) => setDraft({ ...cur, [k]: false, ...(k === 'storage' ? { imgproxy: false } : {}) })}
      />
      <ComponentsPicker value={value} onChange={setDraft} disabled={busy} />
      {data.functions && <p className="text-xs text-muted">{t('features.functionsOn')}</p>}
      <ErrorBox error={err} />
      {changed.length > 0 && (
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setDraft(null)} disabled={busy}>
            {t('common:actions.cancel')}
          </Button>
          <Button variant="primary" loading={busy} onClick={save}>
            {t('common:actions.apply')}
          </Button>
        </div>
      )}
    </SettingsSection>
  );
}
