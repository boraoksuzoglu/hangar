// Moving a service, with the apps that use it.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { audit, db, type User } from '../../lib/db.ts';
import { config } from '../../lib/config.ts';
import { HttpError } from '../../lib/errors.ts';
import { allocatePort, syncProxy } from '../../supabase/projects.ts';
import * as A from '../../apps/apps.ts';
import * as S from '../../services/services.ts';
import { foldersFree } from '../../apps/folders.ts';
import * as nodes from '../nodes.ts';
import * as quota from '../../users/quotas.ts';
import * as J from '../../apps/jobs.ts';
import { holdPorts } from '../port-reservations.ts';
import { writeMove } from '../move-journal.ts';
import { log } from '../../../../agent/src/lib/log.ts';
import { parseEnv } from '../../../../agent/src/supabase/project-env.ts';
import {
  target,
  label,
  destination,
  busyForMove,
  once,
  begin,
  markOriginal,
  end,
  removeLeftover,
  step,
  createOnTarget,
  atomically,
  startAgain,
  dropCreated,
  same,
} from './common.ts';
import { checkAppMove, startAppMove } from './app.ts';
import { addressFollowed } from './kept.ts';

export async function copySource(slug: string, from: number | null, to: number | null) {
  const r = await nodes.agentOn<{ file: string }>(from, 'POST', `/apps/${slug}/source/archive`, {}, 10 * 60_000);
  // The archive goes through the panel's data dir; a joined target downloads it from there.
  let name = r.file;
  if (!nodes.isHere(from)) {
    const { data } = await nodes.agentOn<{ data: string }>(from, 'POST', '/files/take', { name: r.file }, 10 * 60_000);
    name = `uploads/move-${randomBytes(6).toString('hex')}.tgz`;
    fs.mkdirSync(path.join(config.dataDir, 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(config.dataDir, name), Buffer.from(data, 'base64'), { mode: 0o644 });
  }
  try {
    await nodes.agentOn(to, 'PUT', `/apps/${slug}/source/archive`, { file: name }, 15 * 60_000);
  } finally {
    fs.rmSync(path.join(config.dataDir, name), { force: true });
  }
}

// The deploy's end, however long it takes (its own steps have time limits:
// the build 45 minutes, the proxy's confirmation 3). Giving up earlier would
// put the app back while the deploy could still switch it to the target.
export async function waitDeploy(id: number) {
  for (;;) {
    const r = db.prepare('SELECT status FROM deployments WHERE id = ?').get(id) as { status: string } | undefined;
    if (!r || !['waiting', 'queued', 'building'].includes(r.status)) return r?.status ?? 'gone';
    await new Promise((ok) => setTimeout(ok, 1_000));
  }
}

// ---------------- services ----------------

// A service's .env holds its passwords and keys (the database password its
// apps use, Plausible's and Umami's keys that encrypt their data). The copy
// on the target starts with the same ones; only its port and address are
// the target's own.
async function serviceEnv(server: number | null, slug: string): Promise<string | null> {
  const r = await nodes.agentOn<{ services?: Record<string, string> }>(
    server,
    'POST',
    '/backup/env-files',
    { services: [slug] },
    60_000,
  );
  return r.services?.[slug] ?? null;
}

/** Names whose values must be the same on the target (its template's secrets, anything named like one). */
export function changedSecrets(before: string, after: string, templateSecrets: string[] = []): string[] {
  const a = parseEnv(before);
  const b = parseEnv(after);
  const names = new Set([
    ...templateSecrets,
    ...[...a.keys()].filter((k) => /PASSWORD|PASSWD|SECRET|TOKEN|_KEY(_|$)|VAULT/.test(k)),
  ]);
  return [...names].filter((k) => a.has(k) && b.get(k) !== a.get(k)).sort();
}

export function identityOf(input: { identity?: unknown }) {
  if (typeof input.identity !== 'string' || !input.identity.includes('AGE-SECRET-KEY-1'))
    throw new HttpError(400, 'MOVE_BACKUP_KEY_REQUIRED');
  return input.identity;
}

export async function backupsOn() {
  const { backupStatus } = await import('../../backups/backups.ts');
  if (!(await backupStatus()).configured) throw new HttpError(409, 'MOVE_BACKUPS_REQUIRED');
}

export const appsUsing = (service: string) =>
  (db.prepare('SELECT * FROM apps').all() as A.App[]).filter((a) => A.linkedServices(a).includes(service));

export async function moveService(user: User, s: S.Service, input: { server?: unknown; identity?: unknown }) {
  S.notInFailover(s);
  const to = target(input.server, s.server_id ?? null);
  const from = s.server_id ?? null;
  await quota.enforce(user, s.owner_id, { kind: 'service', slug: s.slug, server: to });
  const identity = identityOf(input);
  await backupsOn();
  if (s.status !== 'running') throw new HttpError(409, 'MOVE_SERVICE_NOT_RUNNING');
  // Writers outside Hangar cannot be stopped for the backup.
  if (s.public) throw new HttpError(409, 'MOVE_SERVICE_PUBLIC');
  const t = (await S.templates()).find((x) => x.id === s.template);
  if (!t) throw new HttpError(400, 'UNKNOWN_SERVICE_TYPE');
  const apps = appsUsing(s.slug);
  // Every app that follows must be able to (its other services, its project,
  // the catch-all, its owner's servers): checked before anything changes.
  for (const a of apps) await checkAppMove(user, a, to, identity, s.slug);
  const env = await serviceEnv(from, s.slug);
  if (!env) throw new HttpError(409, 'MOVE_SERVICE_ENV_MISSING', { server: label(from) });
  const left = await destination('service', s.slug, to);
  // The checks above awaited: read it again, with no await from here to the
  // journal record (the fence), so the move starts from what is true now.
  admitService(s, apps);
  // Nothing of its apps may be writing outside the freeze: no deploy under
  // way, no cron job running. From here on (no await in between) their
  // deploys, jobs, starts and stops are held until the move is over.
  for (const a of apps) {
    busyForMove(a);
    foldersFree(a);
  }
  const once_ = once(`service:${s.slug}`);
  const holds = apps.map((a) => A.holdForMove(a.id));
  const done = () => {
    for (const release of holds) release();
    once_();
  };
  // The journal record is also the fence: from here on nothing else starts,
  // stops or changes the service (services.ts busy), in any process.
  const r = begin('service', s.slug, from, to, { ports: { a: s.port, b: null } });
  try {
    await markOriginal(r);
  } catch (e) {
    end(r, 'failed', (e as Error).message);
    done();
    throw e;
  }
  audit(user.id, 'service.move', s.slug, `${label(from)} → ${label(to)}`);
  S.setStatus(s.id, 'restoring', `Moving to ${label(to)}…`);
  void (async () => {
    try {
      await removeLeftover('service', s.slug, to, left);
      // Same size and settings on the target (services made before sizes:
      // the preset that fits their memory limit).
      const cur = await S.sizeOf(s).catch(() => ({ size: null, mode: null, memory: null }));
      // Write freeze: its apps stop (they start again on the target), then
      // the backup stops the service's own writers before its snapshot.
      step(r, 'freeze');
      for (const a of apps) {
        const fresh = A.getApp(a.slug);
        if (!fresh || A.liveSite(fresh).static) continue;
        if (fresh.status === 'live') {
          await A.appAction(user, fresh, 'stop', { move: true });
          step(r, 'freeze', { stoppedApps: [...r.stoppedApps, a.slug] });
        }
        // Its workers too, and no cron job may be running on its server: one
        // that does not stop ends the move (it might still write).
        if (fresh.live_deployment_id) await J.stopWorkers(fresh);
      }
      for (const a of apps) {
        const jobs = J.runningJobsOf(a);
        if (jobs.length) throw new Error(`a cron job of ${a.slug} is still running (${jobs.join(', ')})`);
      }
      step(r, 'backup', { sourceStopped: true });
      const b = await S.backupService(s.slug, 'manual', user.id, { freeze: true, move: r.id });
      if (b.status !== 'ok' || !b.prefix) throw new Error(`Backup failed: ${b.message}`);
      // The rest of it stops; a stop that fails ends the move (it might still take writes).
      step(r, 'stop-source');
      await nodes.agentOn(from, 'POST', `/services/${s.slug}/actions/stop`, undefined, 10 * 60_000);
      const port = await allocatePort([], to);
      const memory = cur.memory ?? t.memory;
      const size = cur.size ?? undefined;
      const mode = cur.mode ?? undefined;
      step(r, 'create');
      // Its .env goes to the target first; the agent creates the copy from it.
      const put = await nodes.agentOn<{ services?: Record<string, string> }>(
        to,
        'PUT',
        '/restore/env-files',
        { services: { [s.slug]: env } },
        60_000,
      );
      if (put.services?.[s.slug] !== 'staged') throw new Error(`its .env could not be put on ${label(to)}`);
      await createOnTarget(r, (receipt) =>
        nodes.agentOn(
          to,
          'POST',
          `/services/${s.slug}`,
          {
            template: t.id,
            port,
            memory,
            size,
            mode,
            ...(s.cpus ? { cpus: String(s.cpus) } : {}),
            url: s.domain ? `https://${s.domain}` : `http://127.0.0.1:${port}`,
            restoreEnv: true,
            receipt,
          },
          30 * 60_000,
        ),
      );
      // The same passwords and keys there, or the move stops (the original is kept).
      const changed = changedSecrets(env, (await serviceEnv(to, s.slug)) ?? '', Object.keys(t.secrets ?? {}));
      if (changed.length)
        throw new Error(
          `the copy on ${label(to)} did not keep its passwords and keys (${changed.join(', ')}); update Hangar on that server`,
        );
      step(r, 'restore');
      await nodes.agentOn(to, 'POST', `/services/${s.slug}/restore`, { source: b.prefix, identity }, 6 * 3600_000);
      // The switch: registry, the original's port held for it, journal.
      atomically(() => {
        db.prepare('UPDATE services SET server_id = ?, port = ? WHERE id = ?').run(to, port, s.id);
        holdPorts(db, [s.port]);
        // A web front's address must follow before the original can go:
        // recorded with the switch, cleared once confirmed (restart-safe).
        Object.assign(r, { phase: 'switch', switched: true, waitingProxy: !!s.domain });
        writeMove(db, r);
      }, r);
      S.setStatus(s.id, 'running', `Moved ${label(from)} → ${label(to)}.`);
      // Only a service with an address (a web front) depends on the proxy.
      const proxy = s.domain
        ? await addressFollowed(s.domain, from, to)
        : await syncProxy().then(
            () => null,
            (e) => {
              log.error('move', `move ${s.slug}: proxy: ${(e as Error).message}`);
              return null;
            },
          );
      // Its apps follow (they reach it over a Docker network on the same server).
      step(r, 'apps', proxy ? {} : { waitingProxy: false });
      const failed: string[] = [];
      const behind: string[] = [];
      for (const a of apps) {
        try {
          const m = await startAppMove(user, A.getApp(a.slug)!, to, { parent: r.id, identity });
          const status = await m.finished;
          if (status !== 'live') throw new Error(`its deploy on ${label(to)} ended ${status}`);
        } catch (e) {
          failed.push(`${a.slug}: ${(e as Error).message}`);
          behind.push(a.slug);
          // It stays on the old server without its service: stopped, as the freeze left it.
          if (r.stoppedApps.includes(a.slug))
            db.prepare(`UPDATE apps SET status = 'stopped' WHERE slug = ?`).run(a.slug);
          log.error('move', `move ${a.slug}: ${(e as Error).message}`);
        }
      }
      step(r, 'cleanup');
      // The original stays (stopped) in every case: an admin removes it once
      // nothing depends on it any more (removeKept), or starts it again.
      if (failed.length || proxy) {
        step(r, 'cleanup', { waitingApps: behind, waitingProxy: !!proxy });
        const apps = failed.length
          ? `these apps did not follow and are stopped on ${label(from)}: ${failed.join('; ')}. Move them to ${label(to)}.`
          : '';
        const address = proxy ? `its address did not follow yet: ${proxy}.` : '';
        const text =
          `Moved ${label(from)} → ${label(to)}, but ${apps || address}` +
          (apps && address ? ` Also, ${address}` : '') +
          ` The original of the service is kept on ${label(from)}, stopped; it can be removed once ${apps && address ? 'both are' : 'that is'} sorted out.`;
        S.setStatus(s.id, 'running', text);
        end(r, 'failed', text);
      } else {
        const text = `Moved ${label(from)} → ${label(to)}. The original is kept on ${label(from)}, stopped, until you remove it.`;
        S.setStatus(s.id, 'running', text);
        end(r, 'done', text);
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (r.switched) {
        // Only the steps after the switch get here: it runs on the target.
        end(r, 'failed', msg);
        return;
      }
      // The original is still there: start it and its apps again.
      const started = await startAgain(r, `/services/${s.slug}/actions/start`);
      const notStarted: string[] = [];
      for (const slug of r.stoppedApps) {
        const a = A.getApp(slug);
        if (!a) continue;
        await A.appAction(user, a, 'start', { move: true }).catch((err) => {
          notStarted.push(slug);
          log.error('move', `move ${s.slug}: starting ${slug} again: ${(err as Error).message}`);
        });
      }
      await dropCreated(r, 'service');
      const extra = notStarted.length ? ` Start these apps again: ${notStarted.join(', ')}.` : '';
      if (started) S.setStatus(s.id, 'running', `The move failed; the service stayed where it was: ${msg}${extra}`);
      else
        S.setStatus(
          s.id,
          'error',
          `The move failed and the service did not start again on ${label(from)}: start it there. ${msg}${extra}`,
        );
      // Left out of the proxy while it was "restoring" (domains/proxy-sites.ts syncProxy).
      await syncProxy().catch(() => {});
      end(r, 'failed', msg);
    } finally {
      done();
    }
  })();
  return { from: label(from), to: label(to), apps: apps.map((a) => a.slug) };
}

/**
 * A service move's admission, read again right before its fence: still
 * where it was, running, private, no other operation on it, and the same
 * apps using it (the ones its checks approved and the freeze will stop).
 */
function admitService(s: S.Service, apps: A.App[]) {
  const now = S.getService(s.slug);
  if (!now || !same(now.server_id, s.server_id)) throw new HttpError(409, 'MOVE_CHANGED_MEANWHILE');
  if (S.serviceBusy(s.slug)) throw new HttpError(409, 'SERVICE_BUSY');
  if (now.status !== 'running') throw new HttpError(409, 'MOVE_SERVICE_NOT_RUNNING');
  if (now.public) throw new HttpError(409, 'MOVE_SERVICE_PUBLIC');
  const users = appsUsing(s.slug);
  const was = apps.map((a) => `${a.slug}@${a.server_id ?? ''}`).sort();
  const is = users.map((a) => `${a.slug}@${a.server_id ?? ''}`).sort();
  if (was.join() !== is.join()) throw new HttpError(409, 'MOVE_CHANGED_MEANWHILE');
}
