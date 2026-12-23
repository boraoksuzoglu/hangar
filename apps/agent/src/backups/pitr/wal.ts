// Uploading the write-ahead log.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentError, projectDir } from '../../supabase/projects.ts';
import { listObjects, requireConfig, spawnLogged, upload, type S3 } from '../backup.ts';
import { WAL_NAME_RE, walObjectName } from '../../lib/safe-names.ts';
import { DEFAULT_SEG_SIZE, walHeader } from '../pitr-plan.ts';
import { dropAside, walAside } from '../../failover/wal.ts';
import { archiveDir, errCode, msgOf, type Marker, ARCHIVE, readMarker, archivePrefix, patchMarker } from './common.ts';

const SEG_RE = WAL_NAME_RE;

// The WAL files waiting in the local archive. No folder yet: none. Any other
// failure to read it throws (an unreadable archive is not an empty one).
export async function pendingWal(slug: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(archiveDir(slug));
  } catch (e) {
    if (errCode(e) === 'ENOENT') return [];
    throw new Error(`cannot read the local WAL archive: ${msgOf(e)}`);
  }
  return names.filter((f) => SEG_RE.test(f)).sort();
}

// A segment of another database never goes into this archive (the
// generation is one database's history): it is kept and reported.
async function checkWalIdentity(m: Marker, file: string, name: string) {
  if (!m.systemId || !/^[0-9A-F]{24}(?:\.partial)?$/.test(name)) return;
  const fh = await fs.open(file, 'r');
  const buf = Buffer.alloc(40);
  const n = await fh.read(buf, 0, 40, 0).then(
    (r) => r.bytesRead,
    async (e) => {
      await fh.close();
      throw e;
    },
  );
  await fh.close();
  const h = walHeader(buf.subarray(0, n), os.endianness() === 'LE');
  if (!h)
    throw new AgentError(409, `${name} in the local WAL archive is not a WAL segment; it is kept and not uploaded`);
  if (h.systemId !== m.systemId)
    throw new AgentError(
      409,
      `${name} in the local WAL archive belongs to another database (system identifier ${h.systemId}, this archive: ${m.systemId}); it is kept and not uploaded. Move it out of ${ARCHIVE} by hand, then turn point-in-time recovery off and on`,
    );
}

async function uploadWal(s3: S3, recipient: string, prefix: string, name: string, file: string) {
  const gz = spawnLogged('gzip', ['-c', file]);
  gz.child.stdin!.end();
  await upload(s3, recipient, `${prefix}/wal/${name}.gz.age`, { stdout: gz.child.stdout!, done: gz.done });
  await fs.rm(file, { force: true });
}

/** WAL from the time the database ran on this server, put aside by the guard. */
export async function shipAside(slug: string) {
  const files = await walAside(projectDir(slug));
  if (!files.length) return;
  const { s3, recipient } = requireConfig();
  const segSize = (await readMarker(slug).catch(() => null))?.walSegSize ?? DEFAULT_SEG_SIZE;
  for (const { generation, name, file } of files) {
    // Cut short by whatever stopped the copying: the whole one is on the other server.
    if (/^[0-9A-F]{24}(\.partial)?$/.test(name) && (await fs.stat(file)).size !== segSize) {
      await fs.rm(file, { force: true });
      continue;
    }
    await checkWalIdentity({ enabledAt: '', generation, systemId: generation.split('-')[0] }, file, name);
    await uploadWal(s3, recipient, `${slug}/pitr/${generation}`, name, file);
  }
  await dropAside(projectDir(slug));
}

// Upload and delete the archived WAL files of one project (a file is only
// deleted after its upload succeeded). A file changed in the last 30 seconds
// is left for the next run (archive commands from before the rename above
// write in place), unless `all` (archiving is already off). A file that
// cannot be read stops the run with an error.
export async function shipOne(slug: string, all = false) {
  const { s3, recipient } = requireConfig();
  const dir = archiveDir(slug);
  let shipped = 0;
  for (const f of await pendingWal(slug)) {
    const file = path.join(dir, f);
    let st;
    try {
      st = await fs.stat(file);
    } catch (e) {
      if (errCode(e) === 'ENOENT') continue;
      throw new Error(`cannot read ${f} in the local WAL archive: ${msgOf(e)}`);
    }
    if (!all && Date.now() - st.mtimeMs < 30_000) continue;
    // No marker: which archive this WAL belongs to is unknown; it stays.
    const m = await readMarker(slug);
    if (!m) throw new Error('point-in-time recovery has no marker; the waiting WAL is kept and not uploaded');
    await checkWalIdentity(m, file, f);
    await uploadWal(s3, recipient, archivePrefix(slug, m), f, file);
    shipped++;
    await patchMarker(slug, { lastShipped: f, lastShippedAt: new Date().toISOString(), lastError: undefined });
  }
  return shipped;
}

// WAL names in the bucket under one generation.
export async function remoteWal(s3: S3, genPrefix: string) {
  const listed = (await listObjects(s3, `${genPrefix}/wal`)) ?? [];
  return new Set(
    listed.flatMap((o) => {
      const n = walObjectName(`wal/${o.Path}`);
      return n ? [n] : [];
    }),
  );
}
