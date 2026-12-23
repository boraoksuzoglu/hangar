// Point-in-time recovery: the marker of a project and its database.

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runOk } from '../../lib/exec.ts';
import { parseEnv } from '../../supabase/project-env.ts';
import { AgentError, projectDir } from '../../supabase/projects.ts';
import { GENERATION_RE } from '../../lib/safe-names.ts';

export const ARCHIVE = 'hangar_wal';

export const RESTORE_WAL = 'hangar_restore_wal';

export const marker = (slug: string) => path.join(projectDir(slug), '.hangar', 'pitr.json');

export const dataDir = (slug: string) => path.join(projectDir(slug), 'volumes', 'db', 'data');

export const archiveDir = (slug: string) => path.join(dataDir(slug), ARCHIVE);

export type Marker = {
  enabledAt: string;
  // The archive generation WAL and bases go to, and the database it belongs
  // to. A marker from before generations has none: it ships to the old
  // layout until pitrTick starts a generation for it.
  generation?: string;
  systemId?: string;
  timeline?: number;
  walSegSize?: number;
  // Switched off, but archived WAL was not uploaded yet: it is kept and
  // shipped by pitrTick, which removes the marker once nothing is left.
  disabling?: boolean;
  lastBase?: string;
  lastBaseAttempt?: string;
  attemptTimeline?: number; // the database's at that attempt
  lastShipped?: string;
  lastShippedAt?: string;
  lastError?: string;
};

export type Manifest = {
  format: number;
  slug?: string;
  prefix?: string;
  generation?: string;
  systemId?: string;
  timeline?: number;
  walSegSize?: number;
  // A fingerprint of the project's JWT secret: a later project with the same
  // name (new keys) never gets an earlier one's bases.
  keyId?: string;
  startedAt: string;
  finishedAt?: string;
  startLsn?: string;
  startFile?: string;
  stopFile?: string;
  bytes?: number;
  walVerified?: boolean;
  // vault-key.age is next to it (false: the project had none to carry;
  // absent: a base from before it was carried).
  vaultKey?: boolean;
};

export const archivePrefix = (slug: string, m: Marker) =>
  m.generation ? `${slug}/pitr/${m.generation}` : `${slug}/pitr`;

export const msgOf = (e: unknown) => (e as Error).message.slice(0, 300);

const MARKER_DAMAGED =
  'the point-in-time recovery marker (.hangar/pitr.json) is damaged, so it is unknown which archive the waiting WAL belongs to; nothing is uploaded or removed until it is repaired (see the PITR documentation)';

export const errCode = (e: unknown) => (e as NodeJS.ErrnoException).code;

// The marker says which archive (generation, database) the waiting WAL goes
// to. Only a confirmed absence (no file) means "off": a marker that cannot
// be read or makes no sense throws, and everything that needs it (shipping,
// switching off, deleting the project) stops with that error until it is
// repaired; the WAL stays on the server. It is written to a temporary file
// and renamed, so a crash leaves the old or the new marker, never half of one.
export async function readMarker(slug: string): Promise<Marker | null> {
  let text: string;
  try {
    text = await fs.readFile(marker(slug), 'utf8');
  } catch (e) {
    if (errCode(e) === 'ENOENT') return null;
    throw new AgentError(409, `${MARKER_DAMAGED}: it cannot be read (${msgOf(e)})`);
  }
  let m: Marker;
  try {
    m = JSON.parse(text) as Marker;
  } catch {
    throw new AgentError(409, `${MARKER_DAMAGED}: it is not valid JSON`);
  }
  if (
    !m ||
    typeof m !== 'object' ||
    typeof m.enabledAt !== 'string' ||
    (m.generation !== undefined && !GENERATION_RE.test(String(m.generation))) ||
    (m.systemId !== undefined && !/^[0-9]{1,20}$/.test(String(m.systemId))) ||
    // A generation is always written with its database.
    (m.generation !== undefined && m.systemId === undefined)
  )
    throw new AgentError(409, `${MARKER_DAMAGED}: its contents are not a marker`);
  return m;
}

export async function writeMarker(slug: string, m: Marker) {
  await fs.mkdir(path.dirname(marker(slug)), { recursive: true });
  const tmp = `${marker(slug)}.tmp`;
  const fh = await fs.open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(JSON.stringify(m, null, 2));
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, marker(slug));
}

export async function patchMarker(slug: string, patch: Partial<Marker>) {
  const m = await readMarker(slug);
  if (m) await writeMarker(slug, { ...m, ...patch });
}

export const psql = (slug: string, sql: string, timeoutMs = 120_000) =>
  runOk(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'db',
      'psql',
      '-U',
      'supabase_admin',
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-tAc',
      sql,
    ],
    { cwd: projectDir(slug), timeoutMs },
  );

// The database's system identifier (new for every initdb: a moved,
// restored or re-created project has another one), timeline and WAL
// segment size.
export async function dbIdentity(slug: string) {
  const out = (
    await psql(
      slug,
      `select system_identifier::text || ' ' || (select timeline_id from pg_control_checkpoint())::text || ' ' || current_setting('wal_segment_size') from pg_control_system()`,
    )
  ).trim();
  const m = /^([0-9]{1,20}) ([0-9]+) ([0-9]+)(B|kB|MB|GB)$/.exec(out);
  if (!m) throw new AgentError(500, `cannot read the database's identity (${out.slice(0, 80) || 'no answer'})`);
  const unit = { B: 1, kB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[m[4] as 'B' | 'kB' | 'MB' | 'GB'];
  return { systemId: m[1], timeline: Number(m[2]), segSize: Number(m[3]) * unit };
}

export async function keyIdOf(slug: string): Promise<string | undefined> {
  const env = parseEnv(await fs.readFile(path.join(projectDir(slug), '.env'), 'utf8').catch(() => ''));
  const secret = env.get('JWT_SECRET');
  return secret ? createHash('sha256').update(`hangar-pitr:${secret}`).digest('hex').slice(0, 16) : undefined;
}

// Postgres copies each finished WAL segment under a temporary name and
// renames it: the shipper (which only takes WAL names) never sees a file
// that is still being written.
const ARCHIVE_DST = `/var/lib/postgresql/data/${ARCHIVE}`;

export const ARCHIVE_COMMAND = `mkdir -p ${ARCHIVE_DST} && test ! -f ${ARCHIVE_DST}/%f && cp %p ${ARCHIVE_DST}/%f.tmp && mv ${ARCHIVE_DST}/%f.tmp ${ARCHIVE_DST}/%f`;

// Projects switched on before the archive command renamed its files get the
// new command (a reload is enough), once per agent start.
const commandChecked = new Set<string>();

export async function upgradeArchiveCommand(slug: string) {
  if (commandChecked.has(slug)) return;
  const cur = (await psql(slug, 'show archive_command')).trim();
  if (cur.includes(`${ARCHIVE_DST}/%f`) && !cur.includes('.tmp')) {
    await psql(slug, `alter system set archive_command = '${ARCHIVE_COMMAND}'`);
    await psql(slug, 'select pg_reload_conf()');
  }
  commandChecked.add(slug);
}

export const DAY = 24 * 3600_000;

export const olderThan = (iso: string | undefined, ms: number) => !iso || Date.now() - new Date(iso).getTime() > ms;
