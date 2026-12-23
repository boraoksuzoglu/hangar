// Rehearsal mode: a copy of Hangar restored to practice a recovery
// (`./hangar restore-all --rehearsal`, or HANGAR_REHEARSAL=1). The agent's
// install step sets it in the restored registry before the core first
// starts, so nothing runs before it. Until an admin ends it in the panel the
// copy does not act on the world the live Hangar shares with it:
//   - no notifications (notify.ts),
//   - no scheduled backups into the shared bucket (backups.ts),
//   - no Cloudflare DNS changes (dns.ts),
//   - no uptime checks of the live addresses and no app cron jobs (uptime.ts, jobs.ts),
//   - no update checks (maintenance.ts, apps/base-images.ts),
//   - no scheduled backup verification or restore drills (verify.ts, drill.ts),
//   - no app is built or started, no worker runs: restored apps are held
//     (dr.ts) and deploys, starts and job runs are refused (apps.ts, jobs.ts);
//     ending rehearsal mode deploys the held apps.
// Restored Supabase projects and services do run; what they do on their own
// (scheduled SQL, Edge Functions, auth mail) is not held back: the docs say
// to rehearse on a machine whose outbound traffic is blocked.
// Kept in the registry (kv "rehearsal"), so it survives restarts.

import { audit, kvDelete, kvGet, type User } from '../lib/db.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { HttpError } from '../lib/errors.ts';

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

export async function endRehearsal(user: User) {
  const r = rehearsal();
  if (!r) return { ended: false };
  kvDelete('rehearsal');
  told.clear();
  audit(user.id, 'hangar.rehearsal_end', '', r.since ? `since ${r.since}` : '');
  log.info('rehearsal', 'rehearsal mode ended: notifications, scheduled backups, DNS changes and checks are on');
  // The apps it held are built and started now.
  const apps = await (await import('./dr.ts')).deployHeldApps();
  return { ended: true, apps };
}

/** Refuses to build or start an app in rehearsal mode. */
export function noAppsInRehearsal() {
  if (inRehearsal()) throw new HttpError(409, 'REHEARSAL_APPS_HELD');
}
