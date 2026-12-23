// All groups, with suggestions for new ones.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { formatList } from '../../i18n/format.ts';
import { Button, EmptyState, ErrorBox, LoadGate, usePoll } from '../ui/index.ts';
import { type GroupItem, GROUP_COLOR, groupPath, memberPath, type Suggestion, type GroupsData } from './model.ts';
import { GroupIcon, MemberIcon } from './GroupTag.tsx';
import { NewGroupForm } from './GroupForms.tsx';

function GroupRow({ g, reload }: { g: GroupItem; reload: () => void }) {
  const { t } = useTranslation(['groups', 'common']);
  const [edit, setEdit] = useState(false);
  const [name, setName] = useState(g.name);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 rounded-inner bg-surface-1 p-3">
      <div className="flex items-center gap-2">
        <GroupIcon size={15} color={GROUP_COLOR} />
        {edit ? (
          <form
            className="flex flex-1 gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              run(() => api(`/groups/${g.slug}`, { method: 'PATCH', body: { name } }).then(() => setEdit(false)));
            }}
          >
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={40}
              autoFocus
              className="!py-1 text-sm"
            />
            <Button type="submit" loading={busy} disabled={!name.trim()}>
              {t('common:actions.save')}
            </Button>
            <Button type="button" variant="ghost" onClick={() => (setEdit(false), setName(g.name))}>
              {t('common:actions.cancel')}
            </Button>
          </form>
        ) : (
          <>
            <Link to={groupPath(g.slug)} className="truncate font-medium hover:text-[var(--accent-text)]">
              {g.name}
            </Link>
            <span className="text-[11px] text-muted">{t('resources', { count: g.members.length })}</span>
            <span className="ml-auto flex gap-1">
              <Link
                to={groupPath(g.slug)}
                className="inline-flex items-center rounded-control-sm px-2.5 py-1 text-xs text-muted transition hover:bg-surface-2 hover:text-[var(--text)]"
              >
                {t('common:actions.open')}
              </Link>
            </span>
            {g.canEdit && (
              <span className="flex gap-1">
                <Button variant="ghost" className="!px-2.5 !py-1 text-xs" onClick={() => setEdit(true)}>
                  {t('common:actions.rename')}
                </Button>
                <Button
                  variant="ghost"
                  className={`!px-2.5 !py-1 text-xs ${confirm ? '!text-[var(--bad)]' : ''}`}
                  loading={busy && confirm}
                  onClick={() =>
                    confirm ? run(() => api(`/groups/${g.slug}`, { method: 'DELETE' })) : setConfirm(true)
                  }
                  onBlur={() => setConfirm(false)}
                >
                  {confirm ? t('areYouSure') : t('common:actions.delete')}
                </Button>
              </span>
            )}
          </>
        )}
      </div>
      {g.members.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {g.members.map((m) => (
            <Link
              key={`${m.type}:${m.slug}`}
              to={memberPath(m)}
              className="inline-flex items-center gap-1.5 rounded-pill bg-surface-2 px-2 py-0.5 text-[12px] hover:bg-surface-4"
            >
              <MemberIcon m={m} size={11} />
              {m.name}
            </Link>
          ))}
        </div>
      )}
      <ErrorBox error={err} />
    </div>
  );
}

export function SuggestionRow({
  s,
  reload,
  compact = false,
}: {
  s: Suggestion;
  reload: () => void;
  compact?: boolean;
}) {
  const { t } = useTranslation('groups');
  const [busy, setBusy] = useState<'' | 'make' | 'skip'>('');
  const [err, setErr] = useState<string | null>(null);
  const run = async (kind: 'make' | 'skip') => {
    setBusy(kind);
    setErr(null);
    try {
      if (kind === 'make')
        await api('/groups', {
          method: 'POST',
          body: { name: s.name, members: s.members.map((m) => ({ type: m.type, slug: m.slug })) },
        });
      else await api('/groups/suggestions/dismiss', { method: 'POST', body: { key: s.key } });
      reload();
    } catch (e) {
      setErr(errorText(e));
      setBusy('');
    }
  };
  const why = formatList(
    [...new Set(s.links.map((l) => l.kind))].map((k) => t(`linkKind.${k}`)),
    'unit',
    'short',
  );
  return (
    <div className="space-y-2 rounded-inner border border-dashed border-[var(--line-strong)] p-3">
      <div className="flex items-center gap-2">
        <GroupIcon size={14} color={GROUP_COLOR} />
        <span className="truncate font-medium">{s.name}</span>
        <span className="truncate text-[11px] text-muted">{why}</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {s.members.map((m) => (
          <span
            key={`${m.type}:${m.slug}`}
            className="inline-flex items-center gap-1.5 rounded-pill bg-surface-2 px-2 py-0.5 text-[12px]"
          >
            <MemberIcon m={m} size={11} />
            {m.name}
          </span>
        ))}
      </div>
      <div className={`flex gap-1.5 ${compact ? '' : 'justify-end'}`}>
        <Button
          variant="primary"
          className="!px-3 !py-1 text-xs"
          loading={busy === 'make'}
          disabled={!!busy}
          onClick={() => run('make')}
        >
          {t('suggestion.make')}
        </Button>
        <Button
          variant="ghost"
          className="!px-3 !py-1 text-xs"
          loading={busy === 'skip'}
          disabled={!!busy}
          onClick={() => run('skip')}
        >
          {t('suggestion.dismiss')}
        </Button>
      </div>
      <ErrorBox error={err} />
    </div>
  );
}

/** Groups (rename / delete) and suggested groups. */
export function GroupsManager({ onChange }: { onChange?: () => void }) {
  const { t } = useTranslation('groups');
  const { data, error, reload } = usePoll(() => api<GroupsData>('/groups'), 0);
  const [adding, setAdding] = useState(false);
  const refresh = () => {
    reload();
    onChange?.();
  };
  if (!data) return <LoadGate error={error} onRetry={reload} variant="section" />;
  if (adding) return <NewGroupForm onCancel={() => setAdding(false)} onCreated={() => (setAdding(false), refresh())} />;
  return (
    <div className="space-y-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted">{t('hint')}</span>
        <Button variant="primary" className="!px-3 !py-1 text-xs" onClick={() => setAdding(true)}>
          {t('newGroup')}
        </Button>
      </div>
      {data.suggestions.length > 0 && (
        <div className="space-y-2">
          <div className="eyebrow">{t('manager.suggestions')}</div>
          {data.suggestions.map((s) => (
            <SuggestionRow key={s.key} s={s} reload={refresh} />
          ))}
        </div>
      )}
      <div className="space-y-2">
        <div className="eyebrow">{t('title')}</div>
        {data.groups.length === 0 && (
          <EmptyState
            size="compact"
            icon={<GroupIcon size={16} />}
            title={t('manager.empty')}
            description={data.suggestions.length ? t('manager.emptyHint') : undefined}
          />
        )}
        {data.groups.map((g) => (
          <GroupRow key={g.slug} g={g} reload={refresh} />
        ))}
      </div>
    </div>
  );
}
