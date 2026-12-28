// Which device used which database, and when (never websites).

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api.ts';
import { formatDate, formatRelativeTime } from '../../i18n/format.ts';
import { Button, Card, Dot, EmptyState, LoadGate, SettingsSection, usePoll } from '../../components/ui/index.ts';
import { type Vpn, type VpnUse } from './shared.ts';

const FEW = 8;

export function UsesSection({ v }: { v: Vpn }) {
  const { t } = useTranslation(['vpn', 'common']);
  const { data, error, reload } = usePoll(() => api<{ uses: VpnUse[] }>(`/vpns/${v.id}/uses`), 15_000, [v.id]);
  const [all, setAll] = useState(false);
  const uses = data?.uses ?? [];
  const title = (u: VpnUse) => (u.kind === 'server' ? t('access.server', { port: u.port }) : u.title);
  return (
    <SettingsSection id="vpn-uses" wide plain title={t('uses.title')} desc={t('uses.desc')}>
      {!data ? (
        <LoadGate error={error} onRetry={reload} />
      ) : (
        <Card>
          {uses.length === 0 ? (
            <EmptyState size="compact" icon="server" title={t('uses.empty')} description={t('uses.emptyHint')} />
          ) : (
            <ul className="divide-y divide-[var(--line)]">
              {(all ? uses : uses.slice(0, FEW)).map((u) => (
                <li key={u.id} className="flex items-center gap-3 px-4 py-3 sm:px-5">
                  <Dot color={u.now ? 'var(--ok)' : 'var(--idle)'} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">{title(u)}</div>
                    <div className="truncate text-xs text-muted">{u.device}</div>
                  </div>
                  <div className="shrink-0 text-right text-xs text-muted">
                    <div className={u.now ? 'text-[var(--accent-text)]' : undefined}>
                      {u.now ? t('uses.now') : formatRelativeTime(u.to)}
                    </div>
                    <div>{when(u)}</div>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {!all && uses.length > FEW && (
            <div className="border-t border-[var(--line)] px-4 py-3 sm:px-5">
              <Button onClick={() => setAll(true)}>{t('common:actions.showAll')}</Button>
            </div>
          )}
        </Card>
      )}
    </SettingsSection>
  );
}

/** "28 Dec 14:20", "28 Dec 14:20 – 15:10", or with both days. */
function when(u: VpnUse) {
  const from = formatDate(u.from, 'dayTime');
  if (u.now || formatDate(u.to, 'dayTime') === from) return from;
  const sameDay = formatDate(u.from, 'date') === formatDate(u.to, 'date');
  return `${from} – ${formatDate(u.to, sameDay ? 'hourMinute' : 'dayTime')}`;
}
