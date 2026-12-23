// Disk use per resource, for the panel's soft disk quota (quotas.ts in the
// core). Docker has no portable hard limit for volumes, so Hangar measures:
//
//   - Supabase project: its folder ($HANGAR_HOME/projects/<slug>: database,
//     Storage files, functions; bind mounts) plus named volumes of its
//     compose project (hangar-<slug>),
//   - app: its folder (source of upload apps, build logs, secret files), its
//     static site files and the unique size of its images (hangar-app/<slug>),
//   - service: its named volumes (compose project hangar_svc_<slug>).
//
// `docker system df -v` and `du` can take a while on big disks: the result is
// cached for a few minutes and the core asks at most every 10 minutes.

import fs from 'node:fs/promises';
import path from 'node:path';
import { run } from '../lib/exec.ts';
import { HANGAR_HOME } from '../supabase/projects.ts';
import { parseSize } from './maintenance.ts';
import { SITES } from '../apps/static-sites.ts';
import { SLUG_RE } from '../lib/patterns.ts';

const SLUG = SLUG_RE;

type DfVolume = { Name?: string; Size?: string; Labels?: string | Record<string, string> };
type DfImage = { Repository?: string; UniqueSize?: string; Size?: string };

function labels(l: DfVolume['Labels']): Record<string, string> {
  if (!l) return {};
  if (typeof l === 'object') return l;
  const out: Record<string, string> = {};
  for (const kv of l.split(',')) {
    const i = kv.indexOf('=');
    if (i > 0) out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  return out;
}

/** Bytes per resource key from `docker system df -v --format '{{json .}}'` (pure: tested). */
export function parseDf(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  const add = (k: string, n: number) => {
    if (n > 0) out[k] = (out[k] ?? 0) + n;
  };
  let df: { Volumes?: DfVolume[]; Images?: DfImage[] };
  try {
    df = JSON.parse(text.trim().split('\n')[0] || '{}');
  } catch {
    return out;
  }
  for (const v of df.Volumes ?? []) {
    const project = labels(v.Labels)['com.docker.compose.project'] ?? '';
    const size = parseSize(v.Size ?? '');
    let m: RegExpExecArray | null;
    if ((m = /^hangar_svc_([a-z][a-z0-9-]{1,30}[a-z0-9])$/.exec(project))) add(`service:${m[1]}`, size);
    else if ((m = /^hangar-([a-z][a-z0-9-]{1,30}[a-z0-9])$/.exec(project))) add(`project:${m[1]}`, size);
  }
  for (const i of df.Images ?? []) {
    const m = /^hangar-app\/([a-z][a-z0-9-]{1,30}[a-z0-9])$/.exec(i.Repository ?? '');
    if (m) add(`app:${m[1]}`, parseSize(i.UniqueSize ?? i.Size ?? ''));
  }
  return out;
}

/** `du -sk` of each folder (missing ones are skipped). */
async function du(dirs: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < dirs.length; i += 50) {
    const r = await run('du', ['-sk', ...dirs.slice(i, i + 50)], { timeoutMs: 600_000 });
    for (const line of r.stdout.split('\n')) {
      const m = /^(\d+)\s+(.+)$/.exec(line.trim());
      if (m) out.set(m[2], Number(m[1]) * 1024);
    }
  }
  return out;
}

async function slugsIn(dir: string) {
  return (await fs.readdir(dir).catch(() => [] as string[])).filter((x) => SLUG.test(x));
}

let cache: { at: number; bytes: Record<string, number> } | null = null;
let running: Promise<{ bytes: Record<string, number>; at: string }> | null = null;

export async function resourceDisk(): Promise<{ bytes: Record<string, number>; at: string }> {
  if (cache && Date.now() - cache.at < 5 * 60_000) return { bytes: cache.bytes, at: new Date(cache.at).toISOString() };
  running ??= (async () => {
    try {
      const df = await run('docker', ['system', 'df', '-v', '--format', '{{json .}}'], { timeoutMs: 600_000 });
      const bytes = df.code === 0 ? parseDf(df.stdout) : {};
      const add = (k: string, n: number | undefined) => {
        if (n) bytes[k] = (bytes[k] ?? 0) + n;
      };
      const groups: [string, string][] = [];
      for (const s of await slugsIn(path.join(HANGAR_HOME, 'projects')))
        groups.push([`project:${s}`, path.join(HANGAR_HOME, 'projects', s)]);
      for (const s of await slugsIn(path.join(HANGAR_HOME, 'apps')))
        groups.push([`app:${s}`, path.join(HANGAR_HOME, 'apps', s)]);
      for (const s of await slugsIn(SITES)) groups.push([`app:${s}`, path.join(SITES, s)]);
      const sizes = await du(groups.map((g) => g[1]));
      for (const [k, dir] of groups) add(k, sizes.get(dir));
      cache = { at: Date.now(), bytes };
      return { bytes, at: new Date(cache.at).toISOString() };
    } finally {
      running = null;
    }
  })();
  return running;
}
