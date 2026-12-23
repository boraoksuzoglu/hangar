// Environment variables of an app, and those of a linked Supabase project.

import { agent } from '../lib/agent.ts';
import { audit, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { getProject, projectKeys, publicUrl } from '../supabase/projects.ts';
import { type App } from './app.ts';

// ---------------- env ----------------

export async function readEnv(a: App): Promise<Record<string, string>> {
  return (await agent<{ values: Record<string, string> }>('GET', `/apps/${a.slug}/env`)).values;
}

export async function writeEnv(user: User, a: App, values: unknown) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new HttpError(400, 'APP_ENV_INVALID');
  for (const [k, v] of Object.entries(values)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new HttpError(400, 'APP_ENV_NAME_INVALID', { name: k });
    if (typeof v !== 'string' || /[\r\n]/.test(v)) throw new HttpError(400, 'APP_ENV_VALUE_MULTILINE', { name: k });
  }
  await agent('PUT', `/apps/${a.slug}/env`, { values });
  audit(user.id, 'app.env', a.slug, Object.keys(values).join(','));
}

// Variables generated from the linked Supabase project.
export async function supabaseEnv(a: App): Promise<Record<string, string>> {
  if (!a.supabase_project) return {};
  const p = getProject(a.supabase_project);
  if (!p) return {};
  const k = await projectKeys(p, a.supabase_secret === 1);
  const url = publicUrl(p);
  const env: Record<string, string> = {
    SUPABASE_URL: url,
    SUPABASE_ANON_KEY: k.ANON_KEY,
    SUPABASE_PUBLISHABLE_KEY: k.SUPABASE_PUBLISHABLE_KEY,
    NEXT_PUBLIC_SUPABASE_URL: url,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: k.ANON_KEY,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: k.SUPABASE_PUBLISHABLE_KEY,
    VITE_SUPABASE_URL: url,
    VITE_SUPABASE_ANON_KEY: k.ANON_KEY,
    VITE_SUPABASE_PUBLISHABLE_KEY: k.SUPABASE_PUBLISHABLE_KEY,
  };
  if (a.supabase_secret === 1) {
    env.SUPABASE_SECRET_KEY = k.SUPABASE_SECRET_KEY;
    env.SUPABASE_SERVICE_ROLE_KEY = k.SERVICE_ROLE_KEY;
  }
  return env;
}

/** Names the linked Supabase project adds (no values). */
export const supabaseEnvNames = (secret: boolean) =>
  secret ? SUPABASE_ENV_NAMES.concat(['SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) : SUPABASE_ENV_NAMES;

export const SUPABASE_ENV_NAMES = [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'VITE_SUPABASE_URL',
  'VITE_SUPABASE_ANON_KEY',
  'VITE_SUPABASE_PUBLISHABLE_KEY',
];
