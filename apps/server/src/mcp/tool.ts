// Hangar MCP tools: the shared shape and helpers.
//
// Names are grouped by what they manage: supabase_* (Supabase projects),
// app_* (apps), service_* (one-click templates: services and ready-made web apps), hangar_* (Hangar itself).

import type { User } from '../db.ts';
import { HttpError } from '../errors.ts';

export type Ctx = {
  user: User;
  // Token limited to one Supabase project: only project tools, for that project.
  projectSlug: string | null;
  readOnly: boolean;
  // Token without the destructive tools (deleting projects, apps…).
  noDestructive?: boolean;
};

export type JsonSchema = { type: 'object'; properties: Record<string, unknown>; required?: string[] };

export type Tool = {
  name: string;
  title: string;
  description: string;
  input: JsonSchema;
  // read: changes nothing. destructive: deletes or replaces data.
  read?: boolean;
  // Also offered to read-only tokens, which it then only lets read (SQL as a
  // read-only role, "list"/"status" actions).
  readOnlyOk?: boolean;
  destructive?: boolean;
  admin?: boolean;
  // Usable by a token limited to one Supabase project.
  projectScoped?: boolean;
  // Talks to something outside this server (supabase.com, the docs).
  external?: boolean;
  run: (args: Record<string, any>, ctx: Ctx) => Promise<unknown>;
};

export const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export function need(args: Record<string, any>, key: string): string {
  const v = str(args[key]);
  if (!v) throw new HttpError(400, 'MCP_ARGUMENT_REQUIRED', { argument: key });
  return v;
}

export const projectArg = { type: 'string', description: 'Supabase project slug (from supabase_list_projects).' };
export const appArg = { type: 'string', description: 'App slug (from app_list).' };
export const serviceArg = { type: 'string', description: 'Service slug (from service_list).' };
export const confirmArg = (what: string) => ({
  type: 'string',
  description: `Type the ${what}'s slug again to confirm. Ask the user first; this cannot be undone.`,
});

// Wait up to `ms` for a condition (long operations return with a "next" hint).
export async function waitFor(check: () => boolean, ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return check();
}
