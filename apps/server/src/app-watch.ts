// Watch paths: a GitHub push deploys a Git app only if a changed file is
// under one of its watch paths (a monorepo with backend/ and website/ as two
// apps). Default: the app's root folder; no root folder = the whole repo.
// Manual deploys always build.

import { HttpError } from './projects.ts';
import type { App } from './apps.ts';

export const MAX_WATCH_PATHS = 20;
const SEG = /^[A-Za-z0-9._@+ -]+$/;

/** A list (or text: comma/newline separated, or a JSON array) -> clean prefixes. */
export function parseWatchPaths(raw: unknown): string[] {
  let list: unknown = raw;
  if (raw === null) list = [];
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('[')) {
      try {
        list = JSON.parse(t);
      } catch {
        throw new HttpError(400, 'İzlenen yollar bir liste olmalı.');
      }
    } else list = t ? t.split(/[\n,]+/) : [];
  }
  if (!Array.isArray(list)) throw new HttpError(400, 'İzlenen yollar bir liste olmalı.');
  const out: string[] = [];
  for (const x of list) {
    if (typeof x !== 'string') throw new HttpError(400, 'İzlenen yollar metin olmalı.');
    const p = x.trim().replace(/^\.?\/+|\/+$/g, '');
    if (!p) continue;
    const segs = p.split('/');
    if (p.length > 200 || segs.some((s) => !SEG.test(s) || s.trim() !== s || s === '.' || s === '..'))
      throw new HttpError(
        400,
        `Geçersiz izlenen yol "${x.trim()}". Repo köküne göre bir klasör ya da dosya yaz, ör. backend ya da packages/shared.`,
      );
    if (!out.includes(p)) out.push(p);
  }
  if (out.length > MAX_WATCH_PATHS) throw new HttpError(400, `En fazla ${MAX_WATCH_PATHS} izlenen yol olabilir.`);
  return out;
}

export function watchPathsOf(a: Pick<App, 'watch_paths'>): string[] {
  try {
    const v = JSON.parse(a.watch_paths ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** What a push is checked against: the set list, else the root folder; [] = everything. */
export function effectiveWatchPaths(a: Pick<App, 'watch_paths' | 'root_dir'>): string[] {
  const own = watchPathsOf(a);
  if (own.length) return own;
  return a.root_dir ? [a.root_dir.replace(/^\/+|\/+$/g, '')] : [];
}

/**
 * Files changed by a push (GitHub payload), or null when it cannot be told:
 * no commits (a force-push to an older commit, a new branch), more than
 * GitHub lists (2048 commits) or commits without file lists.
 */
export function changedFiles(payload: any): string[] | null {
  const commits = payload?.commits;
  if (!Array.isArray(commits) || !commits.length || commits.length >= 2048) return null;
  const out = new Set<string>();
  for (const c of commits) {
    for (const k of ['added', 'modified', 'removed']) {
      if (!Array.isArray(c?.[k])) return null;
      for (const f of c[k]) if (typeof f === 'string') out.add(f);
    }
  }
  return [...out];
}

/** Should this push deploy the app? */
export function pushTouches(a: Pick<App, 'watch_paths' | 'root_dir'>, changed: string[] | null): boolean {
  const watch = effectiveWatchPaths(a);
  if (!watch.length || changed === null) return true;
  return changed.some((f) => watch.some((w) => f === w || f.startsWith(`${w}/`)));
}
