// The icon and the label of a group, and the filter in lists.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { compareText } from '../../i18n/format.ts';
import { KindIcon, KIND_COLOR, Modal } from '../ui/index.ts';
import { BrandLogo, hasBrand } from '../brands.tsx';
import { type MemberType, memberKind, type GroupRef, groupPath } from './model.ts';
import { NewGroupButton } from './GroupForms.tsx';
import { GroupsManager } from './GroupsManager.tsx';

/** A stack of layers: the group's icon everywhere. */
export function GroupIcon({ size = 14, color = 'currentColor' }: { size?: number; color?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="m12 3 9 5-9 5-9-5z" />
      <path d="m3 13 9 5 9-5" />
      <path d="m3 17.5 9 5 9-5" opacity={0.55} />
    </svg>
  );
}

export function MemberIcon({
  m,
  size = 14,
}: {
  m: { type: MemberType; template?: string; category?: string };
  size?: number;
}) {
  const kind = memberKind(m);
  if (m.type === 'service' && kind === 'app' && hasBrand(m.template)) return <BrandLogo id={m.template} size={size} />;
  return (
    <span style={{ color: KIND_COLOR[kind] }} className="inline-flex">
      <KindIcon kind={kind} size={size} />
    </span>
  );
}

/** A resource's group; opens the group's canvas (not a link: it sits inside the resource's card link). */
export function GroupTag({ group }: { group: GroupRef | null | undefined }) {
  const { t } = useTranslation('groups');
  const navigate = useNavigate();
  if (!group) return null;
  const open = (e: { preventDefault: () => void; stopPropagation: () => void }) => {
    e.preventDefault();
    e.stopPropagation();
    navigate(groupPath(group.slug));
  };
  return (
    <span
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={(e) => e.key === 'Enter' && open(e)}
      className="inline-flex max-w-[140px] cursor-pointer items-center gap-1 rounded-pill border border-[var(--line)] bg-surface-2 px-2 py-1 text-[11px] text-[var(--text)]/85 transition hover:border-[var(--line-strong)] hover:text-[var(--text)]"
      title={t('tag.title', { name: group.name })}
    >
      <GroupIcon size={11} />
      <span className="truncate">{group.name}</span>
    </span>
  );
}

/** Filter pills for a list: all, each group, ungrouped; plus "Groups" (manager). */
export function GroupFilter({
  items,
  value,
  onChange,
  onGroupsChange,
}: {
  items: { group?: GroupRef | null }[];
  value: string;
  onChange: (v: string) => void;
  onGroupsChange?: () => void;
}) {
  const { t } = useTranslation('groups');
  const [manage, setManage] = useState(false);
  const groups = new Map<string, GroupRef>();
  for (const x of items) if (x.group) groups.set(x.group.slug, x.group);
  const list = [...groups.values()].sort((a, b) => compareText(a.name, b.name));
  const pill = (on: boolean) =>
    `flex items-center gap-1.5 rounded-control-sm px-3 py-1 transition ${on ? 'bg-tab font-semibold text-tab-ink' : 'text-muted hover:text-strong'}`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {list.length > 0 && (
        <div className="glass flex max-w-full flex-wrap items-center gap-0.5 rounded-control p-1 text-[12.5px]">
          <button className={pill(value === '')} onClick={() => onChange('')}>
            {t('filter.all')}
          </button>
          {list.map((g) => (
            <button
              key={g.slug}
              className={pill(value === g.slug)}
              onClick={() => onChange(value === g.slug ? '' : g.slug)}
            >
              <GroupIcon size={11} />
              {g.name}
            </button>
          ))}
          <button className={pill(value === '-')} onClick={() => onChange(value === '-' ? '' : '-')}>
            {t('filter.ungrouped')}
          </button>
        </div>
      )}
      <button
        className="flex items-center gap-1.5 rounded-control px-3 py-1.5 text-[12.5px] text-muted transition hover:bg-surface-2 hover:text-strong"
        onClick={() => setManage(true)}
      >
        <GroupIcon size={12} /> {t('title')}
      </button>
      <NewGroupButton className="!px-3 !py-1 text-[12.5px]" />
      <Modal open={manage} onClose={() => (setManage(false), onGroupsChange?.())} title={t('title')}>
        {manage && <GroupsManager onChange={onGroupsChange} />}
      </Modal>
    </div>
  );
}
