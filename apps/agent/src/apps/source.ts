// Upload apps: the app's source lives on the server, one copy, like web
// hosting. It arrives as files (MCP) or as one archive (tar.gz / zip, from a
// laptop or the panel); a deploy builds whatever is there now.
//
// Never stored: dependency and build folders (node_modules, .next…), .git,
// .env files (the app's env is set in Hangar), and anything the project's
// .gitignore or .hangarignore excludes. Same rules for every way in.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import ignore from 'ignore';
import { run, tail, withLock } from '../lib/exec.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { fetchFromPanel } from '../servers/node.ts';
import { appDir } from './apps.ts';

export const sourceDir = (slug: string) => path.join(appDir(slug), 'source');

const ALWAYS = [
  'node_modules/',
  '.git/',
  '.next/',
  '.nuxt/',
  '.output/',
  '.svelte-kit/',
  '.turbo/',
  '.vercel/',
  '.netlify/',
  '.parcel-cache/',
  '.cache/',
  '.vite/',
  '.expo/',
  'coverage/',
  '.pnpm-store/',
  '.yarn/cache/',
  '__pycache__/',
  '.venv/',
  'venv/',
  '.DS_Store',
  'Thumbs.db',
  '*.log',
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
];
const MAX_FILE = 20 * 1024 * 1024;
const MAX_TOTAL = 150 * 1024 * 1024;
const MAX_FILES = 20_000;

function cleanPath(raw: unknown): string {
  const p =
    typeof raw === 'string'
      ? raw
          .replace(/\\/g, '/')
          .replace(/^\.\/+/, '')
          .replace(/\/+/g, '/')
      : '';
  if (
    !p ||
    p.length > 400 ||
    p.startsWith('/') ||
    p.endsWith('/') ||
    p.split('/').some((s) => s === '..' || s === '.' || s === '') ||
    /[\0\r\n]/.test(p)
  )
    throw new AgentError(400, `invalid path: ${String(raw).slice(0, 100)}`);
  return p;
}

// The project's own ignore files (root .gitignore and .hangarignore) on top
// of the fixed list.
async function rules(root: string, incoming: Map<string, Buffer> = new Map()) {
  const ig = ignore().add(ALWAYS);
  for (const f of ['.gitignore', '.hangarignore']) {
    const text = incoming.get(f)?.toString('utf8') ?? (await fs.readFile(path.join(root, f), 'utf8').catch(() => ''));
    if (text) ig.add(text);
  }
  return ig;
}

async function walk(root: string, rel = ''): Promise<{ path: string; size: number }[]> {
  const out: { path: string; size: number }[] = [];
  for (const e of await fs.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [])) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walk(root, p)));
    else if (e.isFile()) out.push({ path: p, size: (await fs.stat(path.join(root, p))).size });
  }
  return out;
}

export async function listSource(slug: string, prefix = '') {
  const root = sourceDir(slug);
  const files = (await walk(root))
    .filter((f) => !prefix || f.path.startsWith(prefix))
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    count: files.length,
    bytes: files.reduce((a, f) => a + f.size, 0),
    hash: files.length ? await sourceHash(slug) : null,
  };
}

const isText = (b: Buffer) => !b.includes(0) && Buffer.from(b.toString('utf8'), 'utf8').equals(b);

export async function readSource(slug: string, paths: unknown) {
  if (!Array.isArray(paths) || !paths.length) throw new AgentError(400, 'paths required');
  const root = sourceDir(slug);
  let total = 0;
  const files: { path: string; content?: string; encoding?: 'utf8' | 'base64'; error?: string }[] = [];
  for (const raw of paths.slice(0, 200)) {
    const p = cleanPath(raw);
    const buf = await fs.readFile(path.join(root, p)).catch(() => null);
    if (!buf) {
      files.push({ path: p, error: 'not found' });
      continue;
    }
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      files.push({ path: p, error: 'response too large; read fewer files at once' });
      continue;
    }
    files.push(
      isText(buf)
        ? { path: p, content: buf.toString('utf8'), encoding: 'utf8' }
        : { path: p, content: buf.toString('base64'), encoding: 'base64' },
    );
  }
  return { files };
}

type FileIn = { path: unknown; content?: unknown; encoding?: unknown };

// Add/replace files and delete paths; replaceAll starts from an empty source.
export async function writeSource(slug: string, input: { files?: FileIn[]; delete?: unknown[]; replaceAll?: boolean }) {
  const root = sourceDir(slug);
  return withLock(`src:${slug}`, async () => {
    const incoming = new Map<string, Buffer>();
    for (const f of input.files ?? []) {
      const p = cleanPath(f.path);
      if (typeof f.content !== 'string') throw new AgentError(400, `${p}: content required`);
      const buf = f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : Buffer.from(f.content, 'utf8');
      if (buf.length > MAX_FILE) throw new AgentError(400, `${p}: larger than 20 MB`);
      incoming.set(p, buf);
    }
    const tmp = `${root}.new`;
    await fs.rm(tmp, { recursive: true, force: true });
    if (input.replaceAll) await fs.mkdir(tmp, { recursive: true, mode: 0o700 });
    else if (existsSync(root)) await run('cp', ['-a', root, tmp], { timeoutMs: 120_000 });
    else await fs.mkdir(tmp, { recursive: true, mode: 0o700 });
    try {
      const ig = await rules(tmp, incoming);
      const skipped: string[] = [];
      let written = 0;
      for (const [p, buf] of incoming) {
        if (ig.ignores(p)) {
          skipped.push(p);
          continue;
        }
        await fs.mkdir(path.dirname(path.join(tmp, p)), { recursive: true });
        await fs.writeFile(path.join(tmp, p), buf);
        written++;
      }
      let deleted = 0;
      for (const raw of input.delete ?? []) {
        const p = cleanPath(raw);
        if (existsSync(path.join(tmp, p))) {
          await fs.rm(path.join(tmp, p), { recursive: true, force: true });
          deleted++;
        }
      }
      const result = await finish(tmp, root);
      return { ...result, written, deleted, skipped };
    } catch (e) {
      await fs.rm(tmp, { recursive: true, force: true });
      throw e;
    }
  });
}

// Check the limits, drop what the rules exclude, swap in.
async function finish(tmp: string, root: string) {
  const ig = await rules(tmp);
  const all = await walk(tmp);
  const removed: string[] = [];
  for (const f of all)
    if (ig.ignores(f.path)) {
      await fs.rm(path.join(tmp, f.path), { force: true });
      removed.push(f.path);
    }
  const kept = all.filter((f) => !ig.ignores(f.path));
  const bytes = kept.reduce((a, f) => a + f.size, 0);
  if (kept.length > MAX_FILES)
    throw new AgentError(400, `too many files (${kept.length}); is a dependency folder included?`);
  if (bytes > MAX_TOTAL)
    throw new AgentError(
      400,
      `source is ${Math.round(bytes / 1e6)} MB, more than 150 MB; leave out build output and dependencies`,
    );
  await run('find', [tmp, '-type', 'd', '-empty', '-delete'], { timeoutMs: 60_000 });
  await fs.mkdir(tmp, { recursive: true });
  await fs.rm(root, { recursive: true, force: true });
  await fs.rename(tmp, root);
  return { count: kept.length, bytes, excluded: removed.length };
}

// An archive (tar.gz or zip) saved by the core under data/uploads replaces
// the whole source. A single top folder (my-app/…) is unwrapped.
export async function putArchive(slug: string, input: { file?: unknown }) {
  const name = typeof input.file === 'string' ? input.file : '';
  if (!/^uploads\/[a-z0-9-]+\.(tgz|zip)$/.test(name)) throw new AgentError(400, 'invalid upload');
  const file = path.join(HANGAR_HOME, 'data', name);
  // On a joined server the archive is still on the panel: fetch it.
  if (!existsSync(file)) await fetchFromPanel(name, file);
  const root = sourceDir(slug);
  return withLock(`src:${slug}`, async () => {
    const tmp = `${root}.new`;
    const unpack = `${root}.unpack`;
    await fs.rm(tmp, { recursive: true, force: true });
    await fs.rm(unpack, { recursive: true, force: true });
    await fs.mkdir(unpack, { recursive: true, mode: 0o700 });
    try {
      const r = name.endsWith('.zip')
        ? await run('unzip', ['-q', '-o', file, '-d', unpack], { timeoutMs: 600_000 })
        : await run('tar', ['-xzf', file, '-C', unpack, '--no-same-owner', '--no-same-permissions'], {
            timeoutMs: 600_000,
          });
      if (r.code !== 0) throw new AgentError(400, `could not unpack the archive: ${tail(r.stderr, 3)}`);
      // No links out of the source folder.
      await run('find', [unpack, '-type', 'l', '-delete'], { timeoutMs: 60_000 });
      const top = await fs.readdir(unpack, { withFileTypes: true });
      const base =
        top.length === 1 && top[0].isDirectory() && !existsSync(path.join(unpack, 'package.json'))
          ? path.join(unpack, top[0].name)
          : unpack;
      await fs.rename(base, tmp);
      return await finish(tmp, root);
    } catch (e) {
      await fs.rm(tmp, { recursive: true, force: true });
      throw e instanceof AgentError ? e : new AgentError(400, (e as Error).message);
    } finally {
      await fs.rm(unpack, { recursive: true, force: true });
      await fs.rm(file, { force: true });
    }
  });
}

// The source as a tar.gz under data/uploads (the core streams and deletes it).
export async function getArchive(slug: string) {
  const root = sourceDir(slug);
  if (!existsSync(root)) throw new AgentError(404, 'no uploaded source');
  const name = `uploads/${slug}-${crypto.randomBytes(6).toString('hex')}.tgz`;
  await fs.mkdir(path.join(HANGAR_HOME, 'data', 'uploads'), { recursive: true });
  const r = await run('tar', ['-czf', path.join(HANGAR_HOME, 'data', name), '-C', root, '.'], { timeoutMs: 600_000 });
  if (r.code !== 0) throw new AgentError(500, tail(r.stderr, 3));
  await fs.chmod(path.join(HANGAR_HOME, 'data', name), 0o644);
  return { file: name };
}

// A short fingerprint of the source, shown in place of a commit.
export async function sourceHash(slug: string) {
  const root = sourceDir(slug);
  const h = crypto.createHash('sha256');
  for (const f of (await walk(root)).sort((a, b) => a.path.localeCompare(b.path))) {
    h.update(f.path + '\0');
    h.update(await fs.readFile(path.join(root, f.path)));
  }
  return h.digest('hex');
}

export async function deleteSource(slug: string) {
  await fs.rm(sourceDir(slug), { recursive: true, force: true });
  return { deleted: true };
}
