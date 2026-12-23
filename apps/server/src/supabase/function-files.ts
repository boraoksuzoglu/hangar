// The files of an Edge Function as supabase.com returns them, with paths
// Hangar can store. They depend on how the function was uploaded: relative to
// the function ("index.ts", and "/tmp/_shared/x.ts" for its "../_shared"), or
// from the repository's root under the upload's temporary folder
// ("/tmp/user_fn_<project>_<id>_<n>/source/supabase/functions/<name>/…", where
// <n> can be an older version than the function's own). What they all have
// in common is cut off; relative imports between the files stay true.

import path from 'node:path/posix';

type Fn = { files: { name: string; content: string }[]; entrypoint_path?: string; import_map_path?: string };

const ROOT = '/tmp/user_fn';
/** One path in one tree, whichever form it came in. */
const absolute = (p: string) =>
  path.resolve(
    ROOT,
    p
      .replace(/^file:\/\//, '')
      .replace(/^\/?tmp\/user_fn_[^/]+\/(source\/)?/, '')
      .replace(/^source\//, ''),
  );

/** The file `want` means: itself, one whose whole path `want` ends with, else the only one that ends most like it. */
function find(files: string[], want: string): string | undefined {
  if (files.includes(want)) return want;
  const whole = files.filter((f) => want.endsWith(`/${path.relative(ROOT, f)}`)).sort((a, b) => b.length - a.length);
  if (whole.length) return whole[0];
  const parts = want.split('/').reverse();
  const score = (f: string) => {
    const p = f.split('/').reverse();
    let n = 0;
    while (n < p.length && n < parts.length && p[n] && p[n] === parts[n]) n++;
    return n;
  };
  const best = Math.max(0, ...files.map(score));
  const hits = files.filter((f) => score(f) === best);
  return best > 0 && hits.length === 1 ? hits[0] : undefined;
}

export function functionFiles(fn: Fn) {
  const files = fn.files.map((f) => ({ name: absolute(f.name), content: f.content }));
  const names = files.map((f) => f.name);
  const entry = find(names, absolute(fn.entrypoint_path ?? 'index.ts'));
  if (!entry)
    throw new Error(
      `its entry point ${fn.entrypoint_path ?? 'index.ts'} is not among the files: ${fn.files
        .slice(0, 5)
        .map((f) => f.name)
        .join(', ')}`,
    );
  const map = fn.import_map_path ? find(names, absolute(fn.import_map_path)) : undefined;
  // The deepest folder that holds every file.
  let base = path.dirname(entry);
  while (base !== '/' && names.some((n) => !n.startsWith(`${base}/`))) base = path.dirname(base);
  const rel = (p: string) => path.relative(base, p);
  return {
    files: files.map((f) => ({ name: rel(f.name), content: f.content })),
    entrypoint: rel(entry),
    importMapPath: map && rel(map),
  };
}
