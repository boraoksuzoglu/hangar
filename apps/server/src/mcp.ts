// Hangar's MCP server: one endpoint for everything on the Hangar servers
// (the main one and any joined ones).
//   supabase_*  Supabase projects (database, Auth, Edge Functions, Storage,
//               addresses, backups, versions; moving to/from supabase.com)
//   app_*       apps (websites and servers), deployments, env, jobs
//   service_*   one-click templates: services (Postgres, Redis, MongoDB…) and ready-made web apps (Umami, Plausible, Uptime Kuma)
//   hangar_*    Hangar itself: overview (servers), groups, addresses, DNS check, URL check, uptime, notification channels, restore drill
// Tokens belong to a panel user and can be limited to one Supabase project
// (then only project tools, for that project) and/or read-only.

import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { coerceArgs } from './mcp-args.ts';
import { audit, db, type User } from './db.ts';
import { newToken, sha256 } from './auth.ts';
import { canAccess, getProject } from './projects.ts';
import { HttpError, errorBody, toErrorResponse, type ErrorCode } from './errors.ts';
import type { Ctx, Tool } from './mcp/tool.ts';
import { supabaseTools } from './mcp/supabase.ts';
import { appTools } from './mcp/apps.ts';
import { appExtraTools } from './mcp/app-extras.ts';
import { hangarTools, serviceTools } from './mcp/services.ts';
import { groupTools } from './mcp/groups.ts';
import { domainTools } from './mcp/domains.ts';
import { PROMPTS } from './mcp/prompts.ts';
import { attachSkills, skillsReady } from './mcp/skills.ts';
import { log } from '../../agent/src/log.ts';

export type McpToken = {
  id: number;
  user_id: number;
  name: string;
  project_slug: string | null;
  read_only: number;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  no_destructive: number;
};

// Default: no end date and every tool. Optional: an end date (days) and
// no destructive tools (deleting projects, apps, services, functions…).
export function createToken(
  user: User,
  input: { name?: unknown; projectSlug?: unknown; readOnly?: unknown; expiresDays?: unknown; noDestructive?: unknown },
) {
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 60) : 'MCP';
  const slug = typeof input.projectSlug === 'string' && input.projectSlug ? input.projectSlug : null;
  if (slug) {
    const p = getProject(slug);
    if (!p || !canAccess(user, p)) throw new HttpError(404, 'PROJECT_NOT_FOUND');
  }
  const token = `hgr_${newToken(32)}`;
  const days = Number(input.expiresDays ?? 0);
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new HttpError(400, 'TOKEN_EXPIRY_INVALID');
  const expires = days ? new Date(Date.now() + days * 86400_000).toISOString().replace('T', ' ').slice(0, 19) : null;
  db.prepare(
    'INSERT INTO mcp_tokens (user_id, name, token_hash, project_slug, read_only, expires_at, no_destructive) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    user.id,
    name,
    sha256(token),
    slug,
    input.readOnly === true ? 1 : 0,
    expires,
    input.noDestructive === true ? 1 : 0,
  );
  audit(
    user.id,
    'mcp.token.create',
    name,
    `${slug ?? '*'}${expires ? ` until ${expires}` : ''}${input.noDestructive === true ? ' no-destructive' : ''}`,
  );
  return token;
}

export function listTokens(user: User): McpToken[] {
  return db
    .prepare(
      'SELECT id, user_id, name, project_slug, read_only, created_at, last_used_at, expires_at, no_destructive FROM mcp_tokens WHERE user_id = ? ORDER BY id',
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
      `SELECT t.id, t.user_id, t.name, t.project_slug, t.read_only, t.created_at, t.last_used_at, t.expires_at, t.no_destructive, u.email, u.role
       FROM mcp_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND (t.expires_at IS NULL OR t.expires_at > datetime('now'))`,
    )
    .get(sha256(token)) as (McpToken & { email: string; role: 'admin' | 'member' }) | undefined;
  if (!row) return null;
  // At most one write per minute per token.
  if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at + 'Z') > 60_000)
    db.prepare(`UPDATE mcp_tokens SET last_used_at = datetime('now') WHERE id = ?`).run(row.id);
  return { user: { id: row.user_id, email: row.email, role: row.role }, t: row };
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
function toolsFor(ctx: Ctx) {
  return ALL.filter(
    (t) =>
      (!ctx.readOnly || t.read || t.readOnlyOk) &&
      (!ctx.noDestructive || !t.destructive) &&
      (!t.admin || ctx.user.role === 'admin') &&
      (!ctx.projectSlug || t.projectScoped),
  );
}

type Handler = (request: { params?: any }, ctx: unknown) => Promise<any>;

function buildServer(ctx: Ctx) {
  const mcp = new McpServer(
    { name: 'hangar', version: '1.0.0', title: 'Hangar' },
    {
      capabilities: { tools: {}, ...(ctx.readOnly ? {} : { prompts: {} }) },
      instructions: `Hangar runs Supabase projects, apps (websites and servers: Next.js, Node, static, Dockerfile) and one-click templates on the user's own server(s): services the apps use (Postgres, Redis, MongoDB) and ready-made web apps (Umami, Plausible, Uptime Kuma; the panel lists these under Apps, but they are created and managed with the service_* tools, type = template id). Start with hangar_status (it lists the servers; create tools take an optional server). Supabase tools take a project slug; app tools an app slug. To build and ship an app with a Supabase backend: supabase_create_project, supabase_apply_migration (RLS on every table), app_create linked to the project (supabase_project), send the source with app_write_files, follow app_get_deployment, then check it with hangar_check_url. Ask the user before anything destructive (tools that need "confirm").`,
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
      if (r.internal) log.error('mcp', `mcp ${t.name}:`, e);
      return { content: [{ type: 'text', text: `Error [${r.body.code}]: ${r.body.message}` }], isError: true };
    }
  });
  if (!ctx.readOnly) {
    const prompts = PROMPTS.filter((p) => (!p.admin || ctx.user.role === 'admin') && !ctx.projectSlug);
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
  attachSkills(mcp, ctx);
  return mcp;
}

export async function handleMcp(request: Request): Promise<Response> {
  await skillsReady();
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
  if (found.t.project_slug && requested && requested !== found.t.project_slug) return json(403, 'TOKEN_OTHER_PROJECT');
  const projectSlug = found.t.project_slug ?? requested ?? null;
  if (projectSlug) {
    const p = getProject(projectSlug);
    if (!p || !canAccess(found.user, p)) return json(404, 'PROJECT_NOT_FOUND');
  }
  const ctx: Ctx = {
    user: found.user,
    projectSlug,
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
