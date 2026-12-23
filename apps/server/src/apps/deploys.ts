// Deployments: the queue, one deployment, and what a restart left half-done.

import { agent } from '../lib/agent.ts';
import { config } from '../lib/config.ts';
import { db, type User } from '../lib/db.ts';
import { esc, notify } from '../monitoring/notify.ts';
import { notifyT } from '../lib/locale.ts';
import { serviceEnvFor } from '../services/services.ts';
import { HttpError } from '../lib/errors.ts';
import { inRehearsal } from '../backups/rehearsal.ts';
import { appInRunningMove, runningMove } from '../servers/move-journal.ts';
import { proxyStatus, syncProxy, type ProxyState, type ProxySync } from '../supabase/projects.ts';
import * as quota from '../users/quotas.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { type App, linkedServices, type Deployment, type SiteInfo, appUrl } from './app.ts';
import { githubTokenFor } from './repos.ts';
import { supabaseEnv } from './env.ts';

// ---------------- deploy queue ----------------

const queue: number[] = [];

export let current: { appId: number; deploymentId: number } | null = null;

// Deployments that build one given commit instead of the branch's latest
// (disaster recovery: the commit that was live). In memory: the deploy runs
// in the process that queued it.
const pins = new Map<number, { commit: string; notes: string[] }>();

// Apps in a move between servers (move.ts): while held, only the move's
// own deployment runs. Any other deploy is refused (or, if it was already
// waiting for its checks, cancelled when its turn comes): it would build on
// the server the app is leaving, or start an app whose service is frozen.
const moveHolds = new Map<number, { count: number; deployment: number | null }>();

/** Holds the app's deploys for a move; returns the release. */
export function holdForMove(appId: number): () => void {
  const h = moveHolds.get(appId) ?? { count: 0, deployment: null };
  h.count++;
  moveHolds.set(appId, h);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--h.count <= 0) moveHolds.delete(appId);
  };
}

/**
 * A move holds the app: one of this process (holdForMove), or a move of it
 * or of a service it uses that the journal records as running (a `./hangar`
 * CLI process sees that one too).
 */
export const heldForMove = (a: Pick<App, 'id' | 'slug' | 'services'>) =>
  moveHolds.has(a.id) || appInRunningMove(db, a.slug, linkedServices(a));

export function enqueueDeploy(
  a: App,
  trigger: Deployment['trigger'],
  userId: number | null,
  rollbackOf?: number,
  opts: { skipQuota?: boolean; pin?: { commit: string; note: string }; move?: boolean } = {},
): Deployment {
  if (!opts.move && heldForMove(a)) throw new HttpError(409, 'APP_MOVING');
  // New builds need disk: the owner's soft disk limit (rollbacks reuse an image).
  if (!opts.skipQuota && trigger !== 'rollback') quota.checkDisk(userId ? ({ id: userId } as User) : null, a.owner_id);
  // A newer queued deploy of the same app replaces older queued ones.
  db.prepare(
    `UPDATE deployments SET status = 'cancelled', finished_at = datetime('now') WHERE app_id = ? AND status = 'queued'`,
  ).run(a.id);
  // A manual deploy (or a newer push once the wait is turned off) builds the
  // branch's latest commit: pushes waiting for their checks are not needed.
  if (trigger === 'manual' || trigger === 'push')
    db.prepare(
      `UPDATE deployments SET status = 'cancelled', error = ?, finished_at = datetime('now') WHERE app_id = ? AND status = 'waiting'`,
    ).run(
      trigger === 'manual'
        ? "A manual deploy was started; it ships the branch's latest commit."
        : 'Replaced by a newer push; only the latest commit is deployed.',
      a.id,
    );
  const id = Number(
    db
      .prepare('INSERT INTO deployments (app_id, status, trigger, rollback_of, created_by) VALUES (?, ?, ?, ?, ?)')
      .run(a.id, 'queued', trigger, rollbackOf ?? null, userId).lastInsertRowid,
  );
  if (opts.pin && /^[0-9a-f]{40}$/.test(opts.pin.commit))
    pins.set(id, { commit: opts.pin.commit, notes: [opts.pin.note] });
  const hold = moveHolds.get(a.id);
  if (hold && opts.move) hold.deployment = id;
  queue.push(id);
  void pump();
  return db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as Deployment;
}

/**
 * A push deployment that waited for its GitHub checks goes into the queue
 * (apps/checks.ts). False if it is not waiting any more (superseded, cancelled).
 */
export function releaseWaiting(id: number, checks: string): boolean {
  const d = db.prepare(`SELECT app_id FROM deployments WHERE id = ? AND status = 'waiting'`).get(id) as
    { app_id: number } | undefined;
  if (!d) return false;
  // Older queued deploys of the app are replaced (a newer one, e.g. a push after the wait was turned off, stays).
  db.prepare(
    `UPDATE deployments SET status = 'cancelled', finished_at = datetime('now') WHERE app_id = ? AND status = 'queued' AND id < ?`,
  ).run(d.app_id, id);
  if (
    Number(
      db
        .prepare(`UPDATE deployments SET status = 'queued', checks = ? WHERE id = ? AND status = 'waiting'`)
        .run(checks, id).changes,
    ) !== 1
  )
    return false;
  queue.push(id);
  void pump();
  return true;
}

async function pump() {
  if (current) return;
  while (queue.length) {
    const id = queue.shift()!;
    const d = db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as Deployment | undefined;
    if (!d || d.status !== 'queued') continue;
    current = { appId: d.app_id, deploymentId: id };
    try {
      await runDeployment(d);
    } catch (e) {
      log.error('apps', `deploy ${id}: ${(e as Error).message}`);
    } finally {
      current = null;
    }
  }
  // Queue empty: let the build environment go idle.
  import('../servers/nodes.ts').then((n) => n.onEveryServer('POST', '/builder/stop')).catch(() => {});
}

function finish(id: number, status: Deployment['status'], fields: Partial<Deployment> = {}) {
  const cols = Object.keys(fields);
  db.prepare(
    `UPDATE deployments SET status = ?, finished_at = datetime('now')${cols.map((c) => `, ${c} = ?`).join('')} WHERE id = ?`,
  ).run(status, ...cols.map((c) => (fields as any)[c]), id);
}

// Wait until the proxy reports that it applied this change for the domain:
// a result newer than `since` that carries the revision the sync sent
// (`rev`, from agents and nginx helpers that report one; otherwise the time
// alone counts). A report of another revision is someone else's change and
// is waited past. An error (nginx -t refused the new vhost and the helper
// put the old one back; Caddy refused the config), a failed sync of the
// server that serves it, no report at all or no fresh one in time all mean
// the traffic may still go to the old version: the cutover is not
// confirmed and the caller keeps it.
const PROXY_CONFIRM_MS = { tries: 120, every: 1500 };

export async function confirmProxy(
  domain: string | null,
  since: number,
  sync?: ProxySync,
  server?: number | null,
): Promise<void> {
  if (!domain || config.proxyMode === 'none') return;
  const down = sync?.failed.find((f) => f.server === (server ?? null));
  if (down) throw new Error(`The proxy on ${down.name} did not take the change: ${down.message}`);
  const rev = sync?.revisions[domain];
  let last = 'no report from the proxy';
  for (let i = 0; i < PROXY_CONFIRM_MS.tries; i++) {
    const st = (await proxyStatus().catch(() => ({}) as Record<string, ProxyState>))[domain];
    if (st && Date.parse(st.at) >= since - 1000 && !(rev && st.rev && st.rev !== rev)) {
      if (st.state === 'ok') return;
      if (st.state === 'error') throw new Error(`The proxy did not take the new version: ${st.message ?? 'error'}`);
      last = `${st.state}: ${st.message ?? ''}`;
    }
    await new Promise((r) => setTimeout(r, PROXY_CONFIRM_MS.every));
  }
  throw new Error(`The proxy did not confirm the new version in time (${last}).`);
}

/**
 * The app's Supabase project and linked services: their status, recovery
 * hold, and whether a move of that project or service is running (it is
 * "restoring" then because of the move, not because of a recovery).
 */
export function recoveryDeps(a: App) {
  const deps: { what: string; status: string | undefined; held: boolean; moving: boolean }[] = [];
  const add = (kind: 'project' | 'service', slug: string) => {
    const r = db.prepare(`SELECT status, recovery_hold FROM ${kind}s WHERE slug = ?`).get(slug) as
      { status: string; recovery_hold: number } | undefined;
    deps.push({
      what: `${kind} ${slug}`,
      status: r?.status,
      held: !!r?.recovery_hold,
      moving: !!runningMove(db, kind, slug),
    });
  };
  if (a.supabase_project) add('project', a.supabase_project);
  for (const slug of linkedServices(a)) add('service', slug);
  return deps;
}

/**
 * What keeps the app from starting (a deploy, a start, its workers): its
 * project or a linked service that disaster recovery did not bring back and
 * nobody accepted yet (recovery_hold), or one being restored. `move`: the
 * app's own move starts it, and a project or service in a running move is
 * "restoring" because of that move: only that one passes.
 */
export function recoveryBlockers(a: App, opts: { move?: boolean } = {}): string[] {
  return recoveryDeps(a)
    .filter((x) => x.held || (x.status === 'restoring' && !(opts.move && x.moving)))
    .map((x) => x.what);
}

/**
 * Why a deploy must not start now because of a recovery, or null. Every
 * deploy passes here (manual, push, a push released after its GitHub
 * checks, rollback, env change, a move's own deploy), so no path starts an
 * app against a database that is not back:
 *  - its Supabase project or a linked service is being restored (or
 *    created), or disaster recovery did not bring it back and nobody
 *    accepted it yet (recovery_hold: restored or started by hand): never;
 *    a move's own deploy (`move`) passes only the project or service that
 *    move is moving ("restoring" because of it), never a held one;
 *  - an automatic deploy (a push) of an app disaster recovery has not
 *    brought back yet ("restoring"), or whose project or service is in
 *    error (a failed or empty restore): not; a person deploys it once they
 *    are fixed;
 *  - its persistent folders are not back (folders_hold): never while the
 *    recovery is at it, and afterwards only by a person, who accepts that
 *    they start empty.
 * The states are the registry's, so the hold outlasts a restart of the core.
 */
export function recoveryHold(a: App, trigger: Deployment['trigger'], opts: { move?: boolean } = {}): string | null {
  const deps = recoveryDeps(a);
  const busy = deps.filter((x) => (x.status === 'restoring' || x.status === 'creating') && !(opts.move && x.moving));
  if (busy.length)
    return `Not deployed: ${busy.map((x) => `${x.what} (${x.status})`).join(', ')} is not back yet. Deploy it once it is.`;
  const held = deps.filter((x) => x.held);
  if (held.length)
    return `Not deployed: disaster recovery did not bring back ${held.map((x) => x.what).join(', ')} (it may be empty). Restore its data, or start it to accept it as it is, then deploy.`;
  if (a.folders_hold && a.folders !== '[]') {
    if (a.status === 'restoring')
      return 'Not deployed: disaster recovery has not brought back its persistent folders yet. If it was interrupted, restore them on the Folders page or take them off the list, then deploy.';
    if (trigger !== 'manual')
      return 'Not deployed automatically: disaster recovery did not bring back its persistent folders. Restore them on the Folders page, or deploy by hand to start with empty ones.';
  }
  if (trigger !== 'push') return null;
  if (a.status === 'restoring')
    return 'Not deployed: disaster recovery has not brought this app back yet; it is built once its project and services are restored.';
  const failed = deps.filter((x) => x.status === 'error');
  if (failed.length)
    return `Not deployed automatically: ${failed.map((x) => x.what).join(', ')} is in error (after a failed restore it may be empty). Deploy it by hand once it is fixed.`;
  return null;
}

/** What the agent needs to build and start a version of the app from its source. */
export async function buildRequest(
  a: App,
  id: number,
  hostPort: number,
  extraEnv: Record<string, string>,
  networks: string[],
) {
  const gitToken = await githubTokenFor(a);
  return {
    deployId: id,
    source: a.repo_url ? 'git' : 'upload',
    repoUrl: a.repo_url,
    branch: a.branch,
    rootDir: a.root_dir,
    outputDir: a.output_dir,
    buildType: a.build_type,
    containerPort: a.container_port,
    hostPort,
    memory: a.memory,
    // Only sent when set (older agents do not know it).
    ...(a.cpus ? { cpus: a.cpus } : {}),
    healthPath: a.health_path,
    extraEnv,
    networks,
    // Static sites need an address the proxy answers on.
    staticFiles: !!a.domain && config.proxyMode !== 'none',
    // Only sent when set, so an older agent keeps working for overlap apps.
    ...(a.deploy_strategy === 'single' ? { single: true } : {}),
    ...(a.folders !== '[]' ? { folders: JSON.parse(a.folders) } : {}),
    ...(a.release_command ? { releaseCommand: a.release_command } : {}),
    ...(a.domain ? { url: `https://${a.domain}` } : {}),
    ...(gitToken ? { gitToken } : {}),
  };
}

async function runDeployment(d: Deployment) {
  const a = db.prepare('SELECT * FROM apps WHERE id = ?').get(d.app_id) as App | undefined;
  if (!a) return finish(d.id, 'cancelled');
  const hold = moveHolds.get(a.id);
  if (hold && hold.deployment !== d.id)
    return finish(d.id, 'cancelled', {
      error: 'The app is moving to another server; deploy it again once the move is over.',
    });
  // A rehearsal copy builds and starts no app (production credentials): the
  // deploy is cancelled and says why; ending rehearsal mode deploys them.
  if (inRehearsal())
    return finish(d.id, 'cancelled', { error: 'Rehearsal mode: apps are built once rehearsal mode is ended.' });
  // A move's own deploy is sequenced by the move (move.ts); the recovery
  // checks hold for it too, except for what that move itself is moving.
  const recovering = recoveryHold(a, d.trigger, { move: !!hold });
  if (recovering) return finish(d.id, 'cancelled', { error: recovering });
  // Protected by failover and running on the other server (or nobody can say): the registry follows first.
  if (!(await (await import('../servers/failover.ts')).mayDeploy(a)))
    return finish(d.id, 'cancelled', {
      error:
        'Failover: this server may not run the app right now (it moved, or its guard does not answer). Deploy again in a minute.',
    });
  // Deployed by hand without its data: accepted as it is.
  if (a.folders_hold) db.prepare('UPDATE apps SET folders_hold = 0 WHERE id = ?').run(a.id);
  db.prepare(`UPDATE deployments SET status = 'building', started_at = datetime('now') WHERE id = ?`).run(d.id);
  db.prepare(`UPDATE apps SET status = 'building' WHERE id = ?`).run(a.id);
  const hostPort = a.active_port === a.port_a ? a.port_b : a.port_a;
  // Set once the new version is live: later errors (clean-up) do not undo it.
  let committed = false;
  try {
    const linked = await serviceEnvFor(linkedServices(a));
    const extraEnv = { ...(await supabaseEnv(a)), ...linked.env };
    const networks = linked.networks;
    let r: {
      image: string;
      container: string | null;
      static?: boolean;
      site?: SiteInfo;
      commit?: string;
      commitMessage?: string;
      kind?: string;
      containerPort: number | null;
      baseImages?: Record<string, string>;
    };
    // Secret files on the app's server before anything starts.
    const filesHash = await (await import('./secret-files.ts')).pushSecretFiles(a);
    const old =
      d.trigger === 'rollback' && d.rollback_of
        ? (db.prepare('SELECT * FROM deployments WHERE id = ? AND app_id = ?').get(d.rollback_of, a.id) as
            Deployment | undefined)
        : undefined;
    if (d.trigger === 'rollback' && (!old?.image || (!old.container_port && old.static !== 1)))
      throw new Error('This version has no image.');
    if (old?.image && old.static === 1) {
      // A static version: its files (extracted again from the kept image if pruned).
      await agent('POST', `/apps/${a.slug}/static/prepare`, { image: old.image }, 10 * 60_000);
      r = {
        image: old.image,
        container: null,
        static: true,
        site: JSON.parse(old.site || 'null') ?? undefined,
        commit: old.commit_sha,
        commitMessage: `rollback: ${old.commit_message}`,
        kind: old.kind,
        containerPort: null,
        baseImages: JSON.parse(old.base_images || '{}'),
      };
    } else if (old?.image) {
      const rr = await agent<{ container: string }>(
        'POST',
        `/apps/${a.slug}/run-image`,
        {
          deployId: d.id,
          image: old.image,
          hostPort,
          containerPort: old.container_port,
          memory: a.memory,
          healthPath: a.health_path,
          extraEnv,
          networks,
          ...(a.deploy_strategy === 'single' ? { single: true } : {}),
          ...(a.cpus ? { cpus: a.cpus } : {}),
        },
        10 * 60_000,
      );
      r = {
        image: old.image,
        container: rr.container,
        commit: old.commit_sha,
        commitMessage: `rollback: ${old.commit_message}`,
        kind: old.kind,
        containerPort: old.container_port,
        baseImages: JSON.parse(old.base_images || '{}'),
      };
    } else {
      // A push that waited for its checks builds exactly that commit, not a newer one on the branch.
      const gated = pins.get(d.id) ?? (d.checks ? (await import('./checks.ts')).buildPin(d) : null);
      pins.delete(d.id);
      r = await agent(
        'POST',
        `/apps/${a.slug}/deploy`,
        {
          ...(await buildRequest(a, d.id, hostPort, extraEnv, networks)),
          ...(gated ? { commit: gated.commit, notes: gated.notes } : {}),
        },
        45 * 60_000,
      );
    }
    // Switch traffic: the proxy is pointed at the new version first (its
    // site comes from the app row and the deployment's fields). Only once the
    // proxy confirms it is the new version committed (live, the old one
    // superseded) and the old one retired; otherwise everything goes back to
    // the old version, which never stopped serving.
    const previous = a.live_deployment_id;
    const fields: Partial<Deployment> = {
      image: r.image,
      container: r.container,
      container_port: r.containerPort,
      host_port: r.static ? null : hostPort,
      static: r.static ? 1 : 0,
      site: r.static ? JSON.stringify(r.site ?? null) : '',
      commit_sha: r.commit ?? '',
      commit_message: (r.commitMessage ?? '').slice(0, 300),
      kind: r.kind ?? '',
      base_images: JSON.stringify(r.baseImages ?? {}),
    };
    const cols = Object.keys(fields);
    db.prepare(`UPDATE deployments SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(
      ...cols.map((c) => (fields as any)[c]),
      d.id,
    );
    // Only where it was built: an app that changed servers meanwhile keeps
    // its registry as it is, and this version's container goes.
    const placed =
      Number(
        db
          .prepare(
            `UPDATE apps SET active_port = ?, live_deployment_id = ?, status = 'live' WHERE id = ? AND server_id IS ?`,
          )
          .run(r.static ? null : hostPort, d.id, a.id, a.server_id ?? null).changes,
      ) === 1;
    if (!placed) {
      if (r.container)
        await (
          await import('../servers/nodes.ts')
        )
          .agentOn(a.server_id ?? null, 'POST', `/apps/${a.slug}/containers/${r.container}/stop`)
          .catch((e) => log.error('apps', `stop ${r.container}: ${(e as Error).message}`));
      throw new Error('The app moved to another server while this deploy ran; it was not switched to it.');
    }
    try {
      const since = Date.now();
      const sync = await syncProxy();
      if (previous) await confirmProxy(a.domain, since, sync, a.server_id);
    } catch (e) {
      await cutoverBack(a, previous, r.container);
      throw e;
    }
    db.prepare(`UPDATE apps SET files_live_hash = ? WHERE id = ?`).run(filesHash, a.id);
    finish(d.id, 'live');
    if (previous)
      db.prepare(`UPDATE deployments SET status = 'superseded' WHERE id = ? AND status = 'live'`).run(previous);
    committed = true;
    import('../monitoring/uptime.ts').then((u) => u.autoWatch(`app:${a.slug}`)).catch(() => {});
    // Background workers move to the new image too.
    import('./jobs.ts')
      .then((j) => j.syncWorkers(a, { move: !!hold }))
      .catch((e) => log.error('apps', `workers ${a.slug}: ${(e as Error).message}`));
    const keepImages = (
      db
        .prepare(
          `SELECT image FROM deployments WHERE app_id = ? AND image IS NOT NULL AND status IN ('live', 'superseded') ORDER BY id DESC LIMIT 5`,
        )
        .all(a.id) as {
        image: string;
      }[]
    ).map((x) => x.image);
    // Static: no container to keep ('' removes an older container version);
    // the files of the kept images stay for rollbacks.
    const keepSites = keepImages.map((x) => Number(/:(\d+)$/.exec(x)?.[1])).filter((x) => x > 0);
    await agent('POST', `/apps/${a.slug}/activate`, {
      container: r.container ?? '',
      keepImages,
      keepSites,
      deploy: d.id,
    });
    const commit = `${r.commit ? ` · ${esc(r.commit.slice(0, 7))}` : ''}${r.commitMessage ? ` ${esc(r.commitMessage.slice(0, 80))}` : ''}`;
    notify(
      'deploy_ok',
      `🚀 ${notifyT('apps:deploy.live', { app: esc(a.name), id: d.id, commit })}${appUrl(a) ? `\n${esc(appUrl(a)!)}` : ''}`,
      { key: String(d.id), everyMs: 0 },
    );
  } catch (e) {
    if (committed) {
      // The new version serves; only retiring the old one failed.
      log.error('apps', `deploy ${d.id} of ${a.slug} is live; clean-up failed: ${(e as Error).message}`);
      return;
    }
    notify(
      'deploy_failed',
      {
        title: notifyT('apps:deploy.failed.title', { app: a.name, id: d.id }),
        text: `${a.live_deployment_id ? `${notifyT('apps:deploy.failed.liveKeepsRunning')}\n` : ''}${(e as Error).message.slice(0, 300)}`,
        severity: 'critical',
        icon: '❌',
        link: `${config.panelUrl}/apps/${a.slug}`,
        fields: [
          { name: notifyT('apps:fields.app'), value: a.name },
          { name: notifyT('apps:fields.deploy'), value: `#${d.id}` },
          ...(d.commit_sha ? [{ name: notifyT('apps:fields.commit'), value: d.commit_sha.slice(0, 7) }] : []),
        ],
      },
      { key: String(d.id), everyMs: 0 },
    );
    db.prepare(`UPDATE apps SET status = ? WHERE id = ?`).run(a.live_deployment_id ? 'live' : 'failed', a.id);
    finish(d.id, 'failed', { error: (e as Error).message.slice(0, 2000) });
  }
}

// A cutover the proxy did not confirm: the app points at its previous
// version again (the proxy too), whose container is started in case a
// single-instance deploy stopped it; the new container is stopped so it
// holds no port the next deploy needs.
async function cutoverBack(a: App, previous: number | null, container: string | null) {
  db.prepare(`UPDATE apps SET active_port = ?, live_deployment_id = ? WHERE id = ?`).run(a.active_port, previous, a.id);
  await syncProxy().catch((e) => log.error('apps', `proxy sync back to the old version: ${e.message}`));
  const old = previous
    ? (db.prepare('SELECT container FROM deployments WHERE id = ?').get(previous) as { container: string | null })
    : undefined;
  if (old?.container)
    await agent('POST', `/apps/${a.slug}/containers/${old.container}/start`).catch((e) =>
      log.error('apps', `start ${old.container} again: ${e.message}`),
    );
  if (container && container !== old?.container)
    await agent('POST', `/apps/${a.slug}/containers/${container}/stop`).catch((e) =>
      log.error('apps', `stop ${container}: ${e.message}`),
    );
}

export function deployments(a: App, limit = 30): Deployment[] {
  return db
    .prepare('SELECT * FROM deployments WHERE app_id = ? ORDER BY id DESC LIMIT ?')
    .all(a.id, limit) as Deployment[];
}

export function queueState() {
  return { current, queued: queue.length };
}

// Deployments interrupted by a restart of the core.
export function recoverDeployments() {
  // A cutover cut off by the restart: the app already pointed at the new
  // version, which the proxy never confirmed. It goes back to the version
  // that was live (whose row still says so); the new container is stopped.
  const cut = db
    .prepare(
      `SELECT a.id, a.slug, a.server_id, d.id AS deployment, d.container FROM apps a JOIN deployments d ON d.id = a.live_deployment_id WHERE d.status = 'building'`,
    )
    .all() as { id: number; slug: string; server_id: number | null; deployment: number; container: string | null }[];
  for (const c of cut) {
    const prev = db
      .prepare(
        `SELECT id, host_port, static FROM deployments WHERE app_id = ? AND status = 'live' AND id != ? ORDER BY id DESC LIMIT 1`,
      )
      .get(c.id, c.deployment) as { id: number; host_port: number | null; static: number } | undefined;
    db.prepare('UPDATE apps SET live_deployment_id = ?, active_port = ? WHERE id = ?').run(
      prev?.id ?? null,
      prev && prev.static !== 1 ? prev.host_port : null,
      c.id,
    );
    log.warn(
      'apps',
      `deploy ${c.deployment} of ${c.slug} was cut off during its switch: back to ${prev ? `deploy ${prev.id}` : 'no version'}`,
    );
    if (c.container && !c.server_id)
      void agent('POST', `/apps/${c.slug}/containers/${c.container}/stop`).catch((e) =>
        log.error('apps', `stop ${c.container}: ${(e as Error).message}`),
      );
  }
  db.prepare(
    `UPDATE deployments SET status = 'failed', error = 'Hangar restarted; the deploy was interrupted.', finished_at = datetime('now')
              WHERE status IN ('building')`,
  ).run();
  for (const d of db.prepare(`SELECT id FROM deployments WHERE status = 'queued' ORDER BY id`).all() as {
    id: number;
  }[])
    queue.push(d.id);
  db.prepare(
    `UPDATE apps SET status = CASE WHEN live_deployment_id IS NULL THEN 'failed' ELSE 'live' END WHERE status = 'building'`,
  ).run();
  void pump();
}
