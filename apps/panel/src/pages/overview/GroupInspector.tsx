// Details of the chosen group.

import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api, fmtMem } from '../../lib/api.ts';
import { formatNumber, memParts } from '../../i18n/format.ts';
import { Dot, StatusBadge, statusColor, usePoll } from '../../components/ui/index.ts';
import { GroupIcon, groupPath, memberKind, memberPath, type MemberType } from '../../components/groups/index.ts';
import { type Node, KIND } from './model.ts';
import { NodeIcon, Icon } from './NodeIcon.tsx';

// A member's node id (a ready-made app keeps its service id).
const memberId = (m: { type: MemberType; slug: string }) => `${m.type === 'project' ? 'supabase' : m.type}:${m.slug}`;

// A group: its members on this server with their containers, and a note
// about members on other servers.
type GroupDetail = {
  members: {
    type: MemberType;
    slug: string;
    name: string;
    status: string;
    server: number | null;
    serverName: string | null;
    memBytes: number | null;
    containers: { name: string; memBytes: number | null }[];
    category?: string;
  }[];
};

export function GroupInspector({
  n,
  hubName,
  onClose,
}: {
  n: Node;
  hubName: (id: number) => string;
  onClose: () => void;
}) {
  const { t } = useTranslation(['overview', 'common']);
  const { data } = usePoll(() => api<GroupDetail>(`/groups/${n.slug}`), 15_000, [n.slug]);
  const members = n.members ?? [];
  const elsewhere = (data?.members ?? []).filter((m) => (m.server ?? 0) !== n.hub);
  const others = Math.max(0, (n.total ?? members.length) - members.length);
  const color = KIND.group.color;
  const [memV, memU] = n.mem ? memParts(n.mem) : ['—', ''];
  const resources = t('node.resources', { count: members.length });
  return (
    <div className="glass rise relative overflow-hidden rounded-card">
      <div
        className="pointer-events-none absolute -top-24 -right-16 h-56 w-56 rounded-full blur-3xl"
        style={{ background: color, opacity: 0.16 }}
      />
      <div className="relative space-y-5 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="eyebrow flex items-center gap-1.5" style={{ color }}>
              <GroupIcon size={13} />
              {t('inspector.group')}
            </div>
            <div className="mt-1.5 truncate text-[26px] leading-tight font-light tracking-tight">{n.name}</div>
            <div className="truncate text-sm text-muted">
              {hubName(n.hub) && others > 0 ? `${resources} · ${hubName(n.hub)}` : resources}
            </div>
          </div>
          <button
            className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-muted hover:bg-surface-4 hover:text-strong"
            onClick={onClose}
            aria-label={t('common:actions.close')}
          >
            ✕
          </button>
        </div>
        <div className="flex items-center justify-between gap-2">
          <StatusBadge status={n.status} />
          <Link
            to={groupPath(n.slug)}
            className="inline-flex items-center gap-1.5 rounded-control bg-[var(--accent)] px-3.5 py-1 text-[13px] font-semibold text-[var(--accent-ink)] hover:brightness-110"
            title={t('inspector.openCanvas')}
          >
            {t('common:actions.open')} <span aria-hidden>↗</span>
          </Link>
        </div>
        {n.problem && (
          <div className="rounded-inner border border-[var(--bad)]/30 bg-[var(--bad)]/[0.08] px-3 py-2 text-[13px]">
            {n.problem.replace(/<[^>]+>/g, '')}
          </div>
        )}
        <div className="grid grid-cols-3 gap-2">
          <div>
            <div className="eyebrow">{t('common:fields.memory')}</div>
            <div className="num text-[28px] leading-tight">
              {memV}
              <span className="text-sm text-muted"> {memU}</span>
            </div>
          </div>
          <div>
            <div className="eyebrow">{t('cpu')}</div>
            <div className="num text-[28px] leading-tight">
              {formatNumber(n.cpu, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
              <span className="text-sm text-muted">%</span>
            </div>
          </div>
          <div>
            <div className="eyebrow">{t('inspector.containers')}</div>
            <div className="num text-[28px] leading-tight">{n.containers}</div>
          </div>
        </div>
        <div className="space-y-2">
          <div className="eyebrow">{t('inspector.resources')}</div>
          {members.map((m) => {
            const det = data?.members.find((x) => memberId(x) === m.id);
            return (
              <div key={m.id} className="rounded-inner bg-surface-1 p-3">
                <Link to={m.to ?? '#'} className="flex items-center gap-2.5 text-[13.5px] hover:text-strong">
                  <NodeIcon n={m} size={15} />
                  <span className="truncate font-medium">{m.name}</span>
                  <Dot color={m.problem ? 'var(--bad)' : statusColor(m.status)} size={6} />
                  <span className="ml-auto text-muted tabular-nums">
                    {m.mem ? fmtMem(m.mem) : m.status === 'stopped' ? t('node.stopped') : '—'}
                  </span>
                  <span className="text-[var(--cyan)]">↗</span>
                </Link>
                <div className="mt-0.5 truncate pl-[25px] text-[11.5px] text-muted">
                  {m.ready
                    ? t('kind.ready')
                    : m.kind === 'app'
                      ? t('kind.app')
                      : m.kind === 'service'
                        ? t('kind.service')
                        : 'Supabase'}{' '}
                  · {m.sub}
                </div>
                {det && det.containers.length > 0 && (
                  <div className="mt-2 space-y-0.5 border-t border-[var(--line)] pt-2 pl-[25px]">
                    {det.containers.map((c) => (
                      <div key={c.name} className="flex items-center gap-2 text-[12px]">
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ok)]" />
                        <span className="truncate text-[var(--text)]/80">{c.name}</span>
                        <span className="ml-auto text-muted tabular-nums">{fmtMem(c.memBytes)}</span>
                      </div>
                    ))}
                  </div>
                )}
                {det && det.containers.length === 0 && (
                  <div className="mt-1 pl-[25px] text-[11.5px] text-muted">{t('inspector.noContainers')}</div>
                )}
              </div>
            );
          })}
        </div>
        {others > 0 && (
          <div className="space-y-1.5 rounded-inner border border-[var(--line)] px-3 py-2.5 text-[12.5px]">
            <div className="text-muted">{t('inspector.elsewhere', { count: others })}</div>
            {elsewhere.map((m) => (
              <Link
                key={`${m.type}:${m.slug}`}
                to={memberPath(m)}
                className="flex items-center gap-2 hover:text-strong"
              >
                <Icon kind={memberKind(m)} size={13} color={KIND[memberKind(m)].color} />
                <span className="truncate">{m.name}</span>
                <span className="ml-auto truncate text-muted">{m.serverName ?? hubName(m.server ?? 0)}</span>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
