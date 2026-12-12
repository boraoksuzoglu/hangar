// i18n-pending: components — strings here are not translated yet; translate them, then delete this line.
// Sending an upload app's source from the browser: a picked folder (files
// in batches, heavy folders left out here already) or one archive. The
// server applies the same rules again (.gitignore, .env, node_modules…).

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.turbo',
  '.vercel',
  '.netlify',
  '.parcel-cache',
  '.cache',
  '.vite',
  '.expo',
  'coverage',
  '.pnpm-store',
  '__pycache__',
  '.venv',
  'venv',
]);
const skipFile = (name: string) =>
  name === '.DS_Store' ||
  name === 'Thumbs.db' ||
  name.endsWith('.log') ||
  (/^\.env(\..*)?$/.test(name) && !/^\.env\.(example|sample)$/.test(name));

export function pickable(files: FileList | File[]) {
  const list = Array.from(files);
  // webkitRelativePath = "<picked folder>/…": drop the folder's own name.
  const rel = (f: File) =>
    (f.webkitRelativePath || f.name)
      .split('/')
      .slice(f.webkitRelativePath ? 1 : 0)
      .join('/');
  const keep: { path: string; file: File }[] = [];
  let skipped = 0;
  for (const f of list) {
    const p = rel(f);
    const parts = p.split('/');
    if (!p || parts.some((x) => SKIP_DIRS.has(x)) || skipFile(parts[parts.length - 1])) {
      skipped++;
      continue;
    }
    keep.push({ path: p, file: f });
  }
  return { keep, skipped };
}

const b64 = async (f: File) => {
  const bytes = new Uint8Array(await f.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

async function send(slug: string, body: unknown) {
  const res = await fetch(`/api/apps/${slug}/source`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-hangar': '1' },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
  return j as { count: number; bytes: number; deployment_id: number | null };
}

// Whole folder: replaces the source; deploys at the end if asked.
export async function uploadFolder(
  slug: string,
  files: FileList | File[],
  deploy: boolean,
  progress: (done: number, total: number) => void,
) {
  const { keep } = pickable(files);
  if (!keep.length) throw new Error('Gönderilecek dosya yok.');
  const total = keep.reduce((a, x) => a + x.file.size, 0);
  if (total > 150 * 1024 * 1024)
    throw new Error(
      `Klasör ${Math.round(total / 1e6)} MB, sınır 150 MB. Build çıktısını ve bağımlılık klasörlerini dışarıda bırak.`,
    );
  let batch: { path: string; content: string; encoding: 'base64' }[] = [];
  let size = 0;
  let done = 0;
  let first = true;
  let last: Awaited<ReturnType<typeof send>> | null = null;
  const flush = async (final: boolean) => {
    last = await send(slug, { files: batch, replaceAll: first, deploy: final && deploy });
    first = false;
    batch = [];
    size = 0;
  };
  for (const x of keep) {
    batch.push({ path: x.path, content: await b64(x.file), encoding: 'base64' });
    size += x.file.size;
    done += x.file.size;
    progress(done, total);
    if (size > 4 * 1024 * 1024) await flush(false);
  }
  await flush(true);
  return last!;
}

// One archive (.zip, .tar.gz, .tgz): replaces the source.
export async function uploadArchive(slug: string, file: File, deploy: boolean) {
  const res = await fetch(`/api/apps/${slug}/source/archive${deploy ? '?deploy=1' : ''}`, {
    method: 'PUT',
    headers: { 'x-hangar': '1' },
    body: file,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
  return j as { count: number; bytes: number; deployment_id: number | null };
}
