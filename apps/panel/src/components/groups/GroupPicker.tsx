// Choosing the group of a resource.

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Trans, useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { Button, ErrorBox, Loading } from '../ui/index.ts';
import { type MemberType, type GroupRef, type GroupItem, type GroupsData, groupPath } from './model.ts';
import { GroupIcon } from './GroupTag.tsx';
import { NewGroupModal } from './GroupForms.tsx';

/** "Group" on a resource page: pick one, make a new one, or none. */
export function GroupPicker({
  type,
  slug,
  group,
  onChange,
}: {
  type: MemberType;
  slug: string;
  group: GroupRef | null | undefined;
  onChange?: () => void;
}) {
  const { t } = useTranslation(['groups', 'common']);
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<GroupItem[] | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [wide, setWide] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    setErr(null);
    setName('');
    api<GroupsData>('/groups')
      .then((d) => setList(d.groups))
      .catch((e) => setErr(errorText(e)));
    const r = btn.current?.getBoundingClientRect();
    if (r) setPos({ left: Math.min(r.left, window.innerWidth - 300), top: r.bottom + 8 });
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  const path = `/${type === 'app' ? 'apps' : type === 'service' ? 'services' : 'projects'}/${slug}/group`;
  const set = async (body: { group?: string | null; newGroup?: string }) => {
    setBusy(true);
    setErr(null);
    try {
      await api(path, { method: 'PUT', body });
      setOpen(false);
      onChange?.();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const create = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) set({ newGroup: name.trim() });
  };
  return (
    <>
      <button
        ref={btn}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={`inline-flex items-center gap-1.5 rounded-pill border px-3 py-1 text-xs transition ${
          group
            ? 'border-[var(--line-strong)] bg-surface-2 hover:border-[var(--accent-line)]/50'
            : 'border-dashed border-[var(--line-strong)] text-[var(--text)]/80 hover:border-[var(--accent-line)]/60 hover:text-[var(--text)]'
        }`}
        title={group ? t('picker.current', { name: group.name }) : t('picker.addTitle')}
      >
        <GroupIcon size={12} />
        {group ? (
          <Trans
            t={t}
            i18nKey="picker.currentLabel"
            values={{ name: group.name }}
            components={{ muted: <span className="text-muted" /> }}
          />
        ) : (
          t('picker.add')
        )}
        <span className="text-muted">▾</span>
      </button>
      <NewGroupModal
        open={wide}
        onClose={() => setWide(false)}
        initial={[`${type}:${slug}`]}
        onCreated={() => onChange?.()}
      />
      {open &&
        pos &&
        createPortal(
          <div className="fixed inset-0 z-50" onMouseDown={() => setOpen(false)}>
            <div
              className="glass-strong rise absolute w-[280px] space-y-2 rounded-panel p-2 text-sm"
              style={{ left: pos.left, top: pos.top }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="px-2 pt-1 text-[11px] font-semibold tracking-wider text-muted uppercase">
                {t('group')}
              </div>
              {!list ? (
                <Loading variant="rows" count={2} className="px-2 py-1" />
              ) : (
                <div className="max-h-56 overflow-y-auto">
                  {list.map((g) => (
                    <button
                      key={g.slug}
                      disabled={busy}
                      onClick={() => set({ group: g.slug })}
                      className="flex w-full items-center gap-2 rounded-row px-2 py-1.5 text-left hover:bg-surface-3"
                    >
                      <span
                        className={`h-3.5 w-3.5 shrink-0 rounded-full border ${group?.slug === g.slug ? 'border-[var(--accent-line)] bg-[var(--accent)]' : 'border-[var(--line-strong)]'}`}
                      />
                      <span className="truncate">{g.name}</span>
                      <span className="ml-auto text-[11px] text-muted">{g.members.length}</span>
                    </button>
                  ))}
                  <button
                    disabled={busy || !group}
                    onClick={() => set({ group: null })}
                    className="flex w-full items-center gap-2 rounded-row px-2 py-1.5 text-left text-muted hover:bg-surface-3 disabled:opacity-50"
                  >
                    <span
                      className={`h-3.5 w-3.5 shrink-0 rounded-full border ${!group ? 'border-[var(--accent-line)] bg-[var(--accent)]' : 'border-[var(--line-strong)]'}`}
                    />
                    {t('picker.none')}
                  </button>
                </div>
              )}
              {group && (
                <Link
                  to={groupPath(group.slug)}
                  className="flex items-center gap-2 rounded-row px-2 py-1.5 text-[13px] text-muted hover:bg-surface-3 hover:text-strong"
                >
                  <GroupIcon size={12} /> {t('picker.open', { name: group.name })}{' '}
                  <span className="ml-auto text-[var(--cyan)]">↗</span>
                </Link>
              )}
              <form onSubmit={create} className="flex gap-1.5 border-t border-[var(--line)] px-1 pt-2">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={40}
                  placeholder={t('picker.newName')}
                  aria-label={t('picker.newName')}
                  className="!py-1 text-sm"
                />
                <Button type="submit" disabled={!name.trim()} loading={busy}>
                  {t('common:actions.create')}
                </Button>
              </form>
              <button
                onClick={() => (setOpen(false), setWide(true))}
                className="flex w-full items-center gap-2 rounded-row px-2 py-1.5 text-left text-[13px] text-muted hover:bg-surface-3 hover:text-strong"
              >
                {t('picker.newWithOthers')}
              </button>
              <ErrorBox error={err} />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
