// Moving an app to another server.

import { audit, db, type User } from '../../lib/db.ts';
import { HttpError } from '../../lib/errors.ts';
import { allocatePort, syncProxy, getProject } from '../../supabase/projects.ts';
import * as A from '../../apps/apps.ts';
import * as S from '../../services/services.ts';
import { backupFolders, foldersFree, foldersOf, foldersWithData, MAX_FOLDERS } from '../../apps/folders.ts';
import * as nodes from '../nodes.ts';
import { notProtected } from '../failover.ts';
import * as quota from '../../users/quotas.ts';
import * as J from '../../apps/jobs.ts';
import { holdPorts, releasePorts } from '../port-reservations.ts';
import { leftoverOf, noteAppMove, writeMove, type MoveRecord } from '../move-journal.ts';
import { log } from '../../../../agent/src/lib/log.ts';
import {
  keptThere,
  label,
  target,
  moving,
  same,
  busyForMove,
  step,
  once,
  atomically,
  begin,
  removeLeftover,
  markOriginal,
  createOnTarget,
  end,
  dropCreated,
} from './common.ts';
import { identityOf, backupsOn, copySource, waitDeploy } from './service.ts';
import { addressFollowed, settleMoves } from './kept.ts';

// ---------------- apps ----------------

/** What the registry says against a move of the app to `to`. `withService`: a service it uses that moves along. */
function appMoveRules(a: A.App, to: number | null, withService?: string) {
  // Not started against a project or service disaster recovery did not bring
  // back (or one being restored): the move's deploy would start it there.
  const held = A.recoveryBlockers(a);
  // Nor without the data of its own folders: it would start with empty ones there.
  if (a.folders_hold && a.folders !== '[]') held.push('its persistent folders');
  if (held.length) throw new HttpError(409, 'APP_RECOVERY_INCOMPLETE', { what: held.join(', ') });
  foldersFree(a);
  // An original an earlier move keeps there, or an unfinished copy Hangar cannot prove is its own.
  keptThere('app', a.slug, to);
  const left = leftoverOf(db, 'app', a.slug, to);
  if (left && !left.receipts) throw new HttpError(409, 'MOVE_DESTINATION_EXISTS', { slug: a.slug, server: label(to) });
  // Linked services have to be there already (or move them: they take their apps along).
  for (const slug of JSON.parse(a.services || '[]') as string[]) {
    if (slug === withService) continue;
    const s = S.getService(slug);
    if (!s || (s.server_id ?? null) === to) continue;
    const server = label(s.server_id ?? null);
    if (withService) throw new HttpError(400, 'MOVE_APP_DEPENDENCY_ELSEWHERE', { app: a.slug, service: slug, server });
    throw new HttpError(400, 'MOVE_APP_SERVICE_ELSEWHERE', { service: slug, server });
  }
  if (to && a.supabase_project) {
    const p = getProject(a.supabase_project);
    if (p && !p.domain && (p.server_id ?? null) !== to) throw new HttpError(400, 'MOVE_APP_PROJECT_NO_DOMAIN');
  }
  // A catch-all app needs a target server without one.
  catchAllFree(a, to);
}

/** Refuses a move of the app to `to`. Returns whether data of persistent folders has to travel. */
export async function checkAppMove(user: User, a: A.App, to: number | null, identity: unknown, withService?: string) {
  appMoveRules(a, to, withService);
  // Only to servers the owner may use (their quota).
  await quota.enforce(user, a.owner_id, { kind: 'app', slug: a.slug, server: to });
  if (!(await foldersWithData(a)).length) return false;
  identityOf({ identity });
  await backupsOn();
  await nodes.agentOn(to, 'GET', `/apps/${a.slug}/folders`, undefined, 60_000).catch((e) => {
    if ((e as { status?: number }).status !== 404) throw e;
    throw new HttpError(409, 'MOVE_TARGET_OUTDATED', { server: label(to) });
  });
  return true;
}

/** `deploymentId` null: its persistent folders move first, in the background; the deploy follows. */
export async function moveApp(user: User, a: A.App, input: { server?: unknown; identity?: unknown }) {
  notProtected(a.slug);
  const to = target(input.server, a.server_id ?? null);
  const from = a.server_id ?? null;
  if (moving.has(`app:${a.slug}`)) throw new HttpError(409, 'MOVE_IN_PROGRESS');
  const keeps = await checkAppMove(user, a, to, input.identity);
  // The checks above awaited: read it again. No await from here to the
  // journal record (startAppMove), so what is refused is told now.
  const now = A.getApp(a.slug);
  if (!now || !same(now.server_id, from)) throw new HttpError(409, 'MOVE_CHANGED_MEANWHILE');
  if (moving.has(`app:${a.slug}`)) throw new HttpError(409, 'MOVE_IN_PROGRESS');
  appMoveRules(now, to);
  if (!keeps) {
    const m = await startAppMove(user, now, to);
    return { deploymentId: m.deploymentId, from: label(from), to: label(to) };
  }
  if (A.heldForMove(now)) throw new HttpError(409, 'APP_MOVING');
  busyForMove(now);
  void startAppMove(user, now, to, { identity: identityOf(input) }).then(
    (m) => m.finished.catch((e) => log.error('move', `move ${a.slug}: ${(e as Error).message}`)),
    (e) => log.error('move', `move ${a.slug}: ${(e as Error).message}`),
  );
  return { deploymentId: null, from: label(from), to: label(to) };
}

/**
 * The data of the app's persistent folders to the target: the app stops, so
 * nothing written after the backup is lost, and a fresh backup is restored
 * there. Its deploy on the target then finds the folders in place.
 */
async function bringFolders(user: User, a: A.App, r: MoveRecord, identity: string | undefined) {
  if (!(await foldersWithData(a)).length) return;
  // Data that came into being after the checks.
  if (!identity) throw new HttpError(400, 'MOVE_BACKUP_KEY_REQUIRED');
  const running = a.status === 'live' && !A.liveSite(a).static;
  // Recorded first: a restart in between must not leave it reading as running.
  // (A static site goes on serving: nothing of it writes to the folders.)
  step(r, 'freeze', { sourceStopped: running || a.status === 'stopped', stoppedApps: running ? [a.slug] : [] });
  if (running) await A.appAction(user, a, 'stop', { move: true });
  if (a.live_deployment_id) await J.stopWorkers(a);
  const jobs = J.runningJobsOf(a);
  if (jobs.length) throw new Error(`a cron job is still running (${jobs.join(', ')})`);
  step(r, 'backup');
  // Read once nothing writes any more: all of it has to travel.
  const data = await foldersWithData(a);
  const b = await backupFolders(a, 'manual', user.id, { move: true });
  if (b?.status !== 'ok' || !b.prefix) throw new Error(`the backup of its persistent folders failed: ${b?.message}`);
  step(r, 'restore');
  // Folders taken off the list keep their data until it is deleted, so they
  // travel too, except one inside (or around) a folder in use: both cannot be
  // mounted. That one, and any past the limit, stays with the original and in
  // the backup.
  const listed = foldersOf(a);
  const rank = (f: { path: string; used: boolean }) => (listed.includes(f.path) ? 0 : f.used ? 1 : 2);
  const folders: string[] = [];
  for (const { path: p } of [...data].sort((x, y) => rank(x) - rank(y)))
    if (folders.length < MAX_FOLDERS && !folders.some((x) => x.startsWith(`${p}/`) || p.startsWith(`${x}/`)))
      folders.push(p);
  const res = await nodes.agentOn<{ left?: string[] }>(
    r.to,
    'POST',
    `/apps/${a.slug}/folders/restore`,
    { source: b.prefix, identity, folders },
    6 * 3600_000,
  );
  if (res.left?.length) throw new Error(`the backup lacks ${res.left.join(', ')}`);
}

/** After a move that gave up: the app runs again where it was, if the move stopped it. Returns what went wrong. */
async function startStopped(user: User, r: MoveRecord): Promise<string> {
  // A failed deploy leaves "live" (its last version), but it is stopped.
  if (r.sourceStopped)
    db.prepare(`UPDATE apps SET status = 'stopped' WHERE slug = ? AND live_deployment_id IS NOT NULL`).run(r.slug);
  if (!r.stoppedApps.includes(r.slug)) return '';
  try {
    await A.appAction(user, A.getApp(r.slug)!, 'start', { move: true });
    step(r, r.phase, { sourceStopped: false, stoppedApps: [] });
    return '';
  } catch (e) {
    log.error('move', `move ${r.slug}: starting it again: ${(e as Error).message}`);
    return ` It did not start again there (${(e as Error).message}): start it.`;
  }
}

const containerOf = (deployment: number | null | undefined) =>
  deployment
    ? ((
        db.prepare('SELECT container FROM deployments WHERE id = ?').get(deployment) as
          { container: string | null } | undefined
      )?.container ?? null)
    : null;

/** Stops an app's live container and its workers on that server (throws when it cannot). */
export async function stopAppOn(server: number | null, slug: string, deployment: number | null | undefined) {
  const c = containerOf(deployment);
  if (c) await nodes.agentOn(server, 'POST', `/apps/${slug}/containers/${c}/stop`);
  await nodes.agentOn(server, 'PUT', `/apps/${slug}/workers`, { workers: [] }, 10 * 60_000);
}

/** The original of an app move stops on its old server once nothing is routed to it any more (it is kept). */
async function stopOriginalApp(r: MoveRecord) {
  try {
    await stopAppOn(r.from, r.slug, r.prev?.deployment);
    step(r, r.phase, { sourceStopped: true });
  } catch (e) {
    log.error('move', `move ${r.slug}: stopping the original on ${r.fromName}: ${(e as Error).message}`);
  }
}

// The move itself. `finished` resolves with the deploy's outcome once the
// app runs on the target (its original stopped and kept) or is back where it
// was. `parent`: the service move it is part of. `identity`: for the backup
// of its persistent folders.
export async function startAppMove(
  user: User,
  a: A.App,
  to: number | null,
  { parent, identity }: { parent?: string; identity?: string } = {},
) {
  const from = a.server_id ?? null;
  const once_ = once(`app:${a.slug}`);
  // No other deploy of the app until the move is over (apps/deploys.ts holdForMove).
  const release = A.holdForMove(a.id);
  const done = () => {
    release();
    once_();
  };
  const oldPorts = [a.port_a, a.port_b];
  let r: MoveRecord | null = null;
  // Back on its server with its own ports (held for it while it was away).
  const back = (rec: MoveRecord) =>
    atomically(() => {
      db.prepare('UPDATE apps SET server_id = ?, port_a = ?, port_b = ? WHERE id = ?').run(
        from,
        a.port_a,
        a.port_b,
        a.id,
      );
      followRouteHosts(a.id, from);
      releasePorts(db, oldPorts);
      rec.switched = false;
      writeMove(db, rec);
    }, rec);
  try {
    r = begin('app', a.slug, from, to, {
      ports: { a: a.port_a, b: a.port_b },
      prev: { deployment: a.live_deployment_id, active: a.active_port },
      ...(parent ? { parent } : {}),
    });
    const rec = r;
    // An unfinished copy an earlier move left there goes first; anything
    // else of that name there is refused (the agent: the app's folder must be new).
    await removeLeftover('app', a.slug, to, leftoverOf(db, 'app', a.slug, to) ?? null);
    await markOriginal(rec);
    // Env and source to the target first (both servers are reachable now).
    const { values } = await nodes.agentOn<{ values: Record<string, string> }>(from, 'GET', `/apps/${a.slug}/env`);
    await createOnTarget(rec, (receipt) =>
      nodes.agentOn(to, 'PUT', `/apps/${a.slug}/env`, { values, receipt }).catch((e) => {
        if ((e as { status?: number }).status === 409)
          throw new HttpError(409, 'MOVE_DESTINATION_EXISTS', { slug: a.slug, server: label(to) });
        throw e;
      }),
    );
    if (!a.repo_url) await copySource(a.slug, from, to);
    await bringFolders(user, a, rec, identity);
    const portA = await allocatePort([], to);
    const portB = await allocatePort([portA], to);
    // The switch: the registry, the old ports held for the original, and the
    // journal, in one transaction (no other resource can take the old ports
    // while it is kept, and a rollback finds them free).
    atomically(() => {
      db.prepare('UPDATE apps SET server_id = ?, port_a = ?, port_b = ? WHERE id = ?').run(to, portA, portB, a.id);
      followRouteHosts(a.id, to);
      holdPorts(db, oldPorts);
      // An app with an address keeps its original serving until the old
      // server's proxy lets go of it: that wait is recorded with the switch
      // and cleared only once the original stopped, so a restart in between
      // leaves it to settleMoves (which stops it then).
      Object.assign(rec, { phase: 'deploy', switched: true, waitingProxy: !!a.domain });
      writeMove(db, rec);
    }, rec);
    audit(user.id, 'app.move', a.slug, `${label(from)} → ${label(to)}`);
    const d = A.enqueueDeploy(A.getApp(a.slug)!, 'manual', user.id, undefined, { skipQuota: true, move: true });
    step(rec, 'deploy', { deploymentId: d.id });
    // When the new copy is live, the old one stops (it is kept); if it fails, back.
    const finished = (async () => {
      let settle = false;
      try {
        const status = await waitDeploy(d.id);
        if (status === 'live') {
          step(rec, 'cleanup');
          // Its workers run on the target now: the old ones stop at once.
          await nodes
            .agentOn(from, 'PUT', `/apps/${a.slug}/workers`, { workers: [] }, 10 * 60_000)
            .catch((e) => log.error('move', `move ${a.slug}: old workers: ${(e as Error).message}`));
          // The deploy confirmed the address on the target; the old server's
          // proxy must have let go of it too before the old copy stops.
          const proxy = a.domain ? await addressFollowed(null, from, to) : null;
          if (proxy) {
            step(rec, 'cleanup', { waitingProxy: true });
            end(
              rec,
              'done',
              rec.sourceStopped
                ? `Moved ${label(from)} → ${label(to)}, but its address did not follow yet: ${proxy}. The original is kept on ${label(from)}, stopped, until you remove it.`
                : `Moved ${label(from)} → ${label(to)}. The original on ${label(from)} keeps serving until the proxy there takes the change (${proxy}), then it stops; it is kept until you remove it.`,
            );
          } else {
            await stopOriginalApp(rec);
            if (rec.sourceStopped) step(rec, 'cleanup', { waitingProxy: false });
            end(
              rec,
              'done',
              `Moved ${label(from)} → ${label(to)}. The original is kept on ${label(from)}, stopped, until you remove it.`,
            );
          }
          settle = true;
        } else {
          back(rec);
          // Only its own copy, and only once no build runs there (the agent
          // refuses otherwise; the next move removes it).
          await dropCreated(rec, 'app');
          const down = await startStopped(user, rec);
          if (down) noteAppMove(db, a.slug, `Moving to ${label(to)} failed; the app stays on ${label(from)}.${down}`);
          await syncProxy().catch((e) => log.error('move', `move ${a.slug}: proxy: ${(e as Error).message}`));
          end(rec, 'failed', `deploy ${status}${down}`);
        }
        return status;
      } finally {
        done();
        // Once its own hold is released (settleMoves may stop a kept original).
        if (settle) await settleMoves().catch((e) => log.error('move', `settle: ${(e as Error).message}`));
      }
    })();
    return { deploymentId: d.id, from, finished };
  } catch (e) {
    if (r) {
      if (r.switched) back(r);
      await dropCreated(r, 'app');
      const text = `${(e as Error).message}${await startStopped(user, r)}`;
      // Nobody waits for the answer of a move with folders (moveApp).
      if (identity && !parent)
        noteAppMove(db, a.slug, `Moving to ${label(to)} failed; the app stays on ${label(from)}: ${text}`);
      end(r, 'failed', text);
    }
    done();
    throw e;
  }
}

// Path-only hosts whose routes are all this app's move with it.
export function followRouteHosts(appId: number, to: number | null) {
  db.prepare(
    'UPDATE route_hosts SET server_id = ? WHERE domain IN (SELECT domain FROM app_routes WHERE app_id = ?) AND domain NOT IN (SELECT domain FROM app_routes WHERE app_id != ?)',
  ).run(to, appId, appId);
}

function catchAllFree(a: A.App, to: number | null) {
  if (a.catch_all !== 1) return;
  const h = A.catchAllHolder(to, a.id);
  if (h) throw new HttpError(409, 'MOVE_APP_CATCH_ALL_TAKEN', { app: a.slug, holderName: h.name, holderSlug: h.slug });
}
