// i18n-pending: groups — strings here are not translated yet; translate them, then delete this line.
// Groups ("Proje grupları"): several resources that make up one product.
// Tags and a filter for the lists, a picker for resource pages, a small
// manager (rename / delete, suggested groups) used on the Overview and in a
// dialog from the lists, and "Yeni grup" / "Üye ekle" with a checklist of
// the user's apps, services and Supabase projects. A ready-made web app
// (a template service with category "app") is shown as an app.

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router';
import { api } from './api.ts';
import {
  Button,
  EmptyState,
  ErrorBox,
  KindIcon,
  KIND_COLOR,
  LoadGate,
  Loading,
  Modal,
  usePoll,
  isReadyApp,
  servicePath,
} from './ui.tsx';
import { BrandLogo, hasBrand } from './brands.tsx';

export type GroupRef = { slug: string; name: string };
export type MemberType = 'app' | 'service' | 'project';
// Service members also carry their template and its category ("app": a ready-made web app).
export type GroupMember = {
  type: MemberType;
  slug: string;
  name: string;
  status: string;
  server: number | null;
  template?: string;
  category?: string;
};
export type GroupItem = { slug: string; name: string; createdAt: string; canEdit: boolean; members: GroupMember[] };
export type GroupLink = { a: string; b: string; kind: 'service' | 'supabase' | 'route' | 'repo' };
export type Suggestion = {
  key: string;
  name: string;
  members: { type: MemberType; slug: string; name: string; template?: string; category?: string }[];
  links: GroupLink[];
};
export type GroupsData = { groups: GroupItem[]; suggestions: Suggestion[] };

export const GROUP_COLOR = 'var(--group)';
export const memberPath = (m: { type: MemberType; slug: string; category?: string }) =>
  m.type === 'app' ? `/apps/${m.slug}` : m.type === 'service' ? servicePath(m) : `/projects/${m.slug}`;
/** How a member is shown: a ready-made web app as an app. */
export const memberKind = (m: { type: MemberType; category?: string }) =>
  m.type === 'project' ? 'supabase' : m.type === 'service' && isReadyApp(m) ? 'app' : m.type;
const LINK_LABEL: Record<GroupLink['kind'], string> = {
  service: 'servis',
  supabase: 'Supabase',
  route: 'yol',
  repo: 'aynı repo',
};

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

export const groupPath = (slug: string) => `/groups/${slug}`;

/** A resource's group; opens the group's canvas (not a link: it sits inside the resource's card link). */
export function GroupTag({ group }: { group: GroupRef | null | undefined }) {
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
      title={`Grup: ${group.name} (aç)`}
    >
      <GroupIcon size={11} />
      <span className="truncate">{group.name}</span>
    </span>
  );
}

/** Filter pills for a list: all, each group, ungrouped; plus "Gruplar" (manager). */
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
  const [manage, setManage] = useState(false);
  const groups = new Map<string, GroupRef>();
  for (const x of items) if (x.group) groups.set(x.group.slug, x.group);
  const list = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, 'tr'));
  const pill = (on: boolean) =>
    `flex items-center gap-1.5 rounded-control-sm px-3 py-1 transition ${on ? 'bg-tab font-semibold text-tab-ink' : 'text-muted hover:text-strong'}`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {list.length > 0 && (
        <div className="glass flex max-w-full flex-wrap items-center gap-0.5 rounded-control p-1 text-[12.5px]">
          <button className={pill(value === '')} onClick={() => onChange('')}>
            Tümü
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
            Grupsuz
          </button>
        </div>
      )}
      <button
        className="flex items-center gap-1.5 rounded-control px-3 py-1.5 text-[12.5px] text-muted transition hover:bg-surface-2 hover:text-strong"
        onClick={() => setManage(true)}
      >
        <GroupIcon size={12} /> Gruplar
      </button>
      <NewGroupButton className="!px-3 !py-1 text-[12.5px]" />
      <Modal open={manage} onClose={() => (setManage(false), onGroupsChange?.())} title="Gruplar">
        {manage && <GroupsManager onChange={onGroupsChange} />}
      </Modal>
    </div>
  );
}

export const matchGroup = (x: { group?: GroupRef | null }, filter: string) =>
  !filter || (filter === '-' ? !x.group : x.group?.slug === filter);

/** "Grup" on a resource page: pick one, make a new one, or none. */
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
      .catch((e) => setErr((e as Error).message));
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
      setErr((e as Error).message);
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
        title={group ? `Grup: ${group.name}` : 'Bir gruba ekle'}
      >
        <GroupIcon size={12} />
        {group ? (
          <>
            <span className="text-muted">Grup:</span> {group.name}
          </>
        ) : (
          'Gruba ekle'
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
              <div className="px-2 pt-1 text-[11px] font-semibold tracking-wider text-muted uppercase">Grup</div>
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
                    Grup yok
                  </button>
                </div>
              )}
              {group && (
                <Link
                  to={groupPath(group.slug)}
                  className="flex items-center gap-2 rounded-row px-2 py-1.5 text-[13px] text-muted hover:bg-surface-3 hover:text-strong"
                >
                  <GroupIcon size={12} /> {group.name} grubunu aç <span className="ml-auto text-[var(--cyan)]">↗</span>
                </Link>
              )}
              <form onSubmit={create} className="flex gap-1.5 border-t border-[var(--line)] px-1 pt-2">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={40}
                  placeholder="Yeni grup adı"
                  aria-label="Yeni grup adı"
                  className="!py-1 text-sm"
                />
                <Button type="submit" disabled={!name.trim()} loading={busy}>
                  Oluştur
                </Button>
              </form>
              <button
                onClick={() => (setOpen(false), setWide(true))}
                className="flex w-full items-center gap-2 rounded-row px-2 py-1.5 text-left text-[13px] text-muted hover:bg-surface-3 hover:text-strong"
              >
                + Başka kaynaklarla yeni grup…
              </button>
              <ErrorBox error={err} />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function GroupRow({ g, reload }: { g: GroupItem; reload: () => void }) {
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
      setErr((e as Error).message);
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
              Kaydet
            </Button>
            <Button type="button" variant="ghost" onClick={() => (setEdit(false), setName(g.name))}>
              Vazgeç
            </Button>
          </form>
        ) : (
          <>
            <Link to={groupPath(g.slug)} className="truncate font-medium hover:text-[var(--accent-text)]">
              {g.name}
            </Link>
            <span className="text-[11px] text-muted">{g.members.length} kaynak</span>
            <span className="ml-auto flex gap-1">
              <Link
                to={groupPath(g.slug)}
                className="inline-flex items-center rounded-control-sm px-2.5 py-1 text-xs text-muted transition hover:bg-surface-2 hover:text-[var(--text)]"
              >
                Aç
              </Link>
            </span>
            {g.canEdit && (
              <span className="flex gap-1">
                <Button variant="ghost" className="!px-2.5 !py-1 text-xs" onClick={() => setEdit(true)}>
                  Yeniden adlandır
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
                  {confirm ? 'Emin misin?' : 'Sil'}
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
      setErr((e as Error).message);
      setBusy('');
    }
  };
  const why = [...new Set(s.links.map((l) => LINK_LABEL[l.kind]))].join(', ');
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
          Grupla
        </Button>
        <Button
          variant="ghost"
          className="!px-3 !py-1 text-xs"
          loading={busy === 'skip'}
          disabled={!!busy}
          onClick={() => run('skip')}
        >
          Önerme
        </Button>
      </div>
      <ErrorBox error={err} />
    </div>
  );
}

/** Groups (rename / delete) and suggested groups. */
export function GroupsManager({ onChange }: { onChange?: () => void }) {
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
        <span className="text-muted">Birlikte çalışan kaynakları tek grupta topla.</span>
        <Button variant="primary" className="!px-3 !py-1 text-xs" onClick={() => setAdding(true)}>
          + Yeni grup
        </Button>
      </div>
      {data.suggestions.length > 0 && (
        <div className="space-y-2">
          <div className="eyebrow">Öneriler</div>
          {data.suggestions.map((s) => (
            <SuggestionRow key={s.key} s={s} reload={refresh} />
          ))}
        </div>
      )}
      <div className="space-y-2">
        <div className="eyebrow">Gruplar</div>
        {data.groups.length === 0 && (
          <EmptyState
            size="compact"
            icon={<GroupIcon size={16} />}
            title="Henüz grup yok"
            description={data.suggestions.length ? 'Bir öneriyi grupla ya da yeni bir grup oluştur.' : undefined}
          />
        )}
        {data.groups.map((g) => (
          <GroupRow key={g.slug} g={g} reload={refresh} />
        ))}
      </div>
    </div>
  );
}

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
const TYPE_TITLE: Record<MemberType, string> = {
  app: 'Uygulamalar',
  service: 'Servisler',
  project: 'Supabase projeleri',
};

function useCandidates() {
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
            .sort((x, y) => x.name.localeCompare(y.name, 'tr'));
        setList([
          ...of('app', a.apps, (r) => r.domain ?? r.slug),
          ...of('service', s.services, (r) =>
            isReadyApp(r) ? `${r.templateName ?? r.slug} · hazır` : (r.templateName ?? r.slug),
          ),
          ...of('project', p.projects, (r) => r.domain ?? r.slug),
        ]);
      })
      .catch((e) => setErr((e as Error).message));
  }, []);
  return { list, err };
}

/**
 * Apps, services and Supabase projects to pick, by type, with a search; each
 * shows its current group (picking it moves it). `target`: the group being
 * filled (its members are left out).
 */
function ResourceChecklist({
  list,
  selected,
  onChange,
  target,
}: {
  list: Candidate[];
  selected: Set<string>;
  onChange: (s: Set<string>) => void;
  target?: string;
}) {
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const t = q.trim().toLocaleLowerCase('tr');
    return list
      .filter((c) => c.group?.slug !== target || !target)
      .filter((c) => !t || `${c.name} ${c.slug} ${c.sub}`.toLocaleLowerCase('tr').includes(t));
  }, [list, q, target]);
  const toggle = (k: string) => {
    const n = new Set(selected);
    if (n.has(k)) n.delete(k);
    else n.add(k);
    onChange(n);
  };
  const types: MemberType[] = ['app', 'service', 'project'];
  return (
    <div className="space-y-2">
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Ara"
        aria-label="Kaynak ara"
        className="!py-1.5 text-sm"
      />
      <div className="h-[min(46vh,420px)] space-y-3 overflow-y-auto pr-1">
        {types.map((type) => {
          // Ready-made web apps are listed with the apps.
          const rows = shown
            .filter((c) => memberKind(c) === (type === 'project' ? 'supabase' : type))
            .sort((x, y) => x.name.localeCompare(y.name, 'tr'));
          if (!rows.length) return null;
          return (
            <fieldset key={type} className="space-y-1">
              <legend className="eyebrow mb-1">
                {TYPE_TITLE[type]} <span className="tabular-nums">· {rows.length}</span>
              </legend>
              {rows.map((c) => {
                const on = selected.has(c.key);
                const moves = on && c.group && c.group.slug !== target;
                return (
                  <label
                    key={c.key}
                    className={`flex cursor-pointer items-center gap-2.5 rounded-row border px-2.5 py-1.5 transition ${on ? 'border-[var(--accent-line)]/40 bg-[var(--accent)]/[0.06]' : 'border-transparent hover:bg-surface-1'}`}
                  >
                    <input type="checkbox" checked={on} onChange={() => toggle(c.key)} />
                    <MemberIcon m={c} size={13} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{c.name}</span>
                      <span className="block truncate text-[11.5px] text-muted">{c.sub}</span>
                    </span>
                    {c.group && (
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-pill border px-2 py-0.5 text-[11px] ${moves ? 'border-[var(--warn)]/40 text-[var(--warn)]' : 'border-[var(--line)] text-muted'}`}
                        title={`Şu an ${c.group.name} grubunda`}
                      >
                        <GroupIcon size={10} />
                        {moves ? `${c.group.name} grubundan taşınır` : c.group.name}
                      </span>
                    )}
                  </label>
                );
              })}
            </fieldset>
          );
        })}
        {!shown.length &&
          (list.length ? (
            <EmptyState size="compact" icon="search" title="Eşleşen kaynak yok" />
          ) : (
            <EmptyState
              size="compact"
              icon="layers"
              title="Henüz kaynak yok"
              description="Önce bir proje, uygulama ya da servis oluştur."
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
      setErr((e2 as Error).message);
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-4 text-sm">
      <label className="block space-y-1.5">
        <span className="text-[13px] font-medium">Grup adı</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={40}
          placeholder="ör. Mağaza"
          autoFocus
        />
      </label>
      <div className="space-y-1.5">
        <div className="text-[13px] font-medium">Kaynaklar</div>
        {list ? (
          <ResourceChecklist list={list} selected={selected} onChange={setSelected} />
        ) : (
          <LoadGate error={loadErr} variant="rows" count={4} />
        )}
      </div>
      <ErrorBox error={err} />
      <div className="flex items-center justify-end gap-2">
        <span className="mr-auto text-xs text-muted">
          {selected.size ? `${selected.size} kaynak seçildi` : 'Kaynakları sonra da ekleyebilirsin.'}
        </span>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Vazgeç
        </Button>
        <Button type="submit" variant="primary" disabled={!name.trim()} loading={busy}>
          Grubu oluştur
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
  return (
    <Modal open={open} onClose={onClose} title="Yeni grup">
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
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} className={className} onClick={() => setOpen(true)}>
        + Yeni grup
      </Button>
      <NewGroupModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}

/** "Üye ekle" on a group's page: the same checklist, without the group's own members. */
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
  return (
    <Modal open={open} onClose={onClose} title={`${group.name} grubuna ekle`}>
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
      setErr((e2 as Error).message);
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
          Vazgeç
        </Button>
        <Button type="submit" variant="primary" disabled={!selected.size} loading={busy}>
          {selected.size ? `${selected.size} kaynak ekle` : 'Ekle'}
        </Button>
      </div>
    </form>
  );
}
