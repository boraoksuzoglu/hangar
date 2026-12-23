// Edge Functions for one project. The official edge-runtime container
// (compose profile "functions") serves /functions/v1/<name> from
// volumes/functions/<name>/ through Supabase's own main router; deploying is
// writing those files and restarting the runtime. Secrets are the
// container's environment (functions.env, 600), which the router passes to
// every function. JWT checks are per project (FUNCTIONS_VERIFY_JWT): the
// upstream router has one switch for all functions.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run, tail, withLock } from '../lib/exec.ts';
import { formatValue, parseEnv, patchEnv } from './project-env.ts';
import { composing } from '../failover/local.ts';
import { AgentError, projectDir } from './projects.ts';
import { agentConfig } from '../lib/config.ts';

export const FN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const RESERVED = new Set(['main', 'deno.json', 'deno.jsonc']);
const SECRET_RE = /^[A-Z_][A-Z0-9_]{0,99}$/;
const MAX_FILES = 200;
const MAX_BYTES = 10 * 1024 * 1024;

type Meta = {
  version: number;
  verify_jwt?: boolean;
  entrypoint: string;
  import_map_path?: string;
  created_at: number;
  updated_at: number;
};
export type FunctionInfo = Meta & { slug: string; files: number; bytes: number };

const fnRoot = (slug: string) => path.join(projectDir(slug), 'volumes/functions');
const TEMPLATES = agentConfig().templates;

// A project from before functions.env needs a newer compose layer. Any other
// keeps its own: only the functions container is started here, and a new layer
// on disk would hide that the other services still run without it.
async function refreshOverride(slug: string) {
  const layer = path.join(projectDir(slug), 'hangar.override.yml');
  if ((await fs.readFile(layer, 'utf8').catch(() => '')).includes('./functions.env')) return;
  await fs.copyFile(path.join(TEMPLATES, 'supabase/hangar.override.yml'), layer);
}

function checkName(name: string) {
  if (!FN_NAME_RE.test(name) || RESERVED.has(name) || name.startsWith('_'))
    throw new AgentError(400, `invalid function name: ${name}`);
}

function checkFile(name: string) {
  const n = name.replace(/^\.\//, '');
  if (
    !n ||
    n.length > 300 ||
    n.startsWith('/') ||
    n.split('/').some((p) => p === '..' || p === '' || p === '.hangar.json') ||
    /[\0\\]/.test(n)
  )
    throw new AgentError(400, `invalid file name: ${name}`);
  return n;
}

async function readEnv(slug: string) {
  return parseEnv(await fs.readFile(path.join(projectDir(slug), '.env'), 'utf8'));
}

async function patchProjectEnv(slug: string, values: Record<string, string>) {
  const file = path.join(projectDir(slug), '.env');
  const text = await fs.readFile(file, 'utf8');
  await fs.writeFile(`${file}.tmp`, patchEnv(text, values), { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
}

function compose(slug: string, args: string[], timeoutMs = 300_000) {
  return composing(slug, args, () => run('docker', ['compose', ...args], { cwd: projectDir(slug), timeoutMs }));
}
async function composeOk(slug: string, args: string[], timeoutMs = 300_000) {
  const r = await compose(slug, args, timeoutMs);
  if (r.code !== 0) throw new AgentError(500, `docker compose ${args[0]} failed: ${tail(r.stderr || r.stdout)}`);
}

const profiles = (env: Map<string, string>) =>
  (env.get('COMPOSE_PROFILES') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

async function readMeta(dir: string): Promise<Meta | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, '.hangar.json'), 'utf8')) as Meta;
  } catch {
    return null;
  }
}

async function walk(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.name === '.hangar.json') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p, base)));
    else if (e.isFile()) out.push(path.relative(base, p));
  }
  return out.sort();
}

// ---------------- read ----------------

export async function functionsStatus(slug: string) {
  const env = await readEnv(slug);
  const enabled = profiles(env).includes('functions');
  const ps = await compose(
    slug,
    ['--profile', 'functions', 'ps', '--all', '--format', '{{.State}}\t{{.Status}}', 'functions'],
    30_000,
  );
  const [state, status] = (ps.stdout.trim().split('\n')[0] ?? '').split('\t');
  const list: FunctionInfo[] = [];
  for (const e of await fs.readdir(fnRoot(slug), { withFileTypes: true }).catch(() => [])) {
    if (
      !e.isDirectory() ||
      RESERVED.has(e.name) ||
      e.name.startsWith('_') ||
      e.name.startsWith('.') ||
      !FN_NAME_RE.test(e.name)
    )
      continue;
    const dir = path.join(fnRoot(slug), e.name);
    const files = await walk(dir);
    let bytes = 0;
    for (const f of files) bytes += (await fs.stat(path.join(dir, f))).size;
    const st = await fs.stat(dir);
    const meta = (await readMeta(dir)) ?? {
      version: 1,
      entrypoint: 'index.ts',
      created_at: st.birthtimeMs || st.mtimeMs,
      updated_at: st.mtimeMs,
    };
    list.push({ ...meta, slug: e.name, files: files.length, bytes });
  }
  list.sort((a, b) => a.slug.localeCompare(b.slug));
  const secrets = [
    ...parseEnv(await fs.readFile(path.join(projectDir(slug), 'functions.env'), 'utf8').catch(() => '')).keys(),
  ].sort();
  return {
    enabled,
    runtime: { state: state || 'absent', status: status || '' },
    verifyJwt: env.get('FUNCTIONS_VERIFY_JWT') === 'true',
    functions: list,
    secrets,
  };
}

export async function getFunction(slug: string, name: string) {
  checkName(name);
  const dir = path.join(fnRoot(slug), name);
  if (!existsSync(dir)) throw new AgentError(404, `function ${name} not found`);
  const files = await walk(dir);
  const out: { name: string; content: string }[] = [];
  for (const f of files) {
    const buf = await fs.readFile(path.join(dir, f));
    out.push({ name: f, content: buf.includes(0) ? '' : buf.toString('utf8') });
  }
  const st = await fs.stat(dir);
  const meta = (await readMeta(dir)) ?? {
    version: 1,
    entrypoint: 'index.ts',
    created_at: st.mtimeMs,
    updated_at: st.mtimeMs,
  };
  return { ...meta, slug: name, files: out };
}

// ---------------- write ----------------

async function ensureRuntime(slug: string, firstVerifyJwt?: boolean) {
  await refreshOverride(slug);
  const env = await readEnv(slug);
  const p = profiles(env);
  if (!p.includes('functions')) {
    // First function of this project: turn the runtime on. JWT checks are
    // on unless the first deploy asks otherwise (as on supabase.com).
    await patchProjectEnv(slug, {
      COMPOSE_PROFILES: [...p, 'functions'].join(','),
      FUNCTIONS_VERIFY_JWT: firstVerifyJwt === false ? 'false' : 'true',
    });
    return 'started';
  }
  return 'running';
}

export type DeployInput = {
  files: { name: string; content: string }[];
  entrypoint?: string;
  importMapPath?: string;
  verifyJwt?: boolean;
};

// JSON with comments and trailing commas (deno.jsonc), strings left alone.
const jsonc = (text: string) =>
  JSON.parse(
    text
      .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ' '))
      .replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (m) => (m[0] === '"' ? m : '')),
  ) as Record<string, unknown>;

/**
 * The runtime reads only a deno.json at the top of the function's folder. One
 * beside a nested entry point (the Supabase CLI makes it, with a "_shared"
 * folder next to it) or an import_map.json would be ignored and the function
 * would not start: this is the same configuration for the top, its relative
 * paths rewritten. null: nothing to add.
 */
export function topConfig(files: { name: string; content: string }[], entry: string, importMapPath?: string) {
  const get = (n: string) => files.find((f) => f.name === path.posix.normalize(n));
  if (get('deno.json') || get('deno.jsonc')) return null;
  const near = ['deno.json', 'deno.jsonc', 'import_map.json'].map((n) => path.posix.join(path.posix.dirname(entry), n));
  const file = [importMapPath ?? '', ...near, 'import_map.json'].map((n) => n && get(n)).find(Boolean);
  if (!file) return null;
  const read = (f: { name: string; content: string }) => {
    try {
      return jsonc(f.content);
    } catch (e) {
      throw new AgentError(400, `${f.name} is not valid JSON: ${(e as Error).message}`);
    }
  };
  const config = read(file);
  // deno.json can name its import map as a file of its own.
  const other = typeof config.importMap === 'string' ? config.importMap : '';
  const mapFile = other ? get(path.posix.join(path.posix.dirname(file.name), other)) : undefined;
  const from = path.posix.dirname((mapFile ?? file).name);
  const map = mapFile ? read(mapFile) : config;
  const move = (v: unknown) => (typeof v === 'string' && /^\.\.?\//.test(v) ? `./${path.posix.join(from, v)}` : v);
  const moved = (o: unknown) =>
    Object.fromEntries(Object.entries((o ?? {}) as Record<string, unknown>).map(([k, v]) => [move(k), move(v)]));
  const { importMap: _i, workspace: _w, scopes: _s, ...rest } = config;
  return JSON.stringify(
    {
      ...rest,
      imports: moved(map.imports),
      ...(map.scopes
        ? {
            scopes: Object.fromEntries(
              Object.entries(map.scopes as Record<string, unknown>).map(([k, v]) => [move(k), moved(v)]),
            ),
          }
        : {}),
    },
    null,
    2,
  );
}

export async function deployFunction(slug: string, name: string, input: DeployInput) {
  checkName(name);
  if (!Array.isArray(input.files) || !input.files.length) throw new AgentError(400, 'files are required');
  if (input.files.length > MAX_FILES) throw new AgentError(400, `at most ${MAX_FILES} files`);
  let total = 0;
  const files = input.files.map((f) => {
    if (typeof f?.name !== 'string' || typeof f?.content !== 'string')
      throw new AgentError(400, 'each file needs a name and content');
    total += Buffer.byteLength(f.content);
    return { name: checkFile(f.name), content: f.content };
  });
  if (total > MAX_BYTES) throw new AgentError(400, 'the function is larger than 10 MB');
  const entry = checkFile(input.entrypoint || 'index.ts');
  if (!files.some((f) => f.name === entry)) throw new AgentError(400, `the entrypoint ${entry} is not among the files`);
  // The runtime starts index.ts; another entrypoint gets a one-line index.ts.
  if (entry !== 'index.ts' && !files.some((f) => f.name === 'index.ts'))
    files.push({ name: 'index.ts', content: `import '../${entry}';\n` });

  const config = topConfig(files, entry, input.importMapPath);
  if (config) files.push({ name: 'deno.json', content: config });

  const dir = projectDir(slug);
  return withLock(slug, async () => {
    const runtime = await ensureRuntime(slug, input.verifyJwt);
    const root = fnRoot(slug);
    const target = path.join(root, name);
    const work = path.join(dir, '.hangar', 'fn-work');
    await fs.mkdir(work, { recursive: true, mode: 0o700 });
    const tmp = path.join(work, `${name}-${Date.now()}`);
    const old = existsSync(target) ? await readMeta(target) : null;
    const now = Date.now();
    for (const f of files) {
      const p = path.join(tmp, f.name);
      await fs.mkdir(path.dirname(p), { recursive: true, mode: 0o755 });
      await fs.writeFile(p, f.content, { mode: 0o644 });
    }
    const meta: Meta = {
      version: (old?.version ?? 0) + 1,
      verify_jwt: input.verifyJwt,
      entrypoint: entry,
      ...(input.importMapPath ? { import_map_path: input.importMapPath } : {}),
      created_at: old?.created_at ?? now,
      updated_at: now,
    };
    await fs.writeFile(path.join(tmp, '.hangar.json'), JSON.stringify(meta, null, 2), { mode: 0o644 });
    await fs.chmod(tmp, 0o755);
    // Swap in place: the old version is gone only once the new one is there.
    const trash = path.join(work, `old-${name}-${now}`);
    if (existsSync(target)) await fs.rename(target, trash);
    await fs.mkdir(root, { recursive: true });
    await fs.rename(tmp, target);
    await fs.rm(trash, { recursive: true, force: true });
    await restartRuntime(slug, runtime === 'started');
    const env = await readEnv(slug);
    return { ...meta, slug: name, projectVerifyJwt: env.get('FUNCTIONS_VERIFY_JWT') === 'true' };
  });
}

// The runtime keeps compiled modules; a restart (a couple of seconds)
// makes new code take effect. Return only once it answers again, so the
// first call after a deploy does not hit a restarting container.
async function restartRuntime(slug: string, create: boolean) {
  if (create) await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '180', 'functions'], 600_000);
  else await composeOk(slug, ['restart', 'functions'], 180_000);
  await waitHealthy(slug);
}

async function waitHealthy(slug: string, timeoutMs = 90_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = await compose(slug, ['--profile', 'functions', 'ps', '--format', '{{.Health}}', 'functions'], 20_000);
    if (r.stdout.trim() === 'healthy') return;
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new AgentError(500, 'the edge runtime did not become healthy after the restart; see the logs');
}

export async function deleteFunction(slug: string, name: string) {
  checkName(name);
  const target = path.join(fnRoot(slug), name);
  if (!existsSync(target)) throw new AgentError(404, `function ${name} not found`);
  return withLock(slug, async () => {
    await fs.rm(target, { recursive: true, force: true });
    const st = await functionsStatus(slug);
    if (st.enabled && !st.functions.length) {
      // No functions left: turn the runtime off (it comes back with the next deploy).
      const env = await readEnv(slug);
      await patchProjectEnv(slug, {
        COMPOSE_PROFILES: profiles(env)
          .filter((p) => p !== 'functions')
          .join(','),
      });
      await compose(slug, ['--profile', 'functions', 'rm', '-sf', 'functions'], 120_000);
      return { deleted: name, runtime: 'stopped' };
    }
    if (st.enabled && st.runtime.state === 'running') await restartRuntime(slug, false);
    return { deleted: name };
  });
}

export async function setSecrets(slug: string, input: { set?: Record<string, unknown>; unset?: unknown[] }) {
  const set = input.set ?? {};
  const unset = Array.isArray(input.unset) ? input.unset : [];
  for (const [k, v] of Object.entries(set)) {
    if (!SECRET_RE.test(k) || k.startsWith('SUPABASE_'))
      throw new AgentError(400, `invalid secret name: ${k} (A-Z, 0-9, _; SUPABASE_ is reserved)`);
    if (typeof v !== 'string' || /[\r\n\0]/.test(v)) throw new AgentError(400, `${k}: value must be one line`);
    formatValue(v); // rejects values compose cannot read back
  }
  const file = path.join(projectDir(slug), 'functions.env');
  return withLock(slug, async () => {
    const cur = parseEnv(await fs.readFile(file, 'utf8').catch(() => ''));
    for (const k of unset) if (typeof k === 'string') cur.delete(k);
    for (const [k, v] of Object.entries(set)) cur.set(k, v as string);
    const text = [...cur.entries()].map(([k, v]) => `${k}=${formatValue(v)}`).join('\n');
    await fs.writeFile(`${file}.tmp`, text + (text ? '\n' : ''), { mode: 0o600 });
    await fs.rename(`${file}.tmp`, file);
    await refreshOverride(slug);
    const st = await functionsStatus(slug);
    // Recreate the container so it gets the new environment.
    if (st.enabled) {
      await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '180', 'functions'], 600_000);
      await waitHealthy(slug);
    }
    return { names: [...cur.keys()].sort() };
  });
}

export async function setVerifyJwt(slug: string, on: boolean) {
  return withLock(slug, async () => {
    await refreshOverride(slug);
    await patchProjectEnv(slug, { FUNCTIONS_VERIFY_JWT: on ? 'true' : 'false' });
    const env = await readEnv(slug);
    if (profiles(env).includes('functions')) {
      await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '180', 'functions'], 600_000);
      await waitHealthy(slug);
    }
    return { verifyJwt: on };
  });
}

export async function functionLogs(slug: string, lines: number) {
  const n = Math.min(Math.max(lines || 300, 1), 3000);
  const r = await compose(
    slug,
    [
      '--profile',
      'functions',
      'logs',
      '--no-color',
      '--timestamps',
      '--no-log-prefix',
      '--tail',
      String(n),
      'functions',
    ],
    30_000,
  );
  return { text: r.stdout + (r.code === 0 ? '' : r.stderr) };
}

// Secret values, for the core only (moving a project to supabase.com).
export async function secretValues(slug: string): Promise<Record<string, string>> {
  return Object.fromEntries(
    parseEnv(await fs.readFile(path.join(projectDir(slug), 'functions.env'), 'utf8').catch(() => '')),
  );
}
