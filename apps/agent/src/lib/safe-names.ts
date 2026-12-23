// Names that come from the backup bucket (object listings, manifest.json)
// are not trusted: anyone with write access to the bucket can choose them.
// Before such a name becomes a local file name or a remote key it must match
// one of these patterns, and a local path built from it must stay inside its
// folder. Pure helpers (no I/O), shared by pitr.ts, drill.ts and verify.ts.

import path from 'node:path';

// WAL segment, timeline history, backup history file, and a partial segment.
export const WAL_NAME_RE = /^(?:[0-9A-F]{24}(?:\.partial)?|[0-9A-F]{8}\.history|[0-9A-F]{24}\.[0-9A-F]{8}\.backup)$/;
// A PITR archive generation folder: <Postgres system identifier>-<YYYYMMDDTHHMMSSZ> (pitr-plan.ts).
export const GENERATION_RE = /^[0-9]{1,20}-[0-9]{8}T[0-9]{6}Z$/;
// What the PITR shipper uploads: <slug>/pitr/<generation>/wal/<segment>.gz.age (listed relative to the generation).
const WAL_OBJECT_RE = /^wal\/([^/]+)\.gz\.age$/;

/** The WAL file name inside a listed `wal/<name>.gz.age` object, or null when the object is anything else. */
export function walObjectName(listedPath: string): string | null {
  const m = WAL_OBJECT_RE.exec(listedPath);
  return m && WAL_NAME_RE.test(m[1]) ? m[1] : null;
}

// Objects of one backup run as manifest.json lists them: db.dump.age,
// storage.tar.age, mongo.archive.gz.age, hangar.tar.age… One path
// component, lower case, no leading dot.
const OBJECT_NAME_RE = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*\.age$/;

export function isSafeObjectName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 100 && OBJECT_NAME_RE.test(name);
}

/** The .age object names of a manifest; throws on any name that is not a plain file name. */
export function manifestObjectNames(objects: unknown): string[] {
  if (!objects || typeof objects !== 'object' || Array.isArray(objects))
    throw new Error('the backup manifest has no object list');
  const names = Object.keys(objects).filter((k) => k.endsWith('.age'));
  const bad: string[] = names.filter((n) => !isSafeObjectName(n));
  if (bad.length)
    throw new Error(`the backup manifest lists an unexpected object name: ${JSON.stringify(bad[0].slice(0, 80))}`);
  return names;
}

/** path.join(dir, name), refusing a result outside dir (or dir itself). */
export function inside(dir: string, ...parts: string[]): string {
  const base = path.resolve(dir);
  const p = path.resolve(base, ...parts);
  if (!p.startsWith(base + path.sep))
    throw new Error(`refusing a path outside ${base}: ${JSON.stringify(parts.join('/').slice(0, 80))}`);
  return p;
}
