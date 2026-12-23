// What an MCP token may reach when it is limited: chosen Supabase projects,
// apps and services, everything in a group, everything on a server. It lives
// on the user the token acts as (User.scope), so the checks every part of
// Hangar already makes before it shows or changes a resource (canAccess,
// canAccessApp, canAccessService and the lists) hold for the token too: an
// app cannot be linked to a project, or given a path on a site, outside it.
//
// A limited user never has the admin role: what depends on it is closed unless
// a place opens it on purpose. It never reaches more than the token's owner.

import { db, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';

export type ResourceKind = 'project' | 'app' | 'service';
export type ScopeKind = ResourceKind | 'group' | 'server';
/** By id, not by name: a new resource with a deleted one's name is another one. Server 0: the main one. */
export type ScopeItem = { kind: ScopeKind; id: number };
export type Scope = { admin: boolean; items: ScopeItem[]; only?: number };

type Row = { id: number; owner_id: number | null; server_id: number | null; group_id?: number | null };

const TABLE: Record<Exclude<ScopeKind, 'server'>, string> = {
  project: 'projects',
  app: 'apps',
  service: 'services',
  group: 'groups',
};
const MAX_ITEMS = 200;

const inScope = (s: Scope, kind: ResourceKind, r: Row) =>
  s.items.some((i) =>
    i.kind === 'group'
      ? r.group_id === i.id
      : i.kind === 'server'
        ? (r.server_id ?? 0) === i.id
        : i.kind === kind && i.id === r.id,
  ) &&
  // ?project= on the connection's address: only that one.
  (s.only === undefined || (kind === 'project' && r.id === s.only));

/** May this user see and change the resource? The one rule behind canAccess, canAccessApp and canAccessService. */
export function mayAccess(user: User, kind: ResourceKind, r: Row): boolean {
  const own = r.owner_id !== null && r.owner_id === user.id;
  if (!user.scope) return user.role === 'admin' || own;
  return (user.scope.admin || own) && inScope(user.scope, kind, r);
}

/** An admin, also one whose token is limited: only for settings of a resource the token reaches. */
export const isAdmin = (user: User) => user.role === 'admin' || user.scope?.admin === true;

/** The user a limited token acts as. */
export const limitedUser = (user: User, items: ScopeItem[], only?: number): User => ({
  ...user,
  role: 'member',
  scope: { admin: user.role === 'admin', items, ...(only === undefined ? {} : { only }) },
});

/** The resources a limited user reaches now (groups and servers as they are at this moment). */
export function reachable(user: User): { kind: ResourceKind; slug: string; id: number }[] {
  return (['project', 'app', 'service'] as const).flatMap((kind) =>
    (
      db.prepare(`SELECT id, slug, owner_id, server_id, group_id FROM ${TABLE[kind]} ORDER BY slug`).all() as (Row & {
        slug: string;
      })[]
    )
      .filter((r) => mayAccess(user, kind, r))
      .map((r) => ({ kind, slug: r.slug, id: r.id })),
  );
}

// ---- stored with the token ----

export function scopeOf(tokenId: number): ScopeItem[] {
  return db
    .prepare('SELECT kind, ref_id AS id FROM mcp_token_scopes WHERE token_id = ? ORDER BY kind, ref_id')
    .all(tokenId) as ScopeItem[];
}

export function saveScope(tokenId: number, items: ScopeItem[] | null) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM mcp_token_scopes WHERE token_id = ?').run(tokenId);
    for (const i of items ?? [])
      db.prepare('INSERT INTO mcp_token_scopes (token_id, kind, ref_id) VALUES (?, ?, ?)').run(tokenId, i.kind, i.id);
    db.prepare('UPDATE mcp_tokens SET limited = ?, project_slug = ? WHERE id = ?').run(
      items ? 1 : 0,
      items ? legacySlug(items) : null,
      tokenId,
    );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Hangar before 0.3 knows only project_slug (NULL: everything). After going
// back to it a limited token must not reach everything: one project stays that
// project, anything else names a project that cannot exist.
function legacySlug(items: ScopeItem[]): string {
  const p =
    items.length === 1 && items[0].kind === 'project'
      ? (db.prepare('SELECT slug FROM projects WHERE id = ?').get(items[0].id) as { slug: string } | undefined)
      : undefined;
  return p?.slug ?? '!limited';
}

/** "project:shop", "app:web", "service:redis", "group:shop", "server:<id>" (0: the main server); null: everything. */
export function parseScope(user: User, raw: unknown): ScopeItem[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || !raw.length) throw new HttpError(400, 'TOKEN_SCOPE_EMPTY');
  if (raw.length > MAX_ITEMS) throw new HttpError(400, 'TOKEN_SCOPE_TOO_LONG', { max: MAX_ITEMS });
  const out: ScopeItem[] = [];
  for (const x of raw) {
    const m = /^(project|app|service|group|server):([a-z0-9-]{1,64})$/.exec(typeof x === 'string' ? x : '');
    const missing = () => new HttpError(404, 'TOKEN_SCOPE_NOT_FOUND', { item: String(x).slice(0, 80) });
    if (!m) throw missing();
    const kind = m[1] as ScopeKind;
    let id: number;
    if (kind === 'server') {
      id = Number(m[2]);
      // Members do not pick servers: they only see their own things.
      if (user.role !== 'admin' || !Number.isInteger(id)) throw missing();
      if (id !== 0 && !db.prepare('SELECT 1 FROM servers WHERE id = ?').get(id)) throw missing();
    } else {
      const r = db.prepare(`SELECT * FROM ${TABLE[kind]} WHERE slug = ?`).get(m[2]) as
        (Row & { created_by?: number | null }) | undefined;
      if (!r) throw missing();
      const ok =
        kind === 'group'
          ? user.role === 'admin' ||
            r.created_by === user.id ||
            reachable(user).some((x2) => groupIdOf(x2.kind, x2.id) === r.id)
          : mayAccess(user, kind, r);
      if (!ok) throw missing();
      id = r.id;
    }
    if (!out.some((o) => o.kind === kind && o.id === id)) out.push({ kind, id });
  }
  return out;
}

const groupIdOf = (kind: ResourceKind, id: number) =>
  (db.prepare(`SELECT group_id FROM ${TABLE[kind]} WHERE id = ?`).get(id) as { group_id: number | null }).group_id;

/** For the panel: every item with its name ("ref" is what parseScope takes). */
export function scopeView(items: ScopeItem[], mainServer: string) {
  return items.flatMap(({ kind, id }): { kind: ScopeKind; ref: string; name: string }[] => {
    if (kind === 'server') {
      const s = id
        ? (db.prepare('SELECT name FROM servers WHERE id = ?').get(id) as { name: string } | undefined)
        : null;
      return s === undefined ? [] : [{ kind, ref: `server:${id}`, name: s ? s.name : mainServer }];
    }
    const r = db.prepare(`SELECT slug, name FROM ${TABLE[kind]} WHERE id = ?`).get(id) as
      { slug: string; name: string } | undefined;
    return r ? [{ kind, ref: `${kind}:${r.slug}`, name: r.name }] : [];
  });
}
