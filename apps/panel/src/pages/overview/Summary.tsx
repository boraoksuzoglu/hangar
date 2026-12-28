// The server at a glance, while nothing is chosen.

import { useTranslation } from 'react-i18next';
import { fmtMem } from '../../lib/api.ts';
import { formatDate } from '../../i18n/format.ts';
import { Dot, isReadyApp } from '../../components/ui/index.ts';
import { type Overview, type Node, type ServiceRow, KIND, problemNode } from './model.ts';
import type { VpnItem } from '../vpn/shared.ts';
import { Panel, Big, Row } from './Vitals.tsx';
import { SavingsRow, GroupsPanel } from './GroupsPanel.tsx';
import { NodeIcon } from './NodeIcon.tsx';

export function Summary({
  d,
  roomFor,
  nodes,
  services,
  vpns,
  onSelect,
  reload,
}: {
  d: Overview;
  roomFor: number;
  nodes: Node[];
  services: ServiceRow[];
  vpns: VpnItem[];
  onSelect: (id: string) => void;
  reload: () => void;
}) {
  const { t } = useTranslation(['overview', 'common']);
  const b = d.lastNightlyBackup;
  // Ready-made web apps and WireGuard count as apps, not services.
  const ready = services.filter(isReadyApp);
  const readyRunning = ready.filter((s) => s.status === 'running').length;
  const heavy = nodes
    .filter((n) => n.kind !== 'other' && n.mem)
    .sort((a, c) => c.mem - a.mem)
    .slice(0, 4);
  return (
    <div className="space-y-3">
      <Panel className="space-y-4">
        <div className="text-sm font-medium">{t('common:fields.status')}</div>
        <div className="grid grid-cols-3 gap-2">
          <Big
            value={d.counts.projectsRunning}
            total={d.counts.projects}
            label="Supabase"
            color={KIND.supabase.color}
          />
          <Big
            value={d.counts.appsLive + readyRunning + vpns.filter((v) => v.state === 'running').length}
            total={d.counts.apps + ready.length + vpns.length}
            label={t('summary.apps')}
            color={KIND.app.color}
          />
          <Big
            value={Math.max(0, (d.counts.servicesRunning ?? 0) - readyRunning)}
            total={Math.max(0, (d.counts.services ?? 0) - ready.length)}
            label={t('summary.services')}
            color={KIND.service.color}
          />
        </div>
        <div className="space-y-2 text-sm">
          <Row label={t('summary.lastBackup')}>
            {!b ? (
              <span className="text-muted">{t('summary.noneYet')}</span>
            ) : (
              <span className="flex items-center gap-2">
                <Dot
                  color={b.status === 'ok' ? 'var(--ok)' : b.status === 'running' ? 'var(--warn)' : 'var(--bad)'}
                  size={6}
                />
                {t(
                  b.status === 'ok'
                    ? 'summary.backup.ok'
                    : b.status === 'running'
                      ? 'summary.backup.running'
                      : 'summary.backup.failed',
                )}
                {b.finished_at && <span className="text-muted">· {formatDate(b.finished_at, 'dayTime')}</span>}
              </span>
            )}
          </Row>
          <Row label={t('summary.deployQueue')}>
            {d.deploys.current ? (
              <span className="text-[var(--warn)]">{t('summary.building', { count: d.deploys.queued })}</span>
            ) : (
              t('common:values.empty')
            )}
          </Row>
          <Row label={t('summary.capacity')}>{t('summary.roomFor', { count: roomFor })}</Row>
          <SavingsRow />
        </div>
      </Panel>
      {d.problems.length > 0 && (
        <Panel className="space-y-2 !border-[var(--bad)]/30">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Dot color="var(--bad)" pulse /> {t('summary.problems')}
          </div>
          {d.problems.map((p) => (
            <button
              key={p.key}
              className="block w-full rounded-row bg-[var(--bad)]/[0.07] px-3 py-2 text-left text-[13px] hover:bg-[var(--bad)]/[0.12]"
              onClick={() => onSelect(problemNode(p.key))}
            >
              {p.reason}
              <div className="text-[11px] text-muted">
                {t('summary.since', { time: formatDate(p.since, 'hourMinute') })}
              </div>
            </button>
          ))}
        </Panel>
      )}
      <GroupsPanel reload={reload} />
      {heavy.length > 0 && (
        <Panel className="space-y-1.5">
          <div className="pb-1 text-sm font-medium">{t('summary.topMemory')}</div>
          {heavy.map((n) => (
            <button
              key={n.id}
              onClick={() => onSelect(n.id)}
              className="flex w-full items-center gap-2.5 rounded-row px-2 py-1.5 text-left text-[13px] hover:bg-surface-2"
            >
              <NodeIcon n={n} size={15} />
              <span className="truncate">{n.name}</span>
              <span className="ml-auto text-muted tabular-nums">{fmtMem(n.mem)}</span>
            </button>
          ))}
          <div className="pt-1 text-[11px] text-muted">{t('summary.clickHint')}</div>
        </Panel>
      )}
    </div>
  );
}
