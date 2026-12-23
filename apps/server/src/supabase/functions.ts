// Edge Functions: the core side (checks, audit, test calls). Files live in
// the project; the agent writes them and restarts the runtime.

import { agent } from '../lib/agent.ts';
import { audit, type Project, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { projectKeys, publicUrl } from './projects.ts';

export type FunctionInfo = {
  slug: string;
  version: number;
  verify_jwt?: boolean;
  entrypoint: string;
  import_map_path?: string;
  created_at: number;
  updated_at: number;
  files: number;
  bytes: number;
};
export type FunctionsStatus = {
  enabled: boolean;
  runtime: { state: string; status: string };
  verifyJwt: boolean;
  functions: FunctionInfo[];
  secrets: string[];
};
export type FunctionWithFiles = Omit<FunctionInfo, 'files' | 'bytes'> & { files: { name: string; content: string }[] };

const running = (p: Project) => {
  if (p.status !== 'running')
    throw new HttpError(409, p.status === 'stopped' ? 'PROJECT_STOPPED' : 'PROJECT_NOT_READY');
};

export async function functionsStatus(p: Project) {
  const st = await agent<FunctionsStatus>('GET', `/projects/${p.slug}/functions`);
  return { ...st, baseUrl: `${publicUrl(p)}/functions/v1` };
}

export function getFunction(p: Project, name: string) {
  return agent<FunctionWithFiles>('GET', `/projects/${p.slug}/functions/${encodeURIComponent(name)}`);
}

export async function deployFunction(
  user: User,
  p: Project,
  name: string,
  input: { files?: unknown; entrypoint?: unknown; importMapPath?: unknown; verifyJwt?: unknown },
  via: 'panel' | 'mcp' = 'panel',
) {
  running(p);
  if (!Array.isArray(input.files)) throw new HttpError(400, 'FUNCTION_FILES_REQUIRED');
  const r = await agent<FunctionInfo & { projectVerifyJwt: boolean }>(
    'PUT',
    `/projects/${p.slug}/functions/${encodeURIComponent(name)}`,
    {
      files: input.files,
      entrypoint: typeof input.entrypoint === 'string' ? input.entrypoint : undefined,
      importMapPath: typeof input.importMapPath === 'string' ? input.importMapPath : undefined,
      verifyJwt: typeof input.verifyJwt === 'boolean' ? input.verifyJwt : undefined,
    },
    10 * 60_000,
  );
  audit(user.id, via === 'mcp' ? 'mcp.functions.deploy' : 'functions.deploy', p.slug, `${name} v${r.version}`);
  return r;
}

export async function deleteFunction(user: User, p: Project, name: string) {
  running(p);
  const r = await agent('DELETE', `/projects/${p.slug}/functions/${encodeURIComponent(name)}`, undefined, 5 * 60_000);
  audit(user.id, 'functions.delete', p.slug, name);
  return r;
}

export async function setSecrets(user: User, p: Project, input: { set?: unknown; unset?: unknown }) {
  const set = input.set && typeof input.set === 'object' && !Array.isArray(input.set) ? input.set : {};
  const unset = Array.isArray(input.unset) ? input.unset : [];
  const r = await agent<{ names: string[] }>(
    'PUT',
    `/projects/${p.slug}/functions-secrets`,
    { set, unset },
    5 * 60_000,
  );
  audit(user.id, 'functions.secrets', p.slug, [...Object.keys(set), ...unset.map((k) => `-${String(k)}`)].join(','));
  return r;
}

export async function setVerifyJwt(user: User, p: Project, on: boolean) {
  const r = await agent('PUT', `/projects/${p.slug}/functions-verify-jwt`, { verifyJwt: on }, 5 * 60_000);
  audit(user.id, 'functions.settings', p.slug, `verify_jwt=${on}`);
  return r;
}

export function functionLogs(p: Project, lines: number) {
  return agent<{ text: string }>(
    'GET',
    `/projects/${p.slug}/functions-logs?lines=${Math.min(Math.max(lines || 300, 1), 3000)}`,
  );
}

// A test call through the project's gateway, with the anon key (like a
// browser would make it).
export async function invokeFunction(p: Project, name: string, input: { method?: unknown; body?: unknown }) {
  running(p);
  const method =
    typeof input.method === 'string' && ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(input.method)
      ? input.method
      : 'POST';
  const keys = await projectKeys(p, false);
  const started = Date.now();
  const headers = {
    apikey: keys.ANON_KEY,
    authorization: `Bearer ${keys.ANON_KEY}`,
    'content-type': 'application/json',
  };
  const body =
    method === 'GET' ? undefined : typeof input.body === 'string' ? input.body : JSON.stringify(input.body ?? {});
  const path = `/functions/v1/${encodeURIComponent(name)}`;
  let status: number, text: string, contentType: string | null;
  if (p.server_id) {
    // On a joined server: that server's agent makes the call on its localhost.
    const r = await agent<{ status: number; headers: Record<string, string>; body: string }>(
      'POST',
      `/projects/${p.slug}/gateway`,
      { port: p.gw_port, method, path, headers, body },
      70_000,
    );
    status = r.status;
    text = Buffer.from(r.body, 'base64').toString('utf8');
    contentType = r.headers['content-type'] ?? null;
  } else {
    const res = await fetch(`http://127.0.0.1:${p.gw_port}${path}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(60_000),
    }).catch((e) => {
      throw new HttpError(502, 'FUNCTION_UNREACHABLE', { detail: (e as Error).message });
    });
    status = res.status;
    text = await res.text();
    contentType = res.headers.get('content-type');
  }
  return {
    status,
    ms: Date.now() - started,
    contentType,
    body: text.length > 64_000 ? `${text.slice(0, 64_000)}\n…(kesildi)` : text,
  };
}
