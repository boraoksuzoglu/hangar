// What the archive holds and which moments can be restored.

import fs from 'node:fs/promises';
import path from 'node:path';
import { run, tail } from '../../lib/exec.ts';
import { listObjects, rcloneEnv, REMOTE, requireConfig, backupConfig, type S3 } from '../backup.ts';
import { LEGACY, parsePitrListing, windowOf, type Generation } from '../pitr-plan.ts';
import { type Manifest, msgOf, type Marker, readMarker, archiveDir, keyIdOf, olderThan, DAY } from './common.ts';
import { pendingWal } from './wal.ts';

// Manifests never change once written: read each once. One that cannot be
// read (storage error) or is damaged throws: it is unknown, not absent (the
// listing showed it), and a base is never skipped for that without a word.
const manifests = new Map<string, Manifest>();

export async function readManifest(s3: S3, prefix: string): Promise<Manifest> {
  const hit = manifests.get(prefix);
  if (hit) return hit;
  const r = await run('rclone', ['cat', `${REMOTE}:${s3.bucket}/${prefix}/manifest.json`], {
    timeoutMs: 60_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new Error(`its manifest cannot be read (${tail(r.stderr, 2) || `exit ${r.code}`})`);
  let m: Manifest;
  try {
    m = JSON.parse(r.stdout) as Manifest;
  } catch {
    throw new Error('its manifest is damaged');
  }
  if (!m || typeof m !== 'object' || typeof m.startedAt !== 'string') throw new Error('its manifest is damaged');
  if (manifests.size > 5000) manifests.clear();
  manifests.set(prefix, m);
  return m;
}

// A base of an earlier project that had this name (other keys) is not this
// project's past.
export const otherProject = (man: Manifest, keyId: string | undefined) => !!man.keyId && !!keyId && man.keyId !== keyId;

// Bases from before Hangar recorded the database and the keys in the
// manifest (and the legacy layout): which project and database they belong
// to cannot be checked, so they are only used when chosen explicitly.
export const fullIdentity = (man: Manifest, keyId: string | undefined) =>
  !!man.systemId && !!man.generation && !!man.keyId && !!keyId;

export async function listPitr(slug: string) {
  const { s3 } = requireConfig();
  return parsePitrListing(slug, (await listObjects(s3, `${slug}/pitr`)) ?? []);
}

// Per generation: from the end of its oldest base to the newest WAL of the
// unbroken run after its newest base (by upload time).
// A manifest that cannot be read throws (the status shows it as a listing
// problem): a period is never left out because it could not be checked.
// `legacy`: its identity is incomplete, so a restore uses it only when it is
// chosen explicitly. `current`: the period the project archives into now.
async function windowsOf(s3: S3, generations: Generation[], keyId: string | undefined, current?: string) {
  const out: {
    generation: string;
    from: string | null;
    to: string | null;
    bases: number;
    legacy: boolean;
    current: boolean;
  }[] = [];
  for (const g of generations) {
    if (!g.bases.length) continue;
    const read = (prefix: string) =>
      readManifest(s3, prefix).catch((e) => {
        throw new Error(`base backup ${prefix}: ${msgOf(e)}`);
      });
    const oldest = await read(g.bases[0].prefix);
    const newest = g.bases.length > 1 ? await read(g.bases.at(-1)!.prefix) : oldest;
    if (otherProject(newest, keyId)) continue;
    out.push({
      generation: g.id,
      ...windowOf(g.wal, oldest, newest),
      bases: g.bases.length,
      legacy: g.id === LEGACY || !fullIdentity(newest, keyId),
      current: g.id === current,
    });
  }
  return out.sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''));
}

export type PitrIssue = 'storage' | 'list' | 'local' | 'error' | 'backlog' | 'base' | 'marker';

// The state as it is, failures included: `state` is disabled, enabled,
// degraded (on, but something needs attention: `issues`) or disabling
// (off, WAL still being uploaded). `range.to` is the newest moment the
// bucket is known to reach; `lastShippedAt` is the last upload.
export async function pitrStatus(slug: string) {
  const issues: PitrIssue[] = [];
  // A damaged marker: on (protection is not taken for off), needs attention.
  let markerError: string | null = null;
  let m: Marker | null;
  try {
    m = await readMarker(slug);
  } catch (e) {
    markerError = (e as Error).message;
    issues.push('marker');
    m = { enabledAt: '' };
  }
  let pending: number | null;
  let oldestPendingAt: string | null = null;
  let localError: string | null = null;
  try {
    const files = await pendingWal(slug);
    pending = files.length;
    const times = await Promise.all(
      files.map((f) =>
        fs.stat(path.join(archiveDir(slug), f)).then(
          (s) => s.mtimeMs,
          () => Infinity,
        ),
      ),
    );
    const oldest = Math.min(...times);
    if (Number.isFinite(oldest)) oldestPendingAt = new Date(oldest).toISOString();
  } catch (e) {
    pending = null;
    localError = msgOf(e);
  }
  let range: { from: string | null; to: string | null; bases: number } = { from: null, to: null, bases: 0 };
  let windows: Awaited<ReturnType<typeof windowsOf>> = [];
  // A listing that fails is shown (listError), not taken for an empty archive.
  let listError: string | null = null;
  const s3 = backupConfig().s3;
  if (m && !s3) issues.push('storage');
  if (m && s3) {
    try {
      windows = await windowsOf(s3, (await listPitr(slug)).generations, await keyIdOf(slug), m.generation);
      range = {
        from: windows[0]?.from ?? null,
        to: windows.at(-1)?.to ?? null,
        bases: windows.reduce((n, w) => n + w.bases, 0),
      };
    } catch (e) {
      listError = msgOf(e);
      issues.push('list');
    }
  }
  if (m) {
    if (localError) issues.push('local');
    if (m.lastError) issues.push('error');
    if (oldestPendingAt && Date.now() - new Date(oldestPendingAt).getTime() > 15 * 60_000) issues.push('backlog');
    if (!m.disabling && !markerError && olderThan(m.lastBase, DAY + 2 * 3600_000)) issues.push('base');
  }
  const state = !m ? 'disabled' : m.disabling ? 'disabling' : issues.length ? 'degraded' : 'enabled';
  return {
    ...(m ?? {}),
    state,
    enabled: !!m && !m.disabling,
    disabling: !!m?.disabling,
    issues,
    pending,
    oldestPendingAt,
    range,
    windows,
    listError,
    localError,
    markerError,
  };
}
