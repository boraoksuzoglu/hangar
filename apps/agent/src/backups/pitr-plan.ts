// Point-in-time recovery decisions (pitr.ts), pure: archive layout and
// generations, which base backup can reach a moment, which WAL a restore
// needs, whether the archive has holes, and the identity in a WAL header.

import { GENERATION_RE, walObjectName } from '../lib/safe-names.ts';

export type Base = { prefix: string; startedAt: string; generation?: string };

/**
 * The newest base backup that FINISHED at or before `when` (Postgres can only
 * recover to a moment after the end of its base backup; one that started
 * before the moment but finished after it cannot reach it). `finishedOf`
 * reads a base's manifest: null when the base is conclusively not usable (it
 * belongs to another project); it throws when that cannot be told (the
 * manifest cannot be read, or its identity is incomplete). Such a base is
 * never silently stepped over: when one is newer than the base that would be
 * chosen (or none is chosen), the choice is ambiguous and this throws.
 */
export async function pickBase<B extends Base>(
  bases: B[],
  when: Date,
  finishedOf: (b: B) => Promise<string | null>,
): Promise<(B & { finishedAt: string }) | null> {
  const candidates = bases
    .filter((b) => new Date(b.startedAt) <= when)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const unsure: string[] = [];
  for (const b of candidates) {
    let fin: string | null;
    try {
      fin = await finishedOf(b);
    } catch (e) {
      unsure.push(`${b.prefix}: ${(e as Error).message}`);
      continue;
    }
    if (!fin || Number.isNaN(Date.parse(fin)) || new Date(fin) > when) continue;
    if (unsure.length) break;
    return { ...b, finishedAt: fin };
  }
  if (unsure.length)
    throw new Error(
      `a newer base backup cannot be checked (${unsure[0].slice(0, 300)}), so an older one is not used in its place: try again later, or choose its archive period explicitly`,
    );
  return null;
}

// ---------------- archive generations ----------------
//
// Every time PITR is switched on, the archive starts a new generation:
//   <slug>/pitr/<system id>-<YYYYMMDDTHHMMSSZ>/{base,wal}/…
// A generation holds the WAL of one database (its Postgres system
// identifier) from one continuous stretch of archiving, so a project that
// was moved, re-created or switched off and on never mixes WAL from two
// histories, and nothing is overwritten. Archives from before generations
// (<slug>/pitr/{base,wal}) are read as the generation "legacy".

export const LEGACY = 'legacy';

/** When a generation started (from its name); "" for the legacy layout (older than any). */
export function generationStart(id: string): string {
  const m = /-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(id);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : '';
}

/**
 * The generations a restore may take its base from. `explicit`: that one
 * only (the legacy layout, whose archives lack identity information, only
 * this way). Otherwise every generation but the legacy one, and for the
 * newest state (`latest`) only the newest generation, which must be the one
 * the project archives into now (`current`, when PITR is on): the newest
 * state of an earlier period is never taken for the newest state without
 * being asked for. When the current period is unknown (`currentUnknown`:
 * the marker cannot be read), the newest state is refused rather than
 * guessed: an older visible period could pass for it.
 */
export function chooseGenerations(
  generations: Generation[],
  opts: { explicit?: string; latest: boolean; current?: string; currentUnknown?: boolean },
): { use: Generation[] } | { error: string } {
  if (opts.explicit) {
    const g = generations.find((x) => x.id === opts.explicit);
    return g ? { use: [g] } : { error: `there is no archive period ${opts.explicit.slice(0, 60)}` };
  }
  const auto = generations.filter((g) => g.id !== LEGACY);
  const legacy = generations.some((g) => g.id === LEGACY && (g.bases.length || g.wal.length));
  const pick = legacy ? ` An archive in the old format (period "${LEGACY}") is only used when chosen explicitly.` : '';
  if (!auto.length) return { error: `no archive period with complete identity information.${pick}` };
  if (!opts.latest) return { use: auto };
  if (opts.currentUnknown)
    return {
      error:
        'the point-in-time recovery marker (.hangar/pitr.json) cannot be read, so the archive period the project archives into now is unknown; the newest state is only restored when its period is chosen explicitly',
    };
  const newest = [...auto].sort(
    (a, b) => generationStart(a.id).localeCompare(generationStart(b.id)) || a.id.localeCompare(b.id),
  )[auto.length - 1];
  if (opts.current && opts.current !== newest.id)
    return {
      error: `the current archive period (${opts.current}) has nothing recoverable in the backup storage yet; the newest state of another period (${newest.id}) is only restored when that period is chosen explicitly`,
    };
  if (!newest.bases.length)
    return {
      error: `the newest archive period (${newest.id}) has no base backup yet; the newest state of an earlier period is only restored when that period is chosen explicitly`,
    };
  return { use: [newest] };
}

export function newGeneration(systemId: string, at = new Date()): string {
  if (!/^[0-9]{1,20}$/.test(systemId)) throw new Error(`invalid database system identifier ${systemId.slice(0, 40)}`);
  const id = `${systemId}-${at.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
  if (!GENERATION_RE.test(id)) throw new Error(`invalid archive generation ${id}`);
  return id;
}

export type Listed = { Path: string; Size: number; ModTime: string };
export type WalObject = Listed & { name: string };
export type Generation = { id: string; prefix: string; bases: (Base & { generation: string })[]; wal: WalObject[] };

/**
 * A listing of <slug>/pitr (paths relative to it) as generations. A base
 * counts only when its three objects are there (the manifest is written
 * last). Anything else under a wal/ folder is `unexpected`: Hangar only
 * writes WAL names there, so someone else wrote to the bucket.
 */
export function parsePitrListing(slug: string, all: Listed[]): { generations: Generation[]; unexpected: string[] } {
  const gens = new Map<string, { bases: Map<string, Set<string>>; wal: WalObject[] }>();
  const unexpected: string[] = [];
  const gen = (id: string) => {
    let g = gens.get(id);
    if (!g) gens.set(id, (g = { bases: new Map(), wal: [] }));
    return g;
  };
  for (const o of all) {
    const parts = o.Path.split('/');
    const id = GENERATION_RE.test(parts[0]) ? parts.shift()! : LEGACY;
    const rel = parts.join('/');
    const b = /^base\/(\d{4}-\d{2}-\d{2})\/(\d{2})(\d{2})(\d{2})Z\/([^/]+)$/.exec(rel);
    if (b) {
      const at = `${b[1]}T${b[2]}:${b[3]}:${b[4]}Z`;
      const files = gen(id).bases.get(at) ?? new Set<string>();
      files.add(b[5]);
      gen(id).bases.set(at, files);
      continue;
    }
    if (rel.startsWith('wal/')) {
      const name = walObjectName(rel);
      if (name) gen(id).wal.push({ ...o, name });
      else unexpected.push(o.Path);
    }
  }
  const generations = [...gens.entries()].map(([id, g]) => {
    const prefix = id === LEGACY ? `${slug}/pitr` : `${slug}/pitr/${id}`;
    return {
      id,
      prefix,
      bases: [...g.bases.entries()]
        .filter(([, f]) => ['manifest.json', 'label.age', 'base.tar.gz.age'].every((x) => f.has(x)))
        .map(([at]) => ({
          prefix: `${prefix}/base/${at.slice(0, 10)}/${at.slice(11, 19).replace(/:/g, '')}Z`,
          startedAt: at,
          generation: id,
        }))
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
      wal: g.wal.sort((a, b) => a.name.localeCompare(b.name)),
    };
  });
  return { generations: generations.sort((a, b) => a.id.localeCompare(b.id)), unexpected };
}

// ---------------- WAL segments ----------------

export const DEFAULT_SEG_SIZE = 16 * 1024 * 1024;
const SEGMENT_RE = /^([0-9A-F]{8})([0-9A-F]{8})([0-9A-F]{8})$/;
type Seg = { tli: number; log: number; seg: number };

export function parseSegment(name: string): Seg | null {
  const m = SEGMENT_RE.exec(name);
  return m ? { tli: parseInt(m[1], 16), log: parseInt(m[2], 16), seg: parseInt(m[3], 16) } : null;
}

const hex8 = (n: number) => n.toString(16).toUpperCase().padStart(8, '0');
export const segmentName = (s: Seg) => `${hex8(s.tli)}${hex8(s.log)}${hex8(s.seg)}`;

// Segments per "log file" (4 GiB of WAL): 256 for the default 16 MB.
const perLog = (segSize: number) => {
  if (!Number.isInteger(segSize) || segSize < 1024 * 1024 || 0x100000000 % segSize)
    throw new Error(`invalid WAL segment size ${segSize}`);
  return 0x100000000 / segSize;
};

/** True when `b` is the segment right after `a` on the same timeline. */
function follows(a: Seg, b: Seg, segSize: number) {
  if (a.tli !== b.tli) return false;
  const last = perLog(segSize) - 1;
  return (
    (b.log === a.log && b.seg === a.seg + 1 && b.seg <= last) || (b.log === a.log + 1 && a.seg === last && b.seg === 0)
  );
}

/**
 * Missing WAL segments in a sorted list of WAL file names (timeline history
 * and backup files are ignored; a new timeline starts a new run). Within one
 * log file the segments must follow each other; the next log file starts at
 * segment 0 only after the last segment of the previous one. Returns
 * "<last present> -> <next present>" for each hole.
 */
export function walGaps(names: string[], segSize = DEFAULT_SEG_SIZE): string[] {
  const gaps: string[] = [];
  let prev: (Seg & { name: string }) | null = null;
  for (const name of names) {
    const cur = parseSegment(name);
    if (!cur) continue;
    if (prev && prev.tli === cur.tli && !follows(prev, cur, segSize)) gaps.push(`${prev.name} -> ${name}`);
    prev = { ...cur, name };
  }
  return gaps;
}

/** Every segment name from `start` to `stop` (inclusive, one timeline). */
export function walRange(start: string, stop: string, segSize = DEFAULT_SEG_SIZE, max = 100_000): string[] {
  const a = parseSegment(start);
  const b = parseSegment(stop);
  if (!a || !b || a.tli !== b.tli || stop < start) throw new Error(`invalid WAL range ${start}..${stop}`);
  const out = [start];
  let cur = a;
  while (segmentName(cur) !== stop) {
    if (out.length >= max) throw new Error(`WAL range ${start}..${stop} is too long`);
    cur = cur.seg === perLog(segSize) - 1 ? { ...cur, log: cur.log + 1, seg: 0 } : { ...cur, seg: cur.seg + 1 };
    out.push(segmentName(cur));
  }
  return out;
}

/**
 * The unbroken run of segments that starts at a base backup's first segment
 * (same timeline only: timeline history and other files are not used), and
 * the first hole after it, if any.
 */
export function walRun(
  wal: WalObject[],
  startFile: string,
  segSize = DEFAULT_SEG_SIZE,
): { run: WalObject[]; hole: string | null } {
  const start = parseSegment(startFile);
  if (!start) return { run: [], hole: null };
  const segs = wal
    .filter((o) => parseSegment(o.name)?.tli === start.tli && o.name >= startFile)
    .sort((a, b) => a.name.localeCompare(b.name));
  if (segs[0]?.name !== startFile) return { run: [], hole: null };
  let i = 1;
  while (i < segs.length && follows(parseSegment(segs[i - 1].name)!, parseSegment(segs[i].name)!, segSize)) i++;
  return { run: segs.slice(0, i), hole: i < segs.length ? `${segs[i - 1].name} -> ${segs[i].name}` : null };
}

/**
 * Which WAL a restore downloads. `when` null: the newest archived state (no
 * hole is allowed after the base: the replay would stop there and leave the
 * rest out without saying so). Otherwise the run must reach past `when`
 * (by upload time); segments uploaded later than `lateMs` after it are kept
 * for a second round (`later`) in case the replay runs short. An archive
 * that cannot reach the moment is an error, never a silent "as far as it
 * goes".
 */
export function planWal(
  wal: WalObject[],
  startFile: string,
  opts: { when: Date | null; segSize?: number; lateMs?: number },
): { fetch: string[]; later: string[]; end: string } | { error: string } {
  const { run, hole } = walRun(wal, startFile, opts.segSize);
  if (!run.length) return { error: `the WAL archive has no ${startFile}, the first segment the base backup needs` };
  const end = run.at(-1)!.ModTime;
  if (!opts.when) {
    if (hole) return { error: `the WAL archive is missing segments (${hole}): its newest state cannot be reached` };
    return { fetch: run.map((o) => o.name), later: [], end };
  }
  const when = opts.when;
  // It went on as another server's copy, and the first base there came later:
  // waiting does not help, the archive never reaches this moment.
  const tli = parseSegment(startFile)!.tli;
  const wentOn = wal.some((o) => (parseSegment(o.name)?.tli ?? 0) > tli);
  if (new Date(end) < when)
    return {
      error: hole
        ? `the WAL archive is missing segments (${hole}): ${when.toISOString()} cannot be reached`
        : wentOn
          ? `${when.toISOString()} cannot be reached: the project had just switched servers, and the first full copy there was not complete yet; choose a moment up to ${end}, or a later one`
          : `the WAL archive does not reach ${when.toISOString()} yet (newest segment uploaded ${end}): choose an earlier moment, wait a few minutes, or restore the newest archived state`,
    };
  const limit = when.getTime() + (opts.lateMs ?? 15 * 60_000);
  let cut = run.findIndex((o) => new Date(o.ModTime).getTime() > limit);
  if (cut < 0) cut = run.length;
  // At least one segment past the moment is fetched at once.
  cut = Math.max(cut, run.findIndex((o) => new Date(o.ModTime) >= when) + 1);
  return { fetch: run.slice(0, cut).map((o) => o.name), later: run.slice(cut).map((o) => o.name), end };
}

/**
 * The recoverable stretch of one generation: from the end of its oldest
 * base backup to the newest segment (by upload time) of the unbroken run
 * after its newest base.
 */
export function windowOf(
  wal: WalObject[],
  oldest: { finishedAt?: string } | null,
  newest: { startFile?: string; finishedAt?: string; walSegSize?: number } | null,
): { from: string | null; to: string | null } {
  const from = oldest?.finishedAt ?? null;
  if (!newest?.startFile) return { from, to: null };
  const { run } = walRun(wal, newest.startFile, newest.walSegSize ?? DEFAULT_SEG_SIZE);
  return { from, to: run.at(-1)?.ModTime ?? null };
}

// ---------------- WAL header ----------------

/**
 * The identity in the long page header at the start of every WAL segment:
 * xlp_info (offset 2; XLP_LONG_HEADER = 0x0002), xlp_tli (4), xlp_sysid
 * (24, 8 bytes), xlp_seg_size (32). Native byte order (the database runs on
 * this machine). null when the bytes are not a WAL segment's first page.
 */
export function walHeader(
  buf: Buffer,
  littleEndian = true,
): { systemId: string; timeline: number; segSize: number } | null {
  if (buf.length < 40) return null;
  const u16 = (o: number) => (littleEndian ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o: number) => (littleEndian ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (!(u16(2) & 0x0002)) return null;
  const sysid = littleEndian ? buf.readBigUInt64LE(24) : buf.readBigUInt64BE(24);
  return { systemId: sysid.toString(), timeline: u32(4), segSize: u32(32) };
}
