// Groups: the resources that make up one product (e.g. "Shop" = a static
// website app + an API app serving /api on its domain + a Redis service).
// A group is only a label: it changes nothing about how its members run. It
// is not tied to a server; members can be on different servers. A resource
// is in at most one group (apps/services/projects.group_id, ON DELETE SET
// NULL: deleting a group keeps its members, deleting a resource leaves the
// group).
//
// Access: a group is visible to a user who can access at least one of its
// members, or who created it; only accessible members are listed. Renaming
// and deleting need every member to be accessible (admins: always).
//
// Suggestions: links between ungrouped resources (an app's services, its
// Supabase project, path routes on another app's domain, apps from the same
// repo with different root folders) form connected components; those with
// two or more members are offered as one-click groups. Never applied
// automatically; dismissed ones are remembered.

import { audit, db, kvGet, kvSet, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { mayAccess } from '../users/scope.ts';

export type GroupRow = {
  id: number;
  name: string;
  slug: string;
  created_by: number | null;
  created_at: string;
  layout: string;
};
export type MemberType = 'app' | 'service' | 'project';
export const MEMBER_TYPES: MemberType[] = ['app', 'service', 'project'];
const TABLE: Record<MemberType, string> = { app: 'apps', service: 'services', project: 'projects' };

type ResourceRow = {
  id: number;
  slug: string;
  name: string;
  status: string;
  owner_id: number | null;
  server_id: number | null;
  group_id: number | null;
};
export type Member = { type: MemberType; slug: string; name: string; status: string; server: number | null };

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const accessible = (user: User, type: MemberType, r: ResourceRow) => mayAccess(user, type, r);

export const NAME_MAX = 40;

export function checkName(raw: unknown): string {
  const name = str(raw).replace(/\s+/g, ' ');
  if (!name || name.length > NAME_MAX) throw new HttpError(400, 'GROUP_NAME_LENGTH', { max: NAME_MAX });
  return name;
}

export function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[ıİ]/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return base || 'group';
}

function freeSlug(name: string): string {
  const base = slugify(name);
  const taken = (s: string) => !!db.prepare('SELECT 1 FROM groups WHERE slug = ?').get(s);
  if (!taken(base)) return base;
  for (let i = 2; ; i++) {
    const s = `${base.slice(0, 36)}-${i}`;
    if (!taken(s)) return s;
  }
}

function rowsOf(type: MemberType, where = '', ...params: (string | number | null)[]): ResourceRow[] {
  return db
    .prepare(`SELECT id, slug, name, status, owner_id, server_id, group_id FROM ${TABLE[type]} ${where} ORDER BY slug`)
    .all(...params) as ResourceRow[];
}

function allMembers(groupId: number): (ResourceRow & { type: MemberType })[] {
  return MEMBER_TYPES.flatMap((type) => rowsOf(type, 'WHERE group_id = ?', groupId).map((r) => ({ ...r, type })));
}

const memberView = (r: ResourceRow & { type: MemberType }): Member => ({
  type: r.type,
  slug: r.slug,
  name: r.name,
  status: r.status,
  server: r.server_id ?? null,
});

function visible(user: User, g: GroupRow, members = allMembers(g.id)) {
  return user.role === 'admin' || g.created_by === user.id || members.some((m) => accessible(user, m.type, m));
}
function editable(user: User, g: GroupRow, members = allMembers(g.id)) {
  return user.role === 'admin' || (visible(user, g, members) && members.every((m) => accessible(user, m.type, m)));
}

export type GroupView = { slug: string; name: string; createdAt: string; canEdit: boolean; members: Member[] };

function view(user: User, g: GroupRow): GroupView {
  const members = allMembers(g.id);
  return {
    slug: g.slug,
    name: g.name,
    createdAt: g.created_at,
    canEdit: editable(user, g, members),
    members: members.filter((m) => accessible(user, m.type, m)).map(memberView),
  };
}

export function listGroups(user: User): GroupView[] {
  const groups = db.prepare('SELECT * FROM groups ORDER BY name COLLATE NOCASE, id').all() as GroupRow[];
  return groups.filter((g) => visible(user, g)).map((g) => view(user, g));
}

/** A group by slug (or exact name, for MCP), if the user may see it. */
export function groupForUser(user: User, ref: unknown): GroupRow {
  const s = str(ref);
  let g = s
    ? (db.prepare('SELECT * FROM groups WHERE slug = ?').get(s.toLowerCase()) as GroupRow | undefined)
    : undefined;
  if (!g && s) {
    const byName = (db.prepare('SELECT * FROM groups WHERE name = ? COLLATE NOCASE').all(s) as GroupRow[]).filter((x) =>
      visible(user, x),
    );
    if (byName.length > 1)
      throw new HttpError(400, 'GROUP_NAME_AMBIGUOUS', { slugs: byName.map((x) => x.slug).join(', ') });
    g = byName[0];
  }
  if (!g || !visible(user, g)) throw new HttpError(404, 'GROUP_NOT_FOUND');
  return g;
}

export function getGroupView(user: User, ref: unknown) {
  return view(user, groupForUser(user, ref));
}

/** The group shown next to a resource (any resource row with group_id). */
export function groupRef(row: object): { slug: string; name: string } | null {
  const id = (row as { group_id?: number | null }).group_id;
  if (!id) return null;
  return (
    (db.prepare('SELECT slug, name FROM groups WHERE id = ?').get(id) as { slug: string; name: string } | undefined) ??
    null
  );
}

function resourceForUser(user: User, type: unknown, slug: unknown): ResourceRow & { type: MemberType } {
  const t = str(type) as MemberType;
  if (!MEMBER_TYPES.includes(t)) throw new HttpError(400, 'GROUP_MEMBER_TYPE_INVALID');
  const r = rowsOf(t, 'WHERE slug = ?', str(slug))[0];
  if (!r || !accessible(user, t, r))
    throw new HttpError(
      404,
      t === 'app' ? 'APP_NOT_FOUND' : t === 'service' ? 'SERVICE_NOT_FOUND' : 'PROJECT_NOT_FOUND',
    );
  return { ...r, type: t };
}

function assign(r: { type: MemberType; id: number }, groupId: number | null) {
  db.prepare(`UPDATE ${TABLE[r.type]} SET group_id = ? WHERE id = ?`).run(groupId, r.id);
}

export function createGroup(user: User, input: { name?: unknown; members?: unknown }): GroupView {
  const name = checkName(input.name);
  // Members first (all or nothing): each must be accessible.
  const list = Array.isArray(input.members) ? input.members : [];
  if (list.length > 100) throw new HttpError(400, 'GROUP_MEMBERS_TOO_MANY', { max: 100 });
  const members = list.map((m) =>
    resourceForUser(user, (m as { type?: unknown })?.type, (m as { slug?: unknown })?.slug),
  );
  const slug = freeSlug(name);
  db.exec('BEGIN');
  try {
    const id = Number(
      db.prepare('INSERT INTO groups (name, slug, created_by) VALUES (?, ?, ?)').run(name, slug, user.id)
        .lastInsertRowid,
    );
    for (const m of members) assign(m, id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  audit(user.id, 'group.create', slug, members.map((m) => `${m.type}:${m.slug}`).join(', '));
  return getGroupView(user, slug);
}

export function renameGroup(user: User, ref: unknown, input: { name?: unknown }): GroupView {
  const g = groupForUser(user, ref);
  if (!editable(user, g)) throw new HttpError(403, 'GROUP_HAS_INACCESSIBLE_MEMBERS');
  const name = checkName(input.name);
  db.prepare('UPDATE groups SET name = ? WHERE id = ?').run(name, g.id);
  audit(user.id, 'group.rename', g.slug, `${g.name} -> ${name}`);
  return view(user, { ...g, name });
}

/** Deletes the group; its members stay, ungrouped. */
export function deleteGroup(user: User, ref: unknown) {
  const g = groupForUser(user, ref);
  if (!editable(user, g)) throw new HttpError(403, 'GROUP_HAS_INACCESSIBLE_MEMBERS');
  const members = allMembers(g.id);
  db.prepare('DELETE FROM groups WHERE id = ?').run(g.id); // group_id -> NULL (foreign key)
  audit(user.id, 'group.delete', g.slug, members.map((m) => `${m.type}:${m.slug}`).join(', '));
}

/**
 * Puts a resource in a group (by slug or name), in a new group (newGroup:
 * name) or in none (group: null / "").
 */
export function setResourceGroup(
  user: User,
  type: unknown,
  slug: unknown,
  input: { group?: unknown; newGroup?: unknown },
): { group: { slug: string; name: string } | null } {
  const r = resourceForUser(user, type, slug);
  let target: GroupRow | null = null;
  if (str(input.newGroup)) {
    const g = createGroup(user, { name: input.newGroup });
    target = db.prepare('SELECT * FROM groups WHERE slug = ?').get(g.slug) as GroupRow;
  } else if (str(input.group)) {
    target = groupForUser(user, input.group);
  }
  const before = r.group_id
    ? (db.prepare('SELECT slug FROM groups WHERE id = ?').get(r.group_id) as { slug: string } | undefined)?.slug
    : null;
  if ((target?.id ?? null) === (r.group_id ?? null))
    return { group: target ? { slug: target.slug, name: target.name } : null };
  assign(r, target?.id ?? null);
  audit(user.id, 'group.member', `${r.type}:${r.slug}`, `${before ?? '-'} -> ${target?.slug ?? '-'}`);
  return { group: target ? { slug: target.slug, name: target.name } : null };
}

/** Adds resources to a group; those in another group move (the panel's "Add members"). */
export function addMembers(user: User, ref: unknown, input: { members?: unknown }): GroupView {
  const g = groupForUser(user, ref);
  const list = Array.isArray(input.members) ? input.members : [];
  if (!list.length) throw new HttpError(400, 'GROUP_NOTHING_TO_ADD');
  if (list.length > 100) throw new HttpError(400, 'GROUP_MEMBERS_TOO_MANY', { max: 100 });
  const members = list
    .map((m) => resourceForUser(user, (m as { type?: unknown })?.type, (m as { slug?: unknown })?.slug))
    .filter((m) => m.group_id !== g.id);
  const slugOf = (id: number | null) =>
    (id ? (db.prepare('SELECT slug FROM groups WHERE id = ?').get(id) as { slug: string } | undefined)?.slug : null) ??
    '-';
  const moves = members.map((m) => ({ m, before: slugOf(m.group_id) }));
  db.exec('BEGIN');
  try {
    for (const { m } of moves) assign(m, g.id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  for (const { m, before } of moves) audit(user.id, 'group.member', `${m.type}:${m.slug}`, `${before} -> ${g.slug}`);
  return getGroupView(user, g.slug);
}

// ---------------- suggestions ----------------

type Link = { a: string; b: string; kind: 'service' | 'supabase' | 'route' | 'repo' };
export type Suggestion = {
  key: string;
  name: string;
  members: { type: MemberType; slug: string; name: string }[];
  links: Link[];
};

const DISMISSED = 'groups.dismissed';
const dismissed = (): string[] => {
  try {
    const v = JSON.parse(kvGet(DISMISSED) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** owner/repo of a Git URL (lowercase), or null for upload apps. */
export function repoKey(url: string, githubRepo: string | null): string | null {
  if (githubRepo) return githubRepo.toLowerCase();
  const u = url
    .trim()
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
  if (!u) return null;
  const m = /^(?:https?:\/\/|git@)?(?:www\.)?([^/:]+)[/:](.+)$/.exec(u);
  if (!m) return u;
  return m[1] === 'github.com' ? m[2] : `${m[1]}/${m[2]}`;
}

/**
 * A name for a set of resources: the common leading words of all their names
 * (or slugs), else of the apps' alone, else the repo name.
 */
export function guessName(members: { type?: MemberType; slug: string; name: string }[], repo: string | null): string {
  const common = (lists: string[][]) => {
    const out: string[] = [];
    for (let i = 0; lists.every((l) => i < l.length); i++) {
      const w = lists[0][i];
      if (!lists.every((l) => l[i].toLowerCase() === w.toLowerCase())) break;
      out.push(w);
    }
    return out;
  };
  const apps = members.filter((m) => m.type === 'app');
  for (const list of [members, apps.length > 1 ? apps : []]) {
    if (!list.length) continue;
    const byName = common(list.map((m) => m.name.split(/[\s_-]+/).filter(Boolean)));
    if (byName.length) return byName.join(' ').slice(0, NAME_MAX);
    const bySlug = common(list.map((m) => m.slug.split('-').filter(Boolean)));
    if (bySlug.length) return bySlug.join('-').slice(0, NAME_MAX);
  }
  if (repo) {
    const r = repo.split('/').pop()!;
    return (r.charAt(0).toUpperCase() + r.slice(1)).slice(0, NAME_MAX);
  }
  return members[0].name.slice(0, NAME_MAX);
}

export function suggestions(user: User): Suggestion[] {
  type AppRow = ResourceRow & {
    services: string;
    supabase_project: string | null;
    repo_url: string;
    github_repo: string | null;
    root_dir: string;
    domain: string | null;
  };
  const apps = (
    db
      .prepare(
        'SELECT id, slug, name, status, owner_id, server_id, group_id, services, supabase_project, repo_url, github_repo, root_dir, domain FROM apps ORDER BY slug',
      )
      .all() as AppRow[]
  ).filter((a) => accessible(user, 'app', a));
  const nodes = new Map<string, { type: MemberType; slug: string; name: string }>();
  const free = (type: MemberType, r: ResourceRow) =>
    !r.group_id && accessible(user, type, r) && nodes.set(`${type}:${r.slug}`, { type, slug: r.slug, name: r.name });
  for (const a of apps) free('app', a);
  for (const s of rowsOf('service')) free('service', s);
  for (const p of rowsOf('project')) free('project', p);

  const links: Link[] = [];
  const link = (a: string, b: string, kind: Link['kind']) =>
    a !== b && nodes.has(a) && nodes.has(b) && links.push({ a, b, kind });
  const appById = new Map(apps.map((a) => [a.id, a]));
  for (const a of apps) {
    let svcs: unknown = [];
    try {
      svcs = JSON.parse(a.services || '[]');
    } catch {}
    for (const s of Array.isArray(svcs) ? svcs : [])
      if (typeof s === 'string') link(`app:${a.slug}`, `service:${s}`, 'service');
    if (a.supabase_project) link(`app:${a.slug}`, `project:${a.supabase_project}`, 'supabase');
  }
  // Path routes: the app that serves a path and the app whose domain it is.
  const routes = db.prepare('SELECT app_id, owner_app_id, domain FROM app_routes').all() as {
    app_id: number;
    owner_app_id: number | null;
    domain: string;
  }[];
  const byDomain = new Map(apps.filter((a) => a.domain).map((a) => [a.domain!, a]));
  for (const r of routes) {
    const app = appById.get(r.app_id);
    const owner = byDomain.get(r.domain) ?? (r.owner_app_id ? appById.get(r.owner_app_id) : undefined);
    if (app && owner) link(`app:${app.slug}`, `app:${owner.slug}`, 'route');
  }
  // One repo, several apps in different folders (a monorepo).
  const byRepo = new Map<string, AppRow[]>();
  for (const a of apps) {
    const k = repoKey(a.repo_url, a.github_repo);
    if (k) byRepo.set(k, [...(byRepo.get(k) ?? []), a]);
  }
  for (const list of byRepo.values())
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++)
        if ((list[i].root_dir || '') !== (list[j].root_dir || ''))
          link(`app:${list[i].slug}`, `app:${list[j].slug}`, 'repo');

  // Connected components (union-find).
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    while (parent.has(x) && parent.get(x) !== x) x = parent.get(x)!;
    return x;
  };
  for (const k of nodes.keys()) parent.set(k, k);
  for (const l of links) parent.set(find(l.a), find(l.b));
  const comps = new Map<string, string[]>();
  for (const k of nodes.keys()) comps.set(find(k), [...(comps.get(find(k)) ?? []), k]);
  const skip = new Set(dismissed());
  const out: Suggestion[] = [];
  for (const keys of comps.values()) {
    if (keys.length < 2) continue;
    keys.sort();
    const key = keys.join(',');
    if (skip.has(key)) continue;
    const members = keys.map((k) => nodes.get(k)!);
    const compLinks = links.filter((l) => keys.includes(l.a));
    const repoApps = members.filter((m) => m.type === 'app').map((m) => apps.find((a) => a.slug === m.slug)!);
    const repos = [...new Set(repoApps.map((a) => repoKey(a.repo_url, a.github_repo)).filter(Boolean))];
    // Apps first (they name the product), then services and projects.
    const order = { app: 0, project: 1, service: 2 };
    const named = [...members].sort((x, y) => order[x.type] - order[y.type]);
    out.push({ key, name: guessName(named, repos.length === 1 ? repos[0] : null), members, links: compLinks });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function dismissSuggestion(user: User, key: unknown) {
  const k = str(key);
  if (!k || k.length > 4000) throw new HttpError(400, 'GROUP_SUGGESTION_INVALID');
  const list = dismissed().filter((x) => x !== k);
  list.push(k);
  kvSet(DISMISSED, JSON.stringify(list.slice(-500)));
  audit(user.id, 'group.suggestion.dismiss', k.slice(0, 200));
}
