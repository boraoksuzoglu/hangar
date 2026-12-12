// Moving an app, a service or a Supabase project to another server.
//
// - App: its env (and, for upload apps, its source) is copied to the target,
//   it is built and started there, then the domain follows (proxy + DNS) and
//   the old copy is removed. The old container keeps serving until the new
//   one is live; if the build fails the app stays where it was.
// - Service / Supabase project: writes stop first, then a fresh backup on the
//   old server is restored on the target (the backup is encrypted; restoring
//   needs the backup's private key, which Hangar never keeps), then the
//   address follows and the old copy is removed. So that nothing written
//   after the backup is lost, a project stops completely (its database runs
//   alone for the backup); a service's apps and its own web front (Umami…)
//   stop before its backup and the rest of it right after. A service open to
//   the internet is refused (clients outside Hangar cannot be stopped). Apps
//   that use a moved service move with it (they must share a server); the
//   move is refused up front if one of them could not follow.
//
// Every move is journalled (move-journal.ts): after a restart of the core a
// half-done move is reported with what to do, and a copy a move left on a
// server is the only kind of existing copy a later move may remove.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { audit, db, type Project, type User } from './db.ts';
import { config } from './config.ts';
import { HttpError } from './errors.ts';
import {
  allocatePort,
  publicUrl,
  setStatus as setProjectStatus,
  syncProxy,
  getProject,
  type ProxySync,
} from './projects.ts';
import * as A from './apps.ts';
import * as S from './services.ts';
import * as nodes from './nodes.ts';
import * as quota from './quotas.ts';
import * as J from './jobs.ts';
import { leftoverGone, leftoverOf, readMoves, writeMove, type MoveKind, type MoveRecord } from './move-journal.ts';
import { log } from '../../agent/src/log.ts';
import { parseEnv } from '../../agent/src/project-env.ts';

const label = (id: number | null) => nodes.serverName(id) ?? nodes.mainLabel();
const moving = new Set<string>();

function target(input: unknown, current: number | null) {
  const t = nodes.resolveServer(input);
  if ((t ?? null) === (current ?? null)) throw new HttpError(400, 'MOVE_SAME_SERVER');
  if (current && !nodes.isOnline(current))
    throw new HttpError(409, 'MOVE_SOURCE_SERVER_OFFLINE', { server: label(current) });
  return t;
}

function once(key: string) {
  if (moving.has(key)) throw new HttpError(409, 'MOVE_IN_PROGRESS');
  moving.add(key);
  return () => moving.delete(key);
}

// ---------------- journal ----------------

function begin(kind: MoveKind, slug: string, from: number | null, to: number | null, extra: Partial<MoveRecord> = {}) {
  const r: MoveRecord = {
    id: `${kind}-${slug}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
    kind,
    slug,
    from,
    to,
    fromName: label(from),
    toName: label(to),
    phase: 'checks',
    status: 'running',
    created: false,
    switched: false,
    sourceStopped: false,
    sourceDeleted: false,
    stoppedApps: [],
    receipts: true,
    startedAt: new Date().toISOString(),
    ...extra,
  };
  writeMove(db, r);
  return r;
}

function step(r: MoveRecord, phase: string, patch: Partial<MoveRecord> = {}) {
  Object.assign(r, { phase }, patch);
  writeMove(db, r);
}

function end(r: MoveRecord, status: 'done' | 'failed', message = '') {
  Object.assign(r, { status, message, finishedAt: new Date().toISOString() });
  if (status === 'done') r.phase = 'done';
  writeMove(db, r);
}

// ---------------- destination ----------------

/**
 * Nothing of this name may be on the target already, unless an earlier move
 * left it there (its journal record says so): that copy is removed first.
 * Anything else is refused before anything changes.
 */
async function destination(kind: 'service' | 'project', slug: string, to: number | null) {
  const st = await nodes.agentOn<{ exists?: boolean }>(to, 'GET', `/${kind}s/${slug}`, undefined, 60_000);
  if (st?.exists !== true) return null;
  const left = leftoverOf(db, kind, slug, to);
  if (left) return left;
  throw new HttpError(409, 'MOVE_DESTINATION_EXISTS', { slug, server: label(to) });
}

// What proves a copy is a move's own: the agent marks a folder it creates
// for a move with the move's id (agent receipts.ts) and removes it with that
// id only. Records from before receipts (no `receipts`) go without one.
const receiptFor = (r: MoveRecord) => (r.receipts ? { receipt: r.id } : {});

async function removeLeftover(kind: MoveKind, slug: string, to: number | null, left: MoveRecord | null) {
  if (!left) return;
  // The copy a move made there carries its receipt; an original it moved away from does not.
  const made = left.created && !left.switched && (left.to ?? null) === (to ?? null);
  await nodes.agentOn(
    to,
    'DELETE',
    `/${kind}s/${slug}`,
    { confirm: slug, ...(made ? receiptFor(left) : {}) },
    10 * 60_000,
  );
  leftoverGone(db, left, to);
  log.info('move', `move ${slug}: removed the copy an earlier move left on ${label(to)}`);
}

// The copy this move makes on the target. r.created is set before the
// request (the agent may make it even if the answer is lost); the agent
// marks it with the move's id, so only that copy can be removed in its
// name. A 409 from the agent means something else got there first.
async function createOnTarget<T>(r: MoveRecord, call: (receipt: string) => Promise<T>): Promise<T> {
  step(r, r.phase, { created: true });
  try {
    return await call(r.id);
  } catch (e) {
    if ((e as { status?: number }).status === 409) step(r, r.phase, { created: false });
    throw e;
  }
}

async function dropCreated(r: MoveRecord, kind: MoveKind) {
  if (!r.created) return;
  await nodes
    .agentOn(r.to, 'DELETE', `/${kind}s/${r.slug}`, { confirm: r.slug, ...receiptFor(r) }, 10 * 60_000)
    .then(() => step(r, r.phase, { created: false }))
    .catch((e) => log.error('move', `move ${r.slug}: removing the copy on ${r.toName}: ${(e as Error).message}`));
}

/** The source again after a move that gave up; false when it did not start. */
async function startAgain(r: MoveRecord, path: string) {
  return nodes
    .agentOn(r.from, 'POST', path, undefined, 10 * 60_000)
    .then(() => true)
    .catch((e) => {
      log.error('move', `move ${r.slug}: starting it again on ${r.fromName}: ${(e as Error).message}`);
      return false;
    });
}

// ---------------- apps ----------------

/** Refuses a move of the app to `to`. `withService`: a service it uses that moves along. */
async function checkAppMove(user: User, a: A.App, to: number | null, withService?: string) {
  // Only to servers the owner may use (their quota).
  await quota.enforce(user, a.owner_id, { kind: 'app', slug: a.slug, server: to });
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

export async function moveApp(user: User, a: A.App, input: { server?: unknown }) {
  const to = target(input.server, a.server_id ?? null);
  await checkAppMove(user, a, to);
  const m = await startAppMove(user, a, to);
  return { deploymentId: m.deploymentId, from: label(m.from), to: label(to) };
}

// The move itself. `finished` resolves with the deploy's outcome once the
// old copy is removed (live) or the app is back where it was.
async function startAppMove(user: User, a: A.App, to: number | null) {
  const from = a.server_id ?? null;
  const once_ = once(`app:${a.slug}`);
  // No other deploy of the app until the move is over (apps.ts holdForMove).
  const release = A.holdForMove(a.id);
  const done = () => {
    release();
    once_();
  };
  let r: MoveRecord | null = null;
  const back = () => {
    db.prepare('UPDATE apps SET server_id = ?, port_a = ?, port_b = ? WHERE id = ?').run(
      from,
      a.port_a,
      a.port_b,
      a.id,
    );
    followRouteHosts(a.id, from);
  };
  try {
    r = begin('app', a.slug, from, to, { ports: { a: a.port_a, b: a.port_b } });
    const rec = r;
    // A copy an earlier move left there goes first; anything else of that
    // name there is refused (the agent: the app's folder must be new).
    await removeLeftover('app', a.slug, to, leftoverOf(db, 'app', a.slug, to) ?? null);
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
    const portA = await allocatePort([], to);
    const portB = await allocatePort([portA], to);
    db.prepare('UPDATE apps SET server_id = ?, port_a = ?, port_b = ? WHERE id = ?').run(to, portA, portB, a.id);
    followRouteHosts(a.id, to);
    step(rec, 'deploy', { switched: true });
    audit(user.id, 'app.move', a.slug, `${label(from)} → ${label(to)}`);
    const d = A.enqueueDeploy(A.getApp(a.slug)!, 'manual', user.id, undefined, { skipQuota: true, move: true });
    step(rec, 'deploy', { deploymentId: d.id });
    // When the new copy is live, the old one goes; if it fails, back.
    const finished = (async () => {
      try {
        const status = await waitDeploy(d.id);
        if (status === 'live') {
          step(rec, 'cleanup');
          // The deploy confirmed the address on the target; the old server's
          // proxy must have let go of it too before the old copy goes.
          const proxy = a.domain ? await addressFollowed(null, from, to) : null;
          if (proxy) {
            step(rec, 'cleanup', { waitingProxy: true });
            end(rec, 'done', `The old copy on ${label(from)} is kept until the proxy there takes the change: ${proxy}`);
          } else {
            await nodes
              .agentOn(from, 'DELETE', `/apps/${a.slug}`)
              .then(() => step(rec, 'cleanup', { sourceDeleted: true }))
              .catch((e) => log.error('move', `move ${a.slug}: old copy: ${e.message}`));
            end(rec, 'done');
          }
          await settleMoves().catch((e) => log.error('move', `settle: ${(e as Error).message}`));
        } else {
          back();
          step(rec, rec.phase, { switched: false });
          // Only its own copy, and only once no build runs there (the agent
          // refuses otherwise; the next move removes it).
          await dropCreated(rec, 'app');
          await syncProxy().catch((e) => log.error('move', `move ${a.slug}: proxy: ${(e as Error).message}`));
          end(rec, 'failed', `deploy ${status}`);
        }
        return status;
      } finally {
        done();
      }
    })();
    return { deploymentId: d.id, from, finished };
  } catch (e) {
    if (r) {
      if (r.switched) {
        back();
        step(r, r.phase, { switched: false });
      }
      await dropCreated(r, 'app');
      end(r, 'failed', (e as Error).message);
    }
    done();
    throw e;
  }
}

// Path-only hosts whose routes are all this app's move with it.
function followRouteHosts(appId: number, to: number | null) {
  db.prepare(
    'UPDATE route_hosts SET server_id = ? WHERE domain IN (SELECT domain FROM app_routes WHERE app_id = ?) AND domain NOT IN (SELECT domain FROM app_routes WHERE app_id != ?)',
  ).run(to, appId, appId);
}

function catchAllFree(a: A.App, to: number | null) {
  if (a.catch_all !== 1) return;
  const h = A.catchAllHolder(to, a.id);
  if (h) throw new HttpError(409, 'MOVE_APP_CATCH_ALL_TAKEN', { app: a.slug, holderName: h.name, holderSlug: h.slug });
}

async function copySource(slug: string, from: number | null, to: number | null) {
  const r = await nodes.agentOn<{ file: string }>(from, 'POST', `/apps/${slug}/source/archive`, {}, 10 * 60_000);
  // The archive goes through the panel's data dir; a joined target downloads it from there.
  let name = r.file;
  if (from) {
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
async function waitDeploy(id: number) {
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

function identityOf(input: { identity?: unknown }) {
  if (typeof input.identity !== 'string' || !input.identity.includes('AGE-SECRET-KEY-1'))
    throw new HttpError(400, 'MOVE_BACKUP_KEY_REQUIRED');
  return input.identity;
}

async function backupsOn() {
  const { backupStatus } = await import('./backups.ts');
  if (!(await backupStatus()).configured) throw new HttpError(409, 'MOVE_BACKUPS_REQUIRED');
}

export async function moveService(user: User, s: S.Service, input: { server?: unknown; identity?: unknown }) {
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
  const apps = (db.prepare('SELECT * FROM apps').all() as A.App[]).filter((a) =>
    (JSON.parse(a.services || '[]') as string[]).includes(s.slug),
  );
  // Every app that follows must be able to (its other services, its project,
  // the catch-all, its owner's servers): checked before anything changes.
  for (const a of apps) await checkAppMove(user, a, to, s.slug);
  const env = await serviceEnv(from, s.slug);
  if (!env) throw new HttpError(409, 'MOVE_SERVICE_ENV_MISSING', { server: label(from) });
  const left = await destination('service', s.slug, to);
  // Nothing of its apps may be writing outside the freeze: no deploy under
  // way, no cron job running. From here on (no await in between) their
  // deploys, jobs, starts and stops are held until the move is over.
  for (const a of apps) busyForMove(a);
  const once_ = once(`service:${s.slug}`);
  const holds = apps.map((a) => A.holdForMove(a.id));
  const done = () => {
    for (const release of holds) release();
    once_();
  };
  const r = begin('service', s.slug, from, to);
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
      const b = await S.backupService(s.slug, 'manual', user.id, { freeze: true });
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
      db.prepare('UPDATE services SET server_id = ?, port = ? WHERE id = ?').run(to, port, s.id);
      step(r, 'switch', { switched: true });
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
      step(r, 'apps');
      const failed: string[] = [];
      const behind: string[] = [];
      for (const a of apps) {
        try {
          const m = await startAppMove(user, A.getApp(a.slug)!, to);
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
      if (failed.length || proxy) {
        // The original stays (stopped) until every app that uses it has
        // followed or is gone and the proxy serves its address on the
        // target (settleMoves), so nothing is lost if something has to be
        // sorted out by hand.
        step(r, 'cleanup', { waitingApps: behind, waitingProxy: !!proxy });
        const apps = failed.length
          ? `these apps did not follow and are stopped on ${label(from)}: ${failed.join('; ')}. Move them to ${label(to)}.`
          : '';
        const address = proxy ? `its address did not follow yet: ${proxy}.` : '';
        const text =
          `Moved ${label(from)} → ${label(to)}, but ${apps || address}` +
          (apps && address ? ` Also, ${address}` : '') +
          ` The old copy of the service on ${label(from)} is kept, stopped, until ${apps && address ? 'both are sorted out' : apps ? 'they have' : 'it does'}.`;
        S.setStatus(s.id, 'running', text);
        end(r, 'failed', text);
      } else {
        await nodes
          .agentOn(from, 'DELETE', `/services/${s.slug}`, { confirm: s.slug }, 10 * 60_000)
          .then(() => step(r, 'cleanup', { sourceDeleted: true }))
          .catch((e) => log.error('move', `move ${s.slug}: old copy: ${e.message}`));
        end(r, 'done');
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
      // Left out of the proxy while it was "restoring" (projects.ts syncProxy).
      await syncProxy().catch(() => {});
      end(r, 'failed', msg);
    } finally {
      done();
    }
  })();
  return { from: label(from), to: label(to), apps: apps.map((a) => a.slug) };
}

/** Refuses a service move while one of its apps is deploying or running a cron job. */
function busyForMove(a: A.App) {
  if (db.prepare(`SELECT 1 FROM deployments WHERE app_id = ? AND status IN ('queued', 'building')`).get(a.id))
    throw new HttpError(409, 'MOVE_APP_DEPLOYING', { app: a.slug });
  const jobs = J.runningJobsOf(a);
  if (jobs.length) throw new HttpError(409, 'MOVE_APP_JOB_RUNNING', { app: a.slug, job: jobs[0] });
}

/**
 * After a switch, the address follows: every server's proxy took its list
 * and the target serves the domain (the revision this sync sent). Null when
 * it did, else why not: the caller then keeps the original.
 */
async function addressFollowed(domain: string | null, from: number | null, to: number | null): Promise<string | null> {
  const since = Date.now();
  let sync: ProxySync;
  try {
    sync = await syncProxy();
  } catch (e) {
    return `the proxy sync failed (${(e as Error).message})`;
  }
  const down = sync.failed.find((f) => f.server === (from ?? null) || f.server === (to ?? null));
  if (down) return `the proxy on ${down.name} did not take the change (${down.message})`;
  if (!domain) return null;
  return A.confirmProxy(domain, since, sync, to).then(
    () => null,
    (e) => (e as Error).message,
  );
}

const DELETE_PATH: Record<MoveKind, (slug: string) => [string, Record<string, string>]> = {
  app: (slug) => [`/apps/${slug}`, {}],
  service: (slug) => [`/services/${slug}`, { confirm: slug }],
  project: (slug) => [`/projects/${slug}`, { confirm: slug }],
};

function domainOf(r: MoveRecord): string | null {
  if (r.kind === 'service') return S.getService(r.slug)?.domain ?? null;
  if (r.kind === 'project') return getProject(r.slug)?.domain ?? null;
  return null;
}

function placeOf(r: MoveRecord): number | null | undefined {
  if (r.kind === 'service') return S.getService(r.slug)?.server_id ?? null;
  if (r.kind === 'project') return getProject(r.slug)?.server_id ?? null;
  const a = A.getApp(r.slug);
  return a ? (a.server_id ?? null) : undefined;
}

/**
 * Originals a move kept on the old server: a service whose apps did not all
 * follow (until each has moved to the service's server, been deleted or
 * stopped using it), and anything whose address the proxy had not yet taken
 * over (until a sync confirms it). Then the original goes. Called after an
 * app move or deletion, and with the proxy retries.
 */
export async function settleMoves() {
  for (const r of readMoves(db)) {
    if (r.status === 'running' || !r.switched || r.sourceDeleted) continue;
    if (!r.waitingApps?.length && !r.waitingProxy && !r.waitingPitr) continue;
    if (r.waitingPitr && (await pitrEstablished(r))) {
      r.waitingPitr = false;
      writeMove(db, r);
    }
    if (r.waitingApps?.length) {
      const still = r.waitingApps.filter((slug) => {
        const a = A.getApp(slug);
        return !!a && A.linkedServices(a).includes(r.slug) && (a.server_id ?? null) !== (r.to ?? null);
      });
      if (still.length !== r.waitingApps.length) {
        r.waitingApps = still;
        writeMove(db, r);
      }
    }
    if (r.waitingProxy && !(await addressFollowed(domainOf(r), r.from, r.to))) {
      r.waitingProxy = false;
      writeMove(db, r);
    }
    if (r.waitingApps?.length || r.waitingProxy || r.waitingPitr) continue;
    // Gone, or moved back to where the original is (that copy is the live one now).
    const at = placeOf(r);
    if (at === undefined || at === (r.from ?? null)) continue;
    const [path, body] = DELETE_PATH[r.kind](r.slug);
    await nodes
      .agentOn(r.from, 'DELETE', path, body, 10 * 60_000)
      .then(() => {
        r.sourceDeleted = true;
        writeMove(db, r);
        log.info('move', `move ${r.slug}: the old copy on ${r.fromName} was removed`);
      })
      .catch((e) => log.error('move', `move ${r.slug}: old copy on ${r.fromName}: ${(e as Error).message}`));
  }
}

// ---------------- Supabase projects ----------------

/**
 * Whether point-in-time recovery is on for the project where it is now. A
 * status that cannot be read (or a damaged PITR marker) refuses the move:
 * "unknown" is never taken for "off", which would end the archive silently.
 */
async function pitrAtSource(slug: string, from: number | null): Promise<boolean> {
  let st: { state?: string; enabled?: boolean; issues?: string[]; markerError?: string | null };
  try {
    st = await nodes.agentOn(from, 'GET', `/projects/${slug}/pitr`, undefined, 120_000);
  } catch (e) {
    throw new HttpError(409, 'MOVE_PITR_UNKNOWN', { detail: (e as Error).message.slice(0, 300) });
  }
  if (st?.issues?.includes('marker'))
    throw new HttpError(409, 'MOVE_PITR_UNKNOWN', { detail: String(st.markerError ?? 'damaged marker').slice(0, 300) });
  return st?.enabled === true;
}

/** A move kept the original until PITR runs on the target: does it now (on, with a base of its own period)? */
async function pitrEstablished(r: MoveRecord): Promise<boolean> {
  const st = await nodes
    .agentOn<{ enabled?: boolean; windows?: { current?: boolean; bases?: number }[] }>(
      r.to,
      'GET',
      `/projects/${r.slug}/pitr`,
      undefined,
      120_000,
    )
    .catch(() => null);
  return !!st?.enabled && !!st.windows?.some((w) => w.current && (w.bases ?? 0) > 0);
}

export async function moveProject(user: User, p: Project, input: { server?: unknown; identity?: unknown }) {
  const to = target(input.server, p.server_id ?? null);
  const from = p.server_id ?? null;
  await quota.enforce(user, p.owner_id, { kind: 'project', slug: p.slug, server: to });
  const identity = identityOf(input);
  await backupsOn();
  if (p.status !== 'running') throw new HttpError(409, 'MOVE_PROJECT_NOT_RUNNING');
  if (!p.domain) throw new HttpError(400, 'MOVE_PROJECT_NO_DOMAIN');
  const left = await destination('project', p.slug, to);
  const pitrOn = await pitrAtSource(p.slug, from);
  const done = once(`project:${p.slug}`);
  const r = begin('project', p.slug, from, to);
  audit(user.id, 'project.move', p.slug, `${label(from)} → ${label(to)}`);
  setProjectStatus(p.id, 'restoring', `Moving to ${label(to)}…`);
  void (async () => {
    const { backupProject } = await import('./backups.ts');
    try {
      await removeLeftover('project', p.slug, to, left);
      // Write freeze: the whole project stops (no API, no clients); the
      // backup starts its database alone for the dump and stops it again.
      step(r, 'stop-source', { sourceStopped: true });
      await nodes.agentOn(from, 'POST', `/projects/${p.slug}/actions/stop`, undefined, 10 * 60_000);
      step(r, 'backup');
      const b = await backupProject(p.slug, 'manual', user.id);
      if (b.status !== 'ok' || !b.prefix) throw new Error(`Backup failed: ${b.message}`);
      const gwPort = await allocatePort([], to);
      step(r, 'restore');
      const res = await createOnTarget(r, (receipt) =>
        nodes.agentOn<{ report: string[] }>(
          to,
          'POST',
          `/projects/${p.slug}/restore`,
          { source: b.prefix, identity, gwPort, publicUrl: publicUrl(p), keepKeys: true, receipt },
          6 * 3600_000,
        ),
      );
      const extra = (
        db.prepare('SELECT domain FROM project_domains WHERE project_id = ?').all(p.id) as { domain: string }[]
      ).map((x) => x.domain);
      if (extra.length)
        await nodes.agentOn(to, 'PUT', `/projects/${p.slug}/domains`, { publicUrl: publicUrl(p), extraHosts: extra });
      db.prepare('UPDATE projects SET server_id = ?, gw_port = ? WHERE id = ?').run(to, gwPort, p.id);
      step(r, 'switch', { switched: true });
      setProjectStatus(p.id, 'running', `Moved ${label(from)} → ${label(to)}. ${(res.report ?? []).join('; ')}`);
      const proxy = await addressFollowed(p.domain, from, to);
      // Point-in-time recovery: the copy on the target is a new database, so
      // it gets its own archive there (a new archive period with a new base);
      // the old period stays in the bucket, its waiting WAL is uploaded
      // before the old copy is deleted. Until the new base is there, the old
      // copy stays (stopped): continuity is not given up without a word.
      let pitrNote = '';
      let pitrFailed: string | null = null;
      if (pitrOn) {
        const on = await nodes
          .agentOn<{ base?: { finishedAt?: string } }>(
            to,
            'PUT',
            `/projects/${p.slug}/pitr`,
            { enabled: true },
            60 * 60_000,
          )
          .then(
            (x) => ({ ok: true as const, at: x?.base?.finishedAt ?? null }),
            (e: Error) => ({ ok: false as const, error: e.message }),
          );
        if (on.ok)
          pitrNote = ` Point-in-time recovery: moments up to the stop on ${label(from)} come from the earlier archive period, moments from ${on.at ?? 'the new base backup'} on from the new one on ${label(to)} (the project was stopped in between).`;
        else {
          log.error('move', `move ${p.slug}: point-in-time recovery: ${on.error}`);
          pitrFailed = `${proxy ? 'Point-in-time recovery' : 'point-in-time recovery'} could not be turned on on ${label(to)}: ${on.error}. Moments up to the stop on ${label(from)} can still be restored from the earlier archive period; nothing after the move is archived until it is on. Turn it on for the project; the old copy on ${label(from)} is kept, stopped, until then.`;
        }
      }
      step(r, 'cleanup');
      if (proxy || pitrFailed) {
        // Kept (stopped) until the address is served on the target and PITR
        // runs there (settleMoves).
        step(r, 'cleanup', { waitingProxy: !!proxy, waitingPitr: !!pitrFailed });
        const text = [
          proxy
            ? `Moved ${label(from)} → ${label(to)}, but its address did not follow yet: ${proxy}. The old copy on ${label(from)} is kept, stopped, until it does.`
            : `Moved ${label(from)} → ${label(to)}, but`,
          pitrFailed ?? pitrNote.trim(),
        ]
          .filter(Boolean)
          .join(' ');
        setProjectStatus(p.id, 'running', text);
        end(r, 'failed', text);
        return;
      }
      if (pitrNote)
        setProjectStatus(
          p.id,
          'running',
          `Moved ${label(from)} → ${label(to)}. ${(res.report ?? []).join('; ')}${pitrNote}`,
        );
      await nodes
        .agentOn(from, 'DELETE', `/projects/${p.slug}`, { confirm: p.slug }, 10 * 60_000)
        .then(() => step(r, 'cleanup', { sourceDeleted: true }))
        .catch((e) => log.error('move', `move ${p.slug}: old copy: ${e.message}`));
      end(r, 'done');
    } catch (e) {
      const msg = (e as Error).message;
      if (r.switched) {
        end(r, 'failed', msg);
        return;
      }
      const started = await startAgain(r, `/projects/${p.slug}/actions/start`);
      await dropCreated(r, 'project');
      if (started) setProjectStatus(p.id, 'running', `The move failed; the project stayed where it was: ${msg}`);
      else
        setProjectStatus(
          p.id,
          'error',
          `The move failed and the project did not start again on ${label(from)}: start it there. ${msg}`,
        );
      // Left out of the proxy while it was "restoring" (projects.ts syncProxy).
      await syncProxy().catch(() => {});
      end(r, 'failed', msg);
    } finally {
      done();
    }
  })();
  return { from: label(from), to: label(to) };
}
