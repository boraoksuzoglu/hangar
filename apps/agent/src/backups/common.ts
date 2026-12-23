// What making and restoring backups share.

import { SLUG_RE } from '../supabase/project-env.ts';
import { AgentError } from '../supabase/projects.ts';
import { parseCounts } from '../supabase/counts.ts';
import { agentConfig } from '../lib/config.ts';
import { type S3, requireConfig } from './target.ts';
import { listObjects, spawnLogged, download } from './bucket.ts';

export const TEMPLATES = agentConfig().templates;

export async function listBackups(slug: string, s3: S3 = requireConfig().s3) {
  if (slug !== '_hangar' && !SLUG_RE.test(slug)) throw new AgentError(400, 'invalid slug');
  // Only <date>/<time>Z/<object>: not the PITR archive (pitr/…) nor what
  // joined servers put next to a registry backup (deeper).
  const listed = await listObjects(s3, slug, ['--max-depth', '3', '--exclude', '/pitr/**']);
  if (!listed) return { backups: [] };
  const groups = new Map<string, { prefix: string; objects: Record<string, number>; modTime: string }>();
  for (const o of listed) {
    const m = /^(\d{4}-\d{2}-\d{2}\/\d{6}Z)\/([^/]+)$/.exec(o.Path);
    if (!m) continue;
    const prefix = `${slug}/${m[1]}`;
    const g = groups.get(prefix) ?? { prefix, objects: {}, modTime: o.ModTime };
    g.objects[m[2]] = o.Size;
    groups.set(prefix, g);
  }
  const backups = [...groups.values()]
    .map((g) => ({
      ...g,
      complete: ['db.dump.age', 'storage.tar.age', 'config.tar.age', 'manifest.json'].every((k) => k in g.objects),
    }))

    .sort((a, b) => b.prefix.localeCompare(a.prefix));
  return { backups };
}

/**
 * The row counts taken with a project backup: decrypted from counts.json.age,
 * or (backups made before the counts were encrypted) from the manifest.
 * null when the backup has none or they do not parse.
 */
export async function backupCounts(
  s3: S3,
  idFile: string,
  source: string,
  man: { objects: Record<string, number>; counts?: unknown },
): Promise<Record<string, number> | null> {
  // Counts the backup says it has must be read: a check without them would
  // pass where a restore cannot be checked (an error, never "none").
  if (man.counts !== undefined && man.counts !== null) {
    const c = parseCounts(man.counts);
    if (!c) throw new Error("the row counts in the backup's manifest cannot be read");
    return c;
  }
  if (!('counts.json.age' in man.objects)) return null;
  const sink = spawnLogged('cat', []);
  let text = '';
  sink.child.stdout!.setEncoding('utf8');
  sink.child.stdout!.on('data', (c: string) => {
    if (text.length < 20_000_000) text += c;
  });
  try {
    await download(s3, idFile, `${source}/counts.json.age`, sink);
  } catch (e) {
    throw new Error(`the backup's row counts (counts.json.age) could not be read: ${(e as Error).message}`);
  }
  const c = parseCounts(text);
  if (!c) throw new Error("the backup's row counts (counts.json.age) are not valid");
  return c;
}
