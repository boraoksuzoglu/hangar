// When a scheduled backup is due: pure helpers (no database), used by
// backups.ts runDue.
//
// A slot (the latest scheduled moment) is done once a backup of it
// succeeded. A failed attempt does not use up the slot: it is tried again
// after 15 minutes, then 30, 60… (at most every 4 hours) until one succeeds
// or the next slot comes. A "running" attempt older than 7 hours (the
// agent's limit is 6) was abandoned and counts as failed.

export type Freq = 'off' | 'daily' | '12h' | '6h';

export const RETRY_FIRST_MS = 15 * 60_000;
export const RETRY_MAX_MS = 4 * 3600_000;
export const STALE_RUNNING_MS = 7 * 3600_000;

// The latest scheduled moment at or before `now` for this frequency.
export function lastSlot(time: string, freq: Freq, now = new Date()): Date | null {
  if (freq === 'off') return null;
  const [h, m] = time.split(':').map(Number);
  const every = freq === 'daily' ? 24 : freq === '12h' ? 12 : 6;
  const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, m);
  let t = base;
  while (t > now.getTime()) t -= every * 3600_000;
  while (t + every * 3600_000 <= now.getTime()) t += every * 3600_000;
  return new Date(t);
}

export type Attempt = { status: string; started_at: string };

/** SQLite's datetime('now') text ("YYYY-MM-DD HH:MM:SS", UTC) <-> Date. */
export const sqlTime = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
const ms = (s: string) => new Date(s.replace(' ', 'T') + 'Z').getTime();

/** Due now? `attempts`: this item's backups started since the slot, newest first. */
export function isDue(attempts: Attempt[], now = Date.now()): boolean {
  if (attempts.some((a) => a.status === 'ok')) return false;
  if (attempts.some((a) => a.status === 'running' && now - ms(a.started_at) < STALE_RUNNING_MS)) return false;
  if (!attempts.length) return true;
  const wait = Math.min(RETRY_FIRST_MS * 2 ** (attempts.length - 1), RETRY_MAX_MS);
  return now - ms(attempts[0].started_at) >= wait;
}
