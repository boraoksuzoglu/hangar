// Hangar's MCP server: one endpoint for everything on the Hangar servers
// (the main one and any joined ones).
//   supabase_*  Supabase projects (database, Auth, Edge Functions, Storage,
//               addresses, backups, versions; moving to/from supabase.com)
//   app_*       apps (websites and servers), deployments, env, jobs
//   service_*   one-click templates: services (Postgres, Redis, MongoDB…) and ready-made web apps (Umami, Plausible, Uptime Kuma)
//   hangar_*    Hangar itself: overview (servers), groups, addresses, DNS check, URL check, uptime, notification channels, restore drill
// Tokens belong to a panel user and can be limited to chosen projects, apps,
// services, groups and servers (scope.ts; then only tools that work inside
// those) and/or read-only.

import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { coerceArgs } from './args.ts';
import { audit, db, type User } from '../lib/db.ts';
import { newToken, sha256 } from '../users/auth.ts';
import { canAccess, getProject } from '../supabase/projects.ts';
import { limitedUser, parseScope, reachable, saveScope, scopeOf } from '../users/scope.ts';
import { HttpError, errorBody, toErrorResponse, type ErrorCode } from '../lib/errors.ts';
import type { Ctx, Tool } from './tool.ts';
import { supabaseTools } from './supabase.ts';
import { appTools } from './apps.ts';
import { appExtraTools } from './app-extras.ts';
import { hangarTools, serviceTools } from './services.ts';
import { groupTools } from './groups.ts';
import { domainTools } from './domains.ts';
import { PROMPTS } from './prompts.ts';
import { log } from '../../../agent/src/lib/log.ts';

export type McpToken = {
  id: number;
  user_id: number;
  name: string;
  limited: number;
  read_only: number;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  no_destructive: number;
};

// Default: no end date, everything the user reaches and every tool. Optional:
// an end date (days), a scope (parseScope; projectSlug is the older way to
// name one project) and no destructive tools (deleting projects, apps,
// services, functions…).
export function createToken(
  user: User,
  input: {
    name?: unknown;
    scope?: unknown;
    projectSlug?: unknown;
    readOnly?: unknown;
    expiresDays?: unknown;
    noDestructive?: unknown;
  },
) {
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 60) : 'MCP';
  const one = typeof input.projectSlug === 'string' && input.projectSlug ? input.projectSlug : null;
  if (one) {
    const p = getProject(one);
    if (!p || !canAccess(user, p)) throw new HttpError(404, 'PROJECT_NOT_FOUND');
  }
  const scope = parseScope(user, input.scope ?? (one ? [`project:${one}`] : null));
  const token = `hgr_${newToken(32)}`;
  const days = Number(input.expiresDays ?? 0);
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new HttpError(400, 'TOKEN_EXPIRY_INVALID');
  const expires = days ? new Date(Date.now() + days * 86400_000).toISOString().replace('T', ' ').slice(0, 19) : null;
  // Limited from the first moment: the row never exists as one that reaches everything.
  const id = Number(
    db
      .prepare(
        `INSERT INTO mcp_tokens (user_id, name, token_hash, project_slug, limited, read_only, expires_at, no_destructive)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        user.id,
        name,
        sha256(token),
        scope ? '!limited' : null,
        scope ? 1 : 0,
        input.readOnly === true ? 1 : 0,
        expires,
        input.noDestructive === true ? 1 : 0,
      ).lastInsertRowid,
  );
  if (scope) saveScope(id, scope);
  audit(
    user.id,
    'mcp.token.create',
    name,
    `${scopeText(input.scope, one)}${expires ? ` until ${expires}` : ''}${input.noDestructive === true ? ' no-destructive' : ''}`,
  );
  return token;
}

const scopeText = (scope: unknown, one: string | null = null) =>
  (Array.isArray(scope) ? scope.join(' ') : one ? `project:${one}` : '*').slice(0, 300);

/** Changes what a token reaches; the token itself stays. null: everything again. */
export function setTokenScope(user: User, id: number, scope: unknown) {
  const t = db.prepare('SELECT id, name FROM mcp_tokens WHERE id = ? AND user_id = ?').get(id, user.id) as
    { id: number; name: string } | undefined;
  if (!t) throw new HttpError(404, 'TOKEN_NOT_FOUND');
  if (scope === undefined) throw new HttpError(400, 'NOTHING_TO_CHANGE');
  saveScope(t.id, parseScope(user, scope));
  audit(user.id, 'mcp.token.scope', t.name, scopeText(scope));
}

export function listTokens(user: User): McpToken[] {
  return db
    .prepare(
      'SELECT id, user_id, name, limited, read_only, created_at, last_used_at, expires_at, no_destructive FROM mcp_tokens WHERE user_id = ? ORDER BY id',
    )
    .all(user.id) as McpToken[];
}

export function revokeToken(user: User, id: number) {
  db.prepare('DELETE FROM mcp_tokens WHERE id = ? AND user_id = ?').run(id, user.id);
  audit(user.id, 'mcp.token.revoke', String(id));
}

export function tokenUser(token: string): { user: User; t: McpToken } | null {
  const row = db
    .prepare(
      `SELECT t.id, t.user_id, t.name, t.limited, t.read_only, t.created_at, t.last_used_at, t.expires_at, t.no_destructive, u.email, u.role
       FROM mcp_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND (t.expires_at IS NULL OR t.expires_at > datetime('now'))`,
    )
    .get(sha256(token)) as (McpToken & { email: string; role: 'admin' | 'member' }) | undefined;
  if (!row) return null;
  // At most one write per minute per token.
  if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at + 'Z') > 60_000)
    db.prepare(`UPDATE mcp_tokens SET last_used_at = datetime('now') WHERE id = ?`).run(row.id);
  // Limited here, where a token becomes a user: no caller can forget it.
  const user: User = { id: row.user_id, email: row.email, role: row.role };
  return { user: row.limited === 1 ? limitedUser(user, scopeOf(row.id)) : user, t: row };
}

const ALL: Tool[] = [
  ...hangarTools(),
  ...groupTools(),
  ...domainTools(),
  ...supabaseTools(),
  ...appTools(),
  ...appExtraTools(),
  ...serviceTools(),
];

// The tools this token may see.
export function toolsFor(ctx: Ctx) {
  const kinds = ctx.user.scope ? new Set(reachable(ctx.user).map((x) => x.kind)) : null;
  return ALL.filter(
    (t) =>
      (!ctx.readOnly || t.read || t.readOnlyOk) &&
      (!ctx.noDestructive || !t.destructive) &&
      (!t.admin || ctx.user.role === 'admin') &&
      (!kinds || (!!t.limited && (t.limited === 'any' || kinds.has(t.limited)))),
  );
}

// Said first to a limited token: which things it has.
function limitedText(ctx: Ctx) {
  if (!ctx.user.scope) return '';
  const all = reachable(ctx.user);
  const list = all
    .slice(0, 50)
    .map((x) => `${x.kind} ${x.slug}`)
    .join(', ');
  return `This token is limited to: ${list}${all.length > 50 ? ' and more (hangar_status)' : ''}. It cannot see anything else, nor create, delete, copy or move projects, apps and services. `;
}

type Handler = (request: { params?: any }, ctx: unknown) => Promise<any>;

function buildServer(ctx: Ctx) {
  const mcp = new McpServer(
    { name: 'hangar', version: '1.0.0', title: 'Hangar' },
    {
      capabilities: { tools: {}, ...(ctx.readOnly ? {} : { prompts: {} }) },
      instructions: `${limitedText(ctx)}Hangar runs Supabase projects, apps (websites and servers: Next.js, Node, static, Dockerfile) and one-click templates on the user's own server(s): services the apps use (Postgres, Redis, MongoDB) and ready-made web apps (Umami, Plausible, Uptime Kuma; the panel lists these under Apps, but they are created and managed with the service_* tools, type = template id). Start with hangar_status (it lists the servers; create tools take an optional server). Supabase tools take a project slug; app tools an app slug. To build and ship an app with a Supabase backend: supabase_create_project, supabase_apply_migration (RLS on every table), app_create linked to the project (supabase_project), send the source with app_write_files, follow app_get_deployment, then check it with hangar_check_url. Ask the user before anything destructive (tools that need "confirm").`,
    },
  );
  const tools = toolsFor(ctx);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const handlers = (mcp.server as unknown as { _requestHandlers: Map<string, Handler> })._requestHandlers;
  handlers.set('tools/list', async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.input,
      annotations: {
        title: t.title,
        readOnlyHint: !!t.read,
        destructiveHint: !!t.destructive,
        idempotentHint: !!t.read,
        openWorldHint: !!t.external,
      },
    })),
  }));
  handlers.set('tools/call', async (request) => {
    const t = byName.get(request.params?.name);
    if (!t) return { content: [{ type: 'text', text: `Unknown tool: ${request.params?.name}` }], isError: true };
    try {
      const out = await t.run(coerceArgs(t.input, request.params?.arguments ?? {}), ctx);
      return {
        content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out ?? { ok: true }, null, 2) }],
      };
    } catch (e) {
      // Same contract as the REST API: a stable code and an English message;
      // anything unexpected is logged and answered as INTERNAL_ERROR.
      const r = toErrorResponse(e);
      // Outside the token's scope and not there at all look the same.
      if (ctx.user.scope && /^(PROJECT|APP|SERVICE)_NOT_FOUND$/.test(r.body.code))
        r.body.message += ' (or this token may not use it; hangar_status lists what it may)';
      if (r.internal) log.error('mcp', `mcp ${t.name}:`, e);
      return { content: [{ type: 'text', text: `Error [${r.body.code}]: ${r.body.message}` }], isError: true };
    }
  });
  if (!ctx.readOnly) {
    const prompts = PROMPTS.filter((p) => (!p.admin || ctx.user.role === 'admin') && !ctx.user.scope);
    handlers.set('prompts/list', async () => ({
      prompts: prompts.map((p) => ({
        name: p.name,
        title: p.title,
        description: p.description,
        arguments: p.arguments,
      })),
    }));
    handlers.set('prompts/get', async (request) => {
      const p = prompts.find((x) => x.name === request.params?.name);
      if (!p) throw new Error(`Unknown prompt: ${request.params?.name}`);
      return {
        description: p.description,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: p.text((request.params?.arguments ?? {}) as Record<string, string>) },
          },
        ],
      };
    });
  }
  return mcp;
}

export async function handleMcp(request: Request): Promise<Response> {
  const auth = request.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  const found = m ? tokenUser(m[1]) : null;
  const json = (status: number, code: ErrorCode) =>
    new Response(JSON.stringify(errorBody(code)), {
      status,
      headers: {
        'content-type': 'application/json',
        ...(status === 401 ? { 'www-authenticate': 'Bearer realm="hangar"' } : {}),
      },
    });
  if (!found) return json(401, 'TOKEN_INVALID');
  const url = new URL(request.url);
  const requested = url.searchParams.get('project_ref') ?? url.searchParams.get('project');
  let user = found.user;
  // ?project= narrows the token further, for this connection.
  if (requested) {
    const p = getProject(requested);
    if (!p || !canAccess(user, p))
      return user.scope ? json(403, 'TOKEN_OTHER_PROJECT') : json(404, 'PROJECT_NOT_FOUND');
    user = user.scope
      ? { ...user, scope: { ...user.scope, only: p.id } }
      : limitedUser(user, [{ kind: 'project', id: p.id }]);
  }
  // Everything the token was made for is gone.
  if (user.scope && !reachable(user).length) return json(403, 'TOKEN_SCOPE_GONE');
  const projects = user.scope ? reachable(user).filter((x) => x.kind === 'project') : [];
  const ctx: Ctx = {
    user,
    onlyProject: projects.length === 1 ? projects[0].slug : null,
    readOnly: found.t.read_only === 1 || url.searchParams.get('read_only') === 'true',
    noDestructive: found.t.no_destructive === 1,
  };
  // Both the 2025 protocol (stateless) and 2026-07-28.
  const handler = createMcpHandler(() => buildServer(ctx), {
    legacy: 'stateless',
    onerror: (e) => log.error('mcp', `${e.message}`),
  });
  try {
    return await handler.fetch(request);
  } finally {
    handler.close().catch(() => {});
  }
}
