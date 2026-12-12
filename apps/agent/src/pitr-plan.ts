// Point-in-time recovery decisions (pitr.ts), pure: which base backup can
// reach a moment, and whether the WAL archive has holes.

export type Base = { prefix: string; startedAt: string };

/**
 * The newest base backup that FINISHED at or before `when` (Postgres can only
 * recover to a moment after the end of its base backup; one that started
 * before the moment but finished after it cannot reach it). `finishedOf`
 * reads a base's manifest; a base whose end is unknown is skipped.
 */
export async function pickBase(
  bases: Base[],
  when: Date,
  finishedOf: (b: Base) => Promise<string | null>,
): Promise<(Base & { finishedAt: string }) | null> {
  const candidates = bases
    .filter((b) => new Date(b.startedAt) <= when)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  for (const b of candidates) {
    const fin = await finishedOf(b).catch(() => null);
    if (fin && !Number.isNaN(Date.parse(fin)) && new Date(fin) <= when) return { ...b, finishedAt: fin };
  }
  return null;
}

const SEGMENT_RE = /^([0-9A-F]{8})([0-9A-F]{8})([0-9A-F]{8})$/;

/**
 * Missing WAL segments in a sorted list of WAL file names (timeline history
 * and backup files are ignored; a new timeline starts a new run). Within one
 * log file the segments must follow each other; the next log file must start
 * at segment 0. Returns "<last present> -> <next present>" for each hole.
 */
export function walGaps(names: string[]): string[] {
  const gaps: string[] = [];
  let prev: { tli: number; log: number; seg: number; name: string } | null = null;
  for (const name of names) {
    const m = SEGMENT_RE.exec(name);
    if (!m) continue;
    const cur = { tli: parseInt(m[1], 16), log: parseInt(m[2], 16), seg: parseInt(m[3], 16), name };
    if (prev && prev.tli === cur.tli) {
      const next = (cur.log === prev.log && cur.seg === prev.seg + 1) || (cur.log === prev.log + 1 && cur.seg === 0);
      if (!next) gaps.push(`${prev.name} -> ${cur.name}`);
    }
    prev = cur;
  }
  return gaps;
}
