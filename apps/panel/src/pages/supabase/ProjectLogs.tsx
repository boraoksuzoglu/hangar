// Logs of the project's containers.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Service } from '../../lib/api.ts';
import { formatNumber } from '../../i18n/format.ts';
import { Button, ErrorBox, LogBox, usePoll } from '../../components/ui/index.ts';
import { Section } from './shared.tsx';

const LOG_LINES = 300;

export function Logs({ slug, services }: { slug: string; services: Service[] }) {
  const { t } = useTranslation(['projects', 'common']);
  const names = services.map((s) => s.service);
  const [service, setService] = useState(names.includes('auth') ? 'auth' : (names[0] ?? 'auth'));
  const { data, error, reload } = usePoll(
    () => api<{ text: string }>(`/projects/${slug}/logs/${service}?lines=${LOG_LINES}`),
    0,
    [slug, service],
  );
  return (
    <Section
      wide
      title={t('common:fields.logs')}
      desc={t('logs.desc', { n: formatNumber(LOG_LINES) })}
      right={
        <div className="flex gap-2">
          <select value={service} onChange={(e) => setService(e.target.value)} className="w-40">
            {names.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
          <Button onClick={reload}>{t('common:actions.refresh')}</Button>
        </div>
      }
    >
      <ErrorBox error={error} />
      <LogBox>{data ? data.text || t('logs.empty') : t('common:loading')}</LogBox>
    </Section>
  );
}
