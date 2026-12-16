// Hangar MCP tools: the shared shape and helpers.
//
// Names are grouped by what they manage: supabase_* (Supabase projects),
// app_* (apps), service_* (one-click templates: services and ready-made web apps), hangar_* (Hangar itself).

import type { User } from '../db.ts';
import { HttpError } from '../errors.ts';
import type { ResourceKind } from '../scope.ts';

export type Ctx = {
  // A limited token's user carries its scope (scope.ts): what it may reach.
  user: User;
  // The project meant when a call names none: the only one a limited token reaches.
  onlyProject: string | null;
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
  // Offered to a limited token too, when it reaches something of this kind
  // ("any": always). Only tools that work inside what exists and take every
  // resource they touch through the access checks: not creating, deleting,
  // copying or moving one, nor anything about Hangar as a whole.
  limited?: ResourceKind | 'any';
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
