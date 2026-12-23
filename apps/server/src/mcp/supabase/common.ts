// Shared by the supabase_* tools: which project a call is about, and SQL on it.

import { agent } from '../../lib/agent.ts';
import { type Project } from '../../lib/db.ts';
import * as P from '../../supabase/projects.ts';
import { HttpError } from '../../lib/errors.ts';
import { type Ctx, str } from '../tool.ts';

// The project a call is about: the token's project if it reaches only one.
export function projectOf(args: Record<string, any>, ctx: Ctx): Project {
  const slug = str(args.project) || ctx.onlyProject || '';
  if (!slug) throw new HttpError(400, 'MCP_PROJECT_REQUIRED');
  return P.projectForUser(ctx.user, slug);
}

export function running(args: Record<string, any>, ctx: Ctx) {
  const p = projectOf(args, ctx);
  if (p.status !== 'running')
    throw new HttpError(409, 'MCP_PROJECT_NOT_RUNNING', { project: p.slug, status: p.status });
  return p;
}

export const sql = async <T = Record<string, unknown>>(
  slug: string,
  query: string,
  readOnly = false,
  parameters?: unknown[],
) => (await agent<{ rows: T[] }>('POST', `/projects/${slug}/sql`, { query, readOnly, parameters }, 180_000)).rows;
