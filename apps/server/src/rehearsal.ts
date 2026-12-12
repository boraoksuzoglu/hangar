// Rehearsal mode: a copy of Hangar restored to practice a recovery
// (`./hangar restore-all --rehearsal`, or HANGAR_REHEARSAL=1). The agent's
// install step sets it in the restored registry before the core first
// starts, so nothing runs before it. Until an admin ends it in the panel the
// copy does not act on the world the live Hangar shares with it:
//   - no notifications (notify.ts),
//   - no scheduled backups into the shared bucket (backups.ts),
//   - no Cloudflare DNS changes (dns.ts),
//   - no uptime checks of the live addresses and no app cron jobs (uptime.ts, jobs.ts),
//   - no update checks (maintenance.ts, appupdates.ts).
// Kept in the registry (kv "rehearsal"), so it survives restarts.

import { audit, kvDelete, kvGet, type User } from './db.ts';
import { log } from '../../agent/src/log.ts';

export type Rehearsal = { since: string | null };

export function rehearsal(): Rehearsal | null {
  let raw: string | undefined;
  try {
    raw = kvGet('rehearsal');
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { since?: unknown };
    return { since: typeof v.since === 'string' ? v.since : null };
  } catch {
    // Unreadable: still a rehearsal (the safe side).
    return { since: null };
  }
}

export const inRehearsal = () => rehearsal() !== null;

/** Logs once per kind that something was held back. */
const told = new Set<string>();
export function heldBack(kind: string) {
  if (told.has(kind)) return;
  told.add(kind);
  log.info('rehearsal', `rehearsal mode: ${kind} stay off until rehearsal mode is ended in the panel`);
}

export function endRehearsal(user: User) {
  const r = rehearsal();
  if (!r) return { ended: false };
  kvDelete('rehearsal');
  told.clear();
  audit(user.id, 'hangar.rehearsal_end', '', r.since ? `since ${r.since}` : '');
  log.info('rehearsal', 'rehearsal mode ended: notifications, scheduled backups, DNS changes and checks are on');
  return { ended: true };
}
