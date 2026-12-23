// Creating a group and adding resources to it.

import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { compareText, foldSearch } from '../../i18n/format.ts';
import { Button, EmptyState, ErrorBox, LoadGate, Modal, isReadyApp } from '../ui/index.ts';
import { type MemberType, type GroupRef, memberKind, groupPath } from './model.ts';
import { MemberIcon, GroupIcon } from './GroupTag.tsx';

// ---------------- new group / add members ----------------

type Candidate = {
  key: string;
  type: MemberType;
  slug: string;
  name: string;
  sub: string;
  group: GroupRef | null;
  template?: string;
  category?: string;
};

export function useCandidates() {
  const [list, setList] = useState<Candidate[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    type Row = {
      slug: string;
      name: string;
      group?: GroupRef | null;
      domain?: string | null;
      template?: string;
      templateName?: string;
      category?: string;
    };
    Promise.all([
      api<{ apps: Row[] }>('/apps'),
      api<{ services: Row[] }>('/services'),
      api<{ projects: Row[] }>('/projects'),
    ])
      .then(([a, s, p]) => {
        const of = (type: MemberType, rows: Row[], sub: (r: Row) => string) =>
          rows
            .map((r) => ({
              key: `${type}:${r.slug}`,
              type,
              slug: r.slug,
              name: r.name,
              sub: sub(r),
              group: r.group ?? null,
              template: r.template,
              category: r.category,
            }))
            .sort((x, y) => compareText(x.name, y.name));
        // A ready-made app's "· ready-made" is added when it is shown (in the language of the moment).
        setList([
          ...of('app', a.apps, (r) => r.domain ?? r.slug),
          ...of('service', s.services, (r) => r.templateName ?? r.slug),
          ...of('project', p.projects, (r) => r.domain ?? r.slug),
        ]);
      })
      .catch((e) => setErr(errorText(e)));
  }, []);
  return { list, err };
}

/**
 * Apps, services and Supabase projects to pick, by type, with a search; each
 * shows its current group (picking it moves it). `target`: the group being
 * filled (its members are left out). `more`: other things to pick, above the
 * resources; `moving` false: picking a resource does not move it to a group.
 */
export function ResourceChecklist({
  list,
  selected,
  onChange,
  target,
  more = [],
  moving = true,
}: {
  list: Candidate[];
  selected: Set<string>;
  onChange: (s: Set<string>) => void;
  target?: string;
  more?: { title: string; rows: { key: string; name: string; sub: string; icon: ReactNode }[] }[];
  moving?: boolean;
}) {
  const { t } = useTranslation('groups');
  const [q, setQ] = useState('');
  // The line under the name; a ready-made app says so.
  const subOf = useCallback(
    (c: Candidate) => (c.type === 'service' && isReadyApp(c) ? t('checklist.readySub', { name: c.sub }) : c.sub),
    [t],
  );
  const shown = useMemo(() => {
    const needle = foldSearch(q.trim());
    return list
      .filter((c) => c.group?.slug !== target || !target)
      .filter((c) => !needle || foldSearch(`${c.name} ${c.slug} ${subOf(c)}`).includes(needle));
  }, [list, q, target, subOf]);
  const toggle = (k: string) => {
    const n = new Set(selected);
    if (n.has(k)) n.delete(k);
    else n.add(k);
    onChange(n);
  };
  const types: MemberType[] = ['app', 'service', 'project'];
  const needle = foldSearch(q.trim());
  const others = more
    .map((m) => ({ ...m, rows: m.rows.filter((r) => !needle || foldSearch(`${r.name} ${r.sub}`).includes(needle)) }))
    .filter((m) => m.rows.length);
  const rowClass = (on: boolean) =>
    `flex cursor-pointer items-center gap-2.5 rounded-row border px-2.5 py-1.5 transition ${on ? 'border-[var(--accent-line)]/40 bg-[var(--accent)]/[0.06]' : 'border-transparent hover:bg-surface-1'}`;
  return (
    <div className="space-y-2">
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={t('checklist.search')}
        aria-label={t('checklist.searchLabel')}
        className="!py-1.5 text-sm"
      />
      <div className="h-[min(46vh,420px)] space-y-3 overflow-y-auto pr-1">
        {others.map((m) => (
          <fieldset key={m.title} className="space-y-1">
            <legend className="eyebrow mb-1">
              {m.title} <span className="tabular-nums">· {m.rows.length}</span>
            </legend>
            {m.rows.map((r) => (
              <label key={r.key} className={rowClass(selected.has(r.key))}>
                <input type="checkbox" checked={selected.has(r.key)} onChange={() => toggle(r.key)} />
                <span className="inline-flex text-muted">{r.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{r.name}</span>
                  <span className="block truncate text-[11.5px] text-muted">{r.sub}</span>
                </span>
              </label>
            ))}
          </fieldset>
        ))}
        {types.map((type) => {
          // Ready-made web apps are listed with the apps.
          const rows = shown
            .filter((c) => memberKind(c) === (type === 'project' ? 'supabase' : type))
            .sort((x, y) => compareText(x.name, y.name));
          if (!rows.length) return null;
          return (
            <fieldset key={type} className="space-y-1">
              <legend className="eyebrow mb-1">
                {t(`types.${type}`)} <span className="tabular-nums">· {rows.length}</span>
              </legend>
              {rows.map((c) => {
                const on = selected.has(c.key);
                const moves = moving && on && c.group && c.group.slug !== target;
                return (
                  <label key={c.key} className={rowClass(on)}>
                    <input type="checkbox" checked={on} onChange={() => toggle(c.key)} />
                    <MemberIcon m={c} size={13} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{c.name}</span>
                      <span className="block truncate text-[11.5px] text-muted">{subOf(c)}</span>
                    </span>
                    {c.group && (
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-pill border px-2 py-0.5 text-[11px] ${moves ? 'border-[var(--warn)]/40 text-[var(--warn)]' : 'border-[var(--line)] text-muted'}`}
                        title={t('checklist.currentGroup', { name: c.group.name })}
                      >
                        <GroupIcon size={10} />
                        {moves ? t('checklist.moves', { name: c.group.name }) : c.group.name}
                      </span>
                    )}
                  </label>
                );
              })}
            </fieldset>
          );
        })}
        {!shown.length &&
          !others.length &&
          (list.length ? (
            <EmptyState size="compact" icon="search" title={t('checklist.noMatch')} />
          ) : (
            <EmptyState
              size="compact"
              icon="layers"
              title={t('checklist.empty')}
              description={t('checklist.emptyHint')}
            />
          ))}
      </div>
    </div>
  );
}

const membersOf = (keys: Set<string>) =>
  [...keys].map((k) => ({ type: k.slice(0, k.indexOf(':')) as MemberType, slug: k.slice(k.indexOf(':') + 1) }));

/** Name + checklist; creates the group and opens its page. */
export function NewGroupForm({
  initial = [],
  onCancel,
  onCreated,
}: {
  initial?: string[];
  onCancel: () => void;
  onCreated?: (slug: string) => void;
}) {
  const { t } = useTranslation(['groups', 'common']);
  const navigate = useNavigate();
  const { list, err: loadErr } = useCandidates();
  const [name, setName] = useState('');
  const [selected, setSelected] = useState(() => new Set(initial));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ group: { slug: string } }>('/groups', {
        method: 'POST',
        body: { name: name.trim(), members: membersOf(selected) },
      });
      onCreated?.(r.group.slug);
      navigate(groupPath(r.group.slug));
    } catch (e2) {
      setErr(errorText(e2));
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-4 text-sm">
      <label className="block space-y-1.5">
        <span className="text-[13px] font-medium">{t('create.name')}</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={40}
          placeholder={t('create.namePlaceholder')}
          autoFocus
        />
      </label>
      <div className="space-y-1.5">
        <div className="text-[13px] font-medium">{t('create.resources')}</div>
        {list ? (
          <ResourceChecklist list={list} selected={selected} onChange={setSelected} />
        ) : (
          <LoadGate error={loadErr} variant="rows" count={4} />
        )}
      </div>
      <ErrorBox error={err} />
      <div className="flex items-center justify-end gap-2">
        <span className="mr-auto text-xs text-muted">
          {selected.size ? t('create.selected', { count: selected.size }) : t('create.later')}
        </span>
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t('common:actions.cancel')}
        </Button>
        <Button type="submit" variant="primary" disabled={!name.trim()} loading={busy}>
          {t('create.submit')}
        </Button>
      </div>
    </form>
  );
}

export function NewGroupModal({
  open,
  onClose,
  initial,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  initial?: string[];
  onCreated?: (slug: string) => void;
}) {
  const { t } = useTranslation('groups');
  return (
    <Modal open={open} onClose={onClose} title={t('create.title')}>
      {open && <NewGroupForm initial={initial} onCancel={onClose} onCreated={(s) => (onClose(), onCreated?.(s))} />}
    </Modal>
  );
}

export function NewGroupButton({
  className = '',
  variant = 'secondary',
}: {
  className?: string;
  variant?: 'primary' | 'secondary' | 'ghost';
}) {
  const { t } = useTranslation('groups');
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} className={className} onClick={() => setOpen(true)}>
        {t('newGroup')}
      </Button>
      <NewGroupModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}

/** "Add members" on a group's page: the same checklist, without the group's own members. */
export function AddMembersModal({
  open,
  onClose,
  group,
  onAdded,
}: {
  open: boolean;
  onClose: () => void;
  group: { slug: string; name: string };
  onAdded: () => void;
}) {
  const { t } = useTranslation('groups');
  return (
    <Modal open={open} onClose={onClose} title={t('addMembers.title', { name: group.name })}>
      {open && <AddMembersForm group={group} onCancel={onClose} onAdded={() => (onClose(), onAdded())} />}
    </Modal>
  );
}

function AddMembersForm({
  group,
  onCancel,
  onAdded,
}: {
  group: { slug: string };
  onCancel: () => void;
  onAdded: () => void;
}) {
  const { t } = useTranslation(['groups', 'common']);
  const { list, err: loadErr } = useCandidates();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`/groups/${group.slug}/members`, { method: 'POST', body: { members: membersOf(selected) } });
      onAdded();
    } catch (e2) {
      setErr(errorText(e2));
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-4 text-sm">
      {list ? (
        <ResourceChecklist list={list} selected={selected} onChange={setSelected} target={group.slug} />
      ) : (
        <LoadGate error={loadErr} variant="rows" count={4} />
      )}
      <ErrorBox error={err} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t('common:actions.cancel')}
        </Button>
        <Button type="submit" variant="primary" disabled={!selected.size} loading={busy}>
          {selected.size ? t('addMembers.submit', { count: selected.size }) : t('common:actions.add')}
        </Button>
      </div>
    </form>
  );
}
