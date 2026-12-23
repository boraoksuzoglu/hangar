// Groups and savings beside the map.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api } from '../../lib/api.ts';
import { formatList, formatMb } from '../../i18n/format.ts';
import { Modal, usePoll } from '../../components/ui/index.ts';
import {
  GROUP_COLOR,
  GroupIcon,
  GroupsManager,
  NewGroupModal,
  SuggestionRow,
  type GroupsData,
} from '../../components/groups/index.ts';
import { Row, Panel } from './Vitals.tsx';

// Components that run but are not used (suggestions; see the project's Management tab).
export function SavingsRow() {
  const { t } = useTranslation(['overview', 'common']);
  const { data } = usePoll(
    () =>
      api<{ projects: { slug: string; name: string; savings: { label: string; mb: number }[] }[]; mb: number }>(
        '/savings',
      ),
    300_000,
  );
  if (!data?.projects.length) return null;
  const first = data.projects[0];
  return (
    <Row label={t('savings.label')}>
      <Link
        to={`/projects/${first.slug}/danger`}
        className="text-[var(--accent-text)] hover:underline"
        title={data.projects
          .map((p) => t('savings.project', { name: p.name, items: formatList(p.savings.map((s) => s.label)) }))
          .join('\n')}
      >
        ~{formatMb(data.mb)} · {t('common:counts.project', { count: data.projects.length })}
      </Link>
    </Row>
  );
}

// Groups on the summary: "New group", suggested groups (one click) and the manager.
export function GroupsPanel({ reload }: { reload: () => void }) {
  const { t } = useTranslation('overview');
  const { data, reload: again } = usePoll(() => api<GroupsData>('/groups'), 60_000);
  const [manage, setManage] = useState(false);
  const [adding, setAdding] = useState(false);
  if (!data) return null;
  const refresh = () => {
    again();
    reload();
  };
  return (
    <Panel className="space-y-2">
      <div className="flex items-center justify-between pb-1">
        <span className="flex items-center gap-2 text-sm font-medium">
          <GroupIcon size={14} color={GROUP_COLOR} /> {t('groupsPanel.title')}
          <span className="text-muted tabular-nums">{data.groups.length}</span>
        </span>
        <span className="flex items-center gap-3">
          <button className="text-[12px] text-[var(--accent-text)] hover:underline" onClick={() => setAdding(true)}>
            {t('groupsPanel.newGroup')}
          </button>
          {data.groups.length > 0 && (
            <button className="text-[12px] text-muted hover:text-strong" onClick={() => setManage(true)}>
              {t('groupsPanel.manage')}
            </button>
          )}
        </span>
      </div>
      {!data.groups.length && !data.suggestions.length && (
        <div className="text-[12px] text-muted">{t('groupsPanel.hint')}</div>
      )}
      {data.suggestions.slice(0, 2).map((s) => (
        <SuggestionRow key={s.key} s={s} reload={refresh} compact />
      ))}
      {data.suggestions.length > 2 && (
        <div className="text-[11px] text-muted">{t('groupsPanel.more', { count: data.suggestions.length - 2 })}</div>
      )}
      <Modal open={manage} onClose={() => (setManage(false), refresh())} title={t('groupsPanel.title')}>
        {manage && <GroupsManager onChange={reload} />}
      </Modal>
      <NewGroupModal open={adding} onClose={() => setAdding(false)} onCreated={refresh} />
    </Panel>
  );
}
