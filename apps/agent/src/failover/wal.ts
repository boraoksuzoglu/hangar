// Point-in-time recovery (pitr.ts) of a project that failover protects: WAL
// that was archived on this server and not uploaded yet, when its database
// becomes a copy of the other one's. The data directory is about to be the
// other server's, so the guard puts these files next to it; the agent uploads
// them to the archive they belong to.

import fs from 'node:fs/promises';
import path from 'node:path';
import { GENERATION_RE, WAL_NAME_RE } from '../lib/safe-names.ts';

const ASIDE = '.hangar/pitr-wal';

/** Before anything else happens to the data. `dir`: the project's folder. Repeatable. */
export async function putWalAside(dir: string) {
  const from = path.join(dir, 'volumes/db/data/hangar_wal');
  const names = (await fs.readdir(from).catch(() => [])).filter((f) => WAL_NAME_RE.test(f));
  if (!names.length) return;
  const generation = await fs
    .readFile(path.join(dir, '.hangar/pitr.json'), 'utf8')
    .then((t) => String(JSON.parse(t).generation))
    .catch(() => '');
  // Of an archive nobody can name: it could only be uploaded to the wrong one.
  if (!GENERATION_RE.test(generation)) return;
  const to = path.join(dir, ASIDE, generation);
  await fs.mkdir(to, { recursive: true, mode: 0o700 });
  for (const f of names) await fs.rename(path.join(from, f), path.join(to, f));
}

/** What was put aside and is not uploaded yet. */
export async function walAside(dir: string): Promise<{ generation: string; name: string; file: string }[]> {
  const out = [];
  for (const generation of (await fs.readdir(path.join(dir, ASIDE)).catch(() => [])).filter((g) =>
    GENERATION_RE.test(g),
  ))
    for (const name of (await fs.readdir(path.join(dir, ASIDE, generation))).filter((f) => WAL_NAME_RE.test(f)).sort())
      out.push({ generation, name, file: path.join(dir, ASIDE, generation, name) });
  return out;
}

export const dropAside = (dir: string) => fs.rm(path.join(dir, ASIDE), { recursive: true, force: true });
