// How long logs are kept.

import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { api, errorText } from '../../../lib/api.ts';
import { formatNumber } from '../../../i18n/format.ts';
import { ask, Button, ErrorBox, Field } from '../../../components/ui/index.ts';
import { type System, Section, when } from './shared.tsx';

const LOG_DAYS = [7, 14, 30, 60, 90, 180, 365];

/** For how many days container logs are kept, on every server. */
export function LogsSection({ data, reload }: { data: System; reload: () => void }) {
  const { t } = useTranslation(['settings-system', 'common']);
  const saved = data.logDays ?? 0;
  const [days, setDays] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const label = (n: number) => t('logs.days', { count: n, n: formatNumber(n) });
  const save = async () => {
    // Keeping longer, or everything, deletes nothing.
    const deletes = days > 0 && (saved === 0 || days < saved);
    if (
      deletes &&
      !(await ask({
        title: t('logs.askTitle', { days: label(days) }),
        body: t('logs.askBody'),
        confirm: t('common:actions.delete'),
      }))
    )
      return;
    setBusy(true);
    setErr(null);
    try {
      await api('/system/log-retention', { method: 'PUT', body: { days } });
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const main = data.mainName ?? t('disk.mainServer');
  const runs = [{ name: main, r: data.logs }, ...(data.servers ?? []).map((s) => ({ name: s.name, r: s.logs }))];
  return (
    <Section title={t('logs.title')} desc={t('logs.desc')}>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-56 flex-1">
          <Field label={t('logs.label')}>
            <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={0}>{t('logs.off')}</option>
              {[...new Set([...LOG_DAYS, ...(saved ? [saved] : [])])]
                .sort((a, b) => a - b)
                .map((n) => (
                  <option key={n} value={n}>
                    {label(n)}
                  </option>
                ))}
            </select>
          </Field>
        </div>
        <Button variant="primary" onClick={save} loading={busy} disabled={days === saved}>
          {t('common:actions.save')}
        </Button>
      </div>
      <p className="text-xs text-muted">{t('logs.hint')}</p>
      <ErrorBox error={err} />
      {saved > 0 &&
        runs.map(
          ({ name, r }) =>
            r && (
              <div key={name} className="space-y-1 text-xs text-muted">
                <div>
                  {runs.length > 1 && `${name} · `}
                  <Trans
                    t={t}
                    i18nKey="logs.last"
                    values={{ time: when(r.at), lines: formatNumber(r.lines) }}
                    components={{ b: <b /> }}
                  />
                </div>
                {r.otherDriver > 0 && <div>{t('logs.otherDriver', { n: formatNumber(r.otherDriver) })}</div>}
                {r.problems.length > 0 && (
                  <div className="text-[var(--warn-text)]">
                    {t('logs.problems')} {r.problems.join(' · ')}
                  </div>
                )}
              </div>
            ),
        )}
    </Section>
  );
}
