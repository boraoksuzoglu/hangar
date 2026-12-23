// Disaster recovery, core side (`./hangar restore-all`, after the agent has
// put the old registry in place): bring back every project and service from
// its newest backup, rebuild every app from Git, then the addresses. Only
// what lived on the main server is marked "restoring" (agent dr.ts install);
// joined servers' projects, services and apps stay where they are. A joined
// server that is gone is rebuilt with startRebuild (below).

import { agent } from '../lib/agent.ts';
import { audit, db, kvDelete, kvGet, kvSet, type Project, type User } from '../lib/db.ts';
import { DR_INTERRUPTED, RESTORE_ALL_KEY, restoreAllState } from '../system/recover.ts';
import { HttpError } from '../lib/errors.ts';
import {
  confirmWithdrawn,
  extraDomains,
  getProject,
  heldDomains,
  publicUrl,
  setStatus as setProjectStatus,
  syncProxy,
} from '../supabase/projects.ts';
import { enqueueDeploy, getApp, type App } from '../apps/apps.ts';
import { foldersOf } from '../apps/folders.ts';
import { getService, type Service } from '../services/services.ts';
import { inRehearsal } from './rehearsal.ts';
import { log as logger, publicDetail } from '../../../agent/src/lib/log.ts';

type Log = (line: string) => void;
type Listed = { backups: { prefix: string; complete: boolean; objects: Record<string, number> }[] };

// Rows of one server only (a rebuilt joined server), or every "restoring" one.
const on = (server?: number) => (server ? ` AND server_id = ${Number(server)}` : '');

// `restore-all --at <date/time>`: the registry is the one taken then, and
// every project and service comes from its newest complete backup taken at or
// before that moment (never a newer one), so they belong to the same point
// in time. Prefixes end in <YYYY-MM-DD>/<HHMMSS>Z, which sorts as time.
// `skip`: backups taken after `after` up to `upTo` are of a timeline a
// point-in-time restore abandoned (restoreAll's CUTOFF_KEY): never picked.
export const AT_RE = /^\d{4}-\d{2}-\d{2}\/\d{6}Z$/;
export type Skip = { after: string; upTo: string };
const stampOf = (prefix: string) => prefix.split('/').slice(-2).join('/');
export function pickBackup<B extends { prefix: string; complete: boolean }>(
  list: B[],
  at?: string,
  skip?: Skip | null,
): B | undefined {
  return list.find((b) => {
    const t = stampOf(b.prefix);
    return b.complete && (!at || t <= at) && !(skip && t > skip.after && t <= skip.upTo);
  });
}

/** What dr apply restores: the backups chosen when restore-all was staged (agent dr.ts), and what was stopped. */
export type Plan = { projects: Record<string, string | null>; services: Record<string, string | null> };
type Marker = {
  applying?: string; // dr apply started (recover.ts): a restart now interrupts it
  at?: string | null;
  plan?: Plan;
  stopped?: { projects?: string[]; services?: string[] };
};
type Opts = { at?: string; skip?: Skip | null; plan?: Plan | null; stopped?: Marker['stopped'] };

// After `restore-all --at`: the cutoff and when it was applied. A joined
// server rebuilt later keeps it (its backups taken between the two belong
// to the abandoned timeline); backups taken after the restore are new.
export const CUTOFF_KEY = 'restore_all_cutoff';
export function rebuildSkip(): Skip | null {
  try {
    const c = JSON.parse(kvGet(CUTOFF_KEY) ?? 'null') as { at?: string; applied?: string } | null;
    return c && AT_RE.test(c.at ?? '') && AT_RE.test(c.applied ?? '') ? { after: c.at!, upTo: c.applied! } : null;
  } catch {
    return null;
  }
}
const stampNow = () =>
  new Date().toISOString().replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2}).*$/, '$1/$2$3$4Z');

function readMarker(): Marker {
  try {
    const m = JSON.parse(kvGet(RESTORE_ALL_KEY) ?? '{}') as Marker;
    return m && typeof m === 'object' ? m : {};
  } catch {
    return {};
  }
}

/**
 * The backup a project or service comes back from: the one chosen when
 * restore-all was staged (null: it had none), else the newest that fits.
 * Throws when the bucket cannot be listed.
 */
async function chosen(kind: 'projects' | 'services', slug: string, o: Opts): Promise<string | null> {
  const pinned = o.plan?.[kind];
  if (pinned && Object.hasOwn(pinned, slug)) return pinned[slug];
  const listed = await agent<Listed>(
    'GET',
    kind === 'projects' ? `/backups/${slug}` : `/service-backups/${slug}`,
    undefined,
    120_000,
  );
  return pickBackup(listed.backups, o.at, o.skip)?.prefix ?? null;
}

const errText = (e: unknown) => (e as Error).message.slice(0, 500);

// Not brought back (failed, empty, its backups unknown): held apart from its
// status (recovery_hold) until its data is restored or someone starts it to
// accept it: no proxy route, no opening to the internet, no app deploy. One
// that came back is released.
const hold = (table: 'projects' | 'services', id: number, on: boolean) =>
  db.prepare(`UPDATE ${table} SET recovery_hold = ? WHERE id = ?`).run(on ? 1 : 0, id);

async function restoreProjects(identity: string, log: Log, server: number | undefined, o: Opts) {
  const rows = db
    .prepare(`SELECT * FROM projects WHERE status = 'restoring'${on(server)} ORDER BY id`)
    .all() as Project[];
  let ok = 0;
  // In error after disaster recovery: held (above); running or stopped: released.
  const setStatus = (id: number, status: string, msg: string) => {
    db.exec('BEGIN');
    try {
      setProjectStatus(id, status, msg);
      hold('projects', id, status === 'error');
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  // One project's failure (its backups cannot be listed, its restore fails)
  // never stops the others: it is marked and reported, the rest go on.
  for (const p of rows) {
    let source: string | null;
    try {
      source = await chosen('projects', p.slug, o);
    } catch (e) {
      setStatus(
        p.id,
        'error',
        `Disaster recovery: its backups could not be listed (${errText(e)}). Restore it from its newest backup.`,
      );
      log(`project ${p.slug}: FAILED, its backups could not be listed: ${errText(e)}`);
      continue;
    }
    if (!source) {
      setStatus(
        p.id,
        'error',
        `Disaster recovery: this project has no backup${o.at ? ` from ${o.at} or before` : ''}.`,
      );
      log(`project ${p.slug}: NO BACKUP${o.at ? ` at or before ${o.at}` : ''}`);
      continue;
    }
    const t = Date.now();
    try {
      const r = await agent<{ report: string[] }>(
        'POST',
        `/projects/${p.slug}/restore`,
        { source, identity, gwPort: p.gw_port, publicUrl: publicUrl(p), keepKeys: true },
        6 * 3600_000,
      );
      const extra = extraDomains(p);
      if (extra.length)
        await agent('PUT', `/projects/${p.slug}/domains`, { publicUrl: publicUrl(p), extraHosts: extra });
      const msg = `Disaster recovery: restored from the backup ${source} (${r.report.join('; ')})`;
      // Stopped before the disaster: stopped again once its data is back.
      if (o.stopped?.projects?.includes(p.slug)) {
        await agent('POST', `/projects/${p.slug}/actions/stop`, undefined, 10 * 60_000);
        setStatus(p.id, 'stopped', msg);
      } else setStatus(p.id, 'running', msg);
      log(`project ${p.slug}: ok from ${source} in ${Math.round((Date.now() - t) / 1000)}s`);
      ok++;
    } catch (e) {
      setStatus(p.id, 'error', `Disaster recovery failed: ${errText(e)}`);
      log(`project ${p.slug}: FAILED ${errText(e)}`);
    }
  }
  return { ok, total: rows.length };
}

async function restoreServices(identity: string, log: Log, server: number | undefined, o: Opts) {
  const rows = db
    .prepare(`SELECT * FROM services WHERE status = 'restoring'${on(server)} ORDER BY id`)
    .all() as Service[];
  let ok = 0;
  let empty = 0;
  // In error: held until accepted (hold, above); running or stopped: released.
  const set = (s: Service, status: string, msg: string) =>
    db
      .prepare('UPDATE services SET status = ?, status_message = ?, recovery_hold = ? WHERE id = ?')
      .run(status, publicDetail(msg, 2000), status === 'error' ? 1 : 0, s.id);
  const stop = (s: Service) =>
    agent('POST', `/services/${s.slug}/actions/stop`, undefined, 10 * 60_000).then(
      () => true,
      () => false,
    );
  // Created on 127.0.0.1 (agent services.ts createService): the registry
  // says so until it is opened again.
  const notPublic = (s: Service) => db.prepare('UPDATE services SET public = 0 WHERE id = ?').run(s.id);
  for (const s of rows) {
    // Its backup first: a service is only created once it is known what fills it.
    let source: string | null;
    try {
      source = await chosen('services', s.slug, o);
    } catch (e) {
      set(
        s,
        'error',
        `Disaster recovery: its backups could not be listed (${errText(e)}); it was not created. Restore it from its newest backup.`,
      );
      log(`service ${s.slug}: FAILED, its backups could not be listed: ${errText(e)}`);
      continue;
    }
    try {
      await agent(
        'POST',
        `/services/${s.slug}`,
        {
          template: s.template,
          port: s.port,
          url: s.domain ? `https://${s.domain}` : `http://127.0.0.1:${s.port}`,
          restoreEnv: true,
        },
        30 * 60_000,
      );
      if (source) {
        try {
          await agent('POST', `/services/${s.slug}/restore`, { source, identity }, 6 * 3600_000);
        } catch (e) {
          // Empty, with its old passwords: stopped, so nothing writes into it.
          if (!(await stop(s)))
            log(`service ${s.slug}: could not be stopped after its failed restore: stop it by hand`);
          throw e;
        }
        let msg = `Disaster recovery: restored from the backup ${source}`;
        // Open to the internet before the disaster: open again only now
        // that its data is back (it was created on 127.0.0.1); never in a
        // rehearsal copy.
        if (s.public) {
          const reopened = inRehearsal()
            ? 'kept on 127.0.0.1 (rehearsal mode); open it again in the panel if this copy takes over'
            : await agent('PUT', `/services/${s.slug}/public`, { public: true }, 20 * 60_000).then(
                () => '',
                (e) => `kept on 127.0.0.1, opening it again failed (${errText(e)}); open it again in the panel`,
              );
          if (reopened) {
            notPublic(s);
            msg += `; it was open to the internet: ${reopened}`;
            log(`service ${s.slug}: was open to the internet, ${reopened}`);
          } else log(`service ${s.slug}: open to the internet again`);
        }
        if (o.stopped?.services?.includes(s.slug)) {
          await agent('POST', `/services/${s.slug}/actions/stop`, undefined, 10 * 60_000);
          set(s, 'stopped', msg);
        } else set(s, 'running', msg);
        log(`service ${s.slug}: ok from ${source}`);
        ok++;
      } else {
        // Created (with its old passwords) so it can be filled, but stopped
        // and not counted as restored: "error" keeps it out of the
        // scheduled backups (an empty backup would become the newest) and
        // its apps are not started (redeployApps); starting it from the
        // panel accepts it as it is.
        const stopped = await stop(s);
        set(
          s,
          'error',
          `Disaster recovery: there was no backup of this service, so it was created EMPTY${stopped ? ' and stopped' : ''}. Restore its data from another backup, or start it to accept it empty.`,
        );
        log(`service ${s.slug}: NO BACKUP, created EMPTY${stopped ? ' and stopped' : ''} (not counted as restored)`);
        empty++;
      }
    } catch (e) {
      set(s, 'error', `Disaster recovery failed: ${errText(e)}`);
      log(`service ${s.slug}: FAILED ${errText(e)}`);
    }
    // Not restored (failed or empty): it stays on 127.0.0.1.
    if (s.public && (getService(s.slug)?.status ?? 'error') === 'error') {
      notPublic(s);
      log(`service ${s.slug}: was open to the internet; kept on 127.0.0.1 until its data is restored`);
    }
  }
  return { ok, total: rows.length, empty };
}

// What an app needs before it may start: its Supabase project and linked
// services, each restored (running). An app whose project or service failed
// or came back empty would start against an empty database and could
// initialise it (migrations, seed data) or take writes meant for the real one.
function unrestoredDeps(a: App): string[] {
  const out: string[] = [];
  const status = (table: 'projects' | 'services', slug: string) =>
    (db.prepare(`SELECT status FROM ${table} WHERE slug = ?`).get(slug) as { status: string } | undefined)?.status;
  if (a.supabase_project) {
    const st = status('projects', a.supabase_project);
    if (st !== 'running') out.push(`project ${a.supabase_project} (${st ?? 'missing'})`);
  }
  let linked: unknown = [];
  try {
    linked = JSON.parse(a.services || '[]');
  } catch {}
  for (const slug of Array.isArray(linked) ? linked : []) {
    const st = typeof slug === 'string' ? status('services', slug) : undefined;
    if (st !== 'running') out.push(`service ${String(slug)} (${st ?? 'missing'})`);
  }
  return out;
}

// Each app is built again from the commit that was live (its last live
// deployment in the registry), not from whatever its branch points at now.
// If that commit cannot be checked out any more (force-pushed away), the
// branch's latest is built instead and the log says so; not with --at (a
// newer commit than the point in time): the app is left failed. An app
// whose project or services did not come back is not started.
//
// Rehearsal mode: no app is built or started. A restored app would run with
// the production credentials in its env (payments, mail, queues) and act on
// the world from the rehearsal copy. Apps stay "restoring" (held); ending
// rehearsal mode deploys them (deployHeldApps), with the same checks.
const HELD_AT = 'dr_held_at';

// A failed deployment row carries the reason to the app's page.
const failApp = (a: App, why: string) => {
  db.prepare(`UPDATE apps SET status = 'failed' WHERE id = ?`).run(a.id);
  db.prepare(
    `INSERT INTO deployments (app_id, status, trigger, error, finished_at) VALUES (?, 'failed', 'manual', ?, datetime('now'))`,
  ).run(a.id, why);
};

/**
 * Held until their persistent folders are back (folders_hold): no deploy, no
 * backup of the empty folders. The hold is in the registry, so it outlasts an
 * interrupted recovery.
 */
const holdAppFolders = (server: number | undefined) =>
  db.exec(`UPDATE apps SET folders_hold = (folders != '[]') WHERE status = 'restoring'${on(server)}`);

/**
 * The persistent folders of the apps, before any app is built; also in a
 * rehearsal (data only, nothing is started). An app whose data did not come
 * back, or that has no backup of it, is left failed and held: a person
 * restores it, or deploys it to accept empty folders.
 */
async function restoreAppFolders(identity: string, log: Log, server: number | undefined, o: Opts) {
  holdAppFolders(server);
  const rows = db
    .prepare(`SELECT * FROM apps WHERE status = 'restoring' AND folders_hold = 1${on(server)} ORDER BY id`)
    .all() as App[];
  for (const a of rows) {
    const folders = foldersOf(a);
    try {
      const listed = await agent<Listed>('GET', `/apps/${a.slug}/folders/backups`, undefined, 120_000);
      const source = pickBackup(listed.backups, o.at, o.skip)?.prefix;
      if (!source) {
        failApp(
          a,
          `Disaster recovery: not started, because there is no backup of its persistent folders (${folders.join(', ')}). Deploy it to start with empty ones.`,
        );
        log(`app ${a.slug}: NOT STARTED, there is NO BACKUP of its persistent folders (${folders.join(', ')})`);
        continue;
      }
      const r = await agent<{ left: string[] }>(
        'POST',
        `/apps/${a.slug}/folders/restore`,
        { source, identity, folders },
        6 * 3600_000,
      );
      db.prepare('UPDATE apps SET folders_hold = 0 WHERE id = ?').run(a.id);
      const left = r.left?.length ? `; not in it, so empty: ${r.left.join(', ')}` : '';
      log(`app ${a.slug}: persistent folders from ${source}${left}`);
    } catch (e) {
      failApp(
        a,
        `Disaster recovery: not started, because its persistent folders were not restored (${errText(e)}). Restore them on the app's Folders page, then deploy.`,
      );
      log(`app ${a.slug}: NOT STARTED, its persistent folders were not restored: ${errText(e)}`);
    }
  }
  return rows.filter((a) => getApp(a.slug)?.folders_hold).length;
}

async function redeployApps(log: Log, server: number | undefined, o: Opts, lost = 0) {
  const all = db.prepare(`SELECT * FROM apps WHERE status = 'restoring'${on(server)} ORDER BY id`).all() as App[];
  // Interrupted before their folders were back (an ended rehearsal).
  const rows = all.filter((a) => !a.folders_hold);
  for (const a of all.filter((x) => x.folders_hold)) {
    lost++;
    failApp(
      a,
      `Disaster recovery: not started, because restoring its persistent folders was interrupted. Restore them on the app's Folders page, then deploy.`,
    );
    log(`app ${a.slug}: NOT STARTED, its persistent folders were not restored`);
  }
  if (inRehearsal()) {
    for (const a of rows)
      log(`app ${a.slug}: held (rehearsal mode): built and started when rehearsal mode is ended in the panel`);
    // The point in time they are to be built at, for later.
    if (rows.length && o.at) kvSet(HELD_AT, o.at);
    return { ok: 0, total: rows.length + lost, held: rows.length };
  }
  let ok = 0;
  const wait = async (id: number) => {
    for (let i = 0; i < 3600; i++) {
      const row = db.prepare('SELECT status, error FROM deployments WHERE id = ?').get(id) as {
        status: string;
        error: string | null;
      };
      if (!['queued', 'building'].includes(row.status)) return row;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return { status: 'timeout', error: 'still building after an hour' };
  };
  for (const a of rows) {
    try {
      const blocked = unrestoredDeps(a);
      if (blocked.length) {
        failApp(
          a,
          `Disaster recovery: not started, because ${blocked.join(', ')} did not come back. Deploy it once they are restored.`,
        );
        log(`app ${a.slug}: NOT STARTED, waiting for ${blocked.join(', ')}`);
        continue;
      }
      db.prepare(`UPDATE apps SET status = 'new' WHERE id = ?`).run(a.id);
      const live = a.repo_url
        ? (
            db
              .prepare(
                `SELECT commit_sha FROM deployments WHERE app_id = ? AND status = 'live' AND length(commit_sha) = 40 ORDER BY id DESC LIMIT 1`,
              )
              .get(a.id) as { commit_sha: string } | undefined
          )?.commit_sha
        : undefined;
      const pin = live
        ? { commit: live, note: `[hangar] disaster recovery: building the commit that was live (${live.slice(0, 12)})` }
        : undefined;
      let row = await wait(enqueueDeploy(getApp(a.slug)!, 'manual', null, undefined, { pin }).id);
      if (pin && row.status !== 'live' && /git checkout \S+ failed/.test(row.error ?? '')) {
        if (o.at)
          log(
            `app ${a.slug}: the live commit ${live!.slice(0, 12)} is gone from the repository; not building ${a.branch} (newer than ${o.at}): deploy it by hand`,
          );
        else {
          log(
            `app ${a.slug}: the live commit ${live!.slice(0, 12)} is gone from the repository; building ${a.branch} instead`,
          );
          row = await wait(enqueueDeploy(getApp(a.slug)!, 'manual', null).id);
        }
      }
      log(
        `app ${a.slug}: ${row.status}${pin ? ` (commit ${live!.slice(0, 12)})` : ''}${row.error ? ` (${row.error.slice(0, 200)})` : ''}`,
      );
      if (row.status === 'live') ok++;
    } catch (e) {
      failApp(a, `Disaster recovery: the deploy could not start: ${errText(e)}`);
      log(`app ${a.slug}: FAILED ${errText(e)}`);
    }
  }
  return { ok, total: rows.length + lost, held: 0 };
}

/**
 * Rehearsal mode ended (this copy takes over): the apps it held are built
 * and started now, from the commit that was live, in the background.
 */
export function deployHeldApps(): number {
  const n = (db.prepare(`SELECT count(*) AS n FROM apps WHERE status = 'restoring'`).get() as { n: number }).n;
  if (!n) return 0;
  const log: Log = (l) => logger.info('dr', `[rehearsal ended] ${l}`);
  const at = kvGet(HELD_AT);
  kvDelete(HELD_AT);
  void redeployApps(log, undefined, at ? { at } : {}).then(
    (r) => log(`apps ${r.ok}/${r.total} live`),
    (e) => logger.error('dr', `[rehearsal ended] apps: ${(e as Error).message}`),
  );
  return n;
}

export async function restoreAll(identity: string, log: Log, opts: { at?: string } = {}) {
  if (!identity.includes('AGE-SECRET-KEY-1')) throw new Error('the private key (AGE-SECRET-KEY-1…) is required');
  if (opts.at !== undefined && !AT_RE.test(opts.at)) throw new Error('--at must look like 2026-12-10/003012Z');
  // Only what restore-all installed and nobody started applying yet: without
  // its marker there is no staged plan (and "nothing restoring" is not a
  // success); one already applying was cut off (a restart resets it).
  const state = restoreAllState(db);
  if (state === null)
    throw new Error(
      'no restore-all is waiting to be applied (the restore_all marker is not there); run ./hangar restore-all',
    );
  if (state === 'applying')
    throw new Error(
      'dr apply already started on this registry; if it is not running any more, restart Hangar (./hangar up): what it did not restore ends in error, then restore each from its newest backup',
    );
  // Claimed with one conditional write: a second dr apply started at the
  // same moment finds the marker changed and stops.
  const raw = kvGet(RESTORE_ALL_KEY) ?? '';
  const marker = readMarker();
  const claimed = db
    .prepare('UPDATE kv SET value = ? WHERE key = ? AND value = ?')
    .run(JSON.stringify({ ...marker, applying: new Date().toISOString() }), RESTORE_ALL_KEY, raw).changes;
  if (!claimed) throw new Error('another dr apply started on this registry at the same time');
  const at = opts.at ?? (marker.at && AT_RE.test(marker.at) ? marker.at : undefined);
  if (at) log(`point in time: ${at} (projects and services from their newest backup at or before it)`);
  // The backups chosen when restore-all was staged: the ones restored now
  // (listing the bucket again could pick others).
  const plan = marker.plan && typeof marker.plan === 'object' ? marker.plan : null;
  if (plan) log('backups as chosen when restore-all read the bucket');
  const t = Date.now();
  audit(null, 'hangar.restore_all', '', 'started');
  // A joined server rebuilt later stays on this timeline (rebuildSkip).
  if (at) kvSet(CUTOFF_KEY, JSON.stringify({ at, applied: stampNow() }));
  else kvDelete(CUTOFF_KEY);
  // Joined servers keep running theirs and reconnect by themselves (this
  // process has no connection to them anyway); env files they are missing
  // are put back when they connect (backups.ts putBackServerEnv).
  for (const t of ['projects', 'services', 'apps'] as const) {
    const rows = db
      .prepare(`SELECT x.slug, s.name FROM ${t} x JOIN servers s ON s.id = x.server_id ORDER BY x.slug`)
      .all() as { slug: string; name: string }[];
    for (const r of rows)
      log(`${t.slice(0, -1)} ${r.slug}: on server ${r.name}, left there (it comes back when that server connects)`);
  }
  const o: Opts = { at, plan, stopped: marker.stopped };
  const ids = (t: 'projects' | 'services') =>
    (db.prepare(`SELECT id FROM ${t} WHERE status = 'restoring'`).all() as { id: number }[]).map((r) => r.id);
  const selected = { projects: ids('projects'), services: ids('services') };
  holdAppFolders(undefined);
  let projects, services, apps;
  try {
    projects = await restoreProjects(identity, log, undefined, o);
    services = await restoreServices(identity, log, undefined, o);
    // Apps after services and projects: they connect to them on start.
    apps = await redeployApps(log, undefined, o, await restoreAppFolders(identity, log, undefined, o));
  } finally {
    // Whatever is still "restoring" here was not brought back (dr apply
    // stopped on an error): in error and held, as after a restart.
    for (const t of ['projects', 'services'] as const)
      for (const id of selected[t])
        db.prepare(
          `UPDATE ${t} SET status = 'error', status_message = ?, recovery_hold = 1 WHERE id = ? AND status = 'restoring'`,
        ).run(DR_INTERRUPTED, id);
    // The install step's marker (recover.ts): from now on a restart treats
    // rows still "restoring" as interrupted.
    kvDelete(RESTORE_ALL_KEY);
  }
  await syncProxy().catch((e) => log(`proxy sync: ${(e as Error).message}`));
  const summary = `projects ${projects.ok}/${projects.total}, services ${services.ok}/${services.total}${services.empty ? ` (${services.empty} without a backup, created empty)` : ''}, apps ${apps.ok}/${apps.total}${apps.held ? ` (${apps.held} held until rehearsal mode is ended)` : ''} in ${Math.round((Date.now() - t) / 60_000)} min`;
  audit(null, 'hangar.restore_all', '', summary);
  log(`done: ${summary}`);
  return {
    projects,
    services,
    apps,
    failed: projects.ok < projects.total || services.ok < services.total || apps.ok + apps.held < apps.total,
  };
}

// ---------------- a joined server that is gone ----------------
//
// The machine is lost; a new one joined in its place with the same name
// (nodes.ts rejoinServer: a new token for the same server). Everything the
// registry puts on that server comes back there: the env files of its apps
// and services from the newest registry backup, the newest uploaded code of
// its upload apps (stored next to the registry backups), every Supabase
// project and service from its newest backup (old keys and passwords), every
// app built again. Refused while the server still has any of them (a live
// server is never overwritten).

type Rebuild = { server: string; started: string; finished: string | null; log: string[]; failed: boolean };
const rebuilds = new Map<number, Rebuild>();

export const rebuildView = (id: number) => rebuilds.get(id) ?? null;

export async function startRebuild(user: User, serverId: number, identity: unknown) {
  const nodes = await import('../servers/nodes.ts');
  const name = nodes.serverName(serverId);
  if (!name) throw new HttpError(404, 'SERVER_NOT_FOUND');
  if (!nodes.isOnline(serverId)) throw new HttpError(409, 'REBUILD_SERVER_OFFLINE', { server: name });
  if (typeof identity !== 'string' || !identity.includes('AGE-SECRET-KEY-1'))
    throw new HttpError(400, 'BACKUP_KEY_REQUIRED');
  if (rebuilds.get(serverId) && !rebuilds.get(serverId)!.finished) throw new HttpError(409, 'REBUILD_ALREADY_RUNNING');
  const slugs = (t: string) =>
    (db.prepare(`SELECT slug FROM ${t} WHERE server_id = ? ORDER BY slug`).all(serverId) as { slug: string }[]).map(
      (r) => r.slug,
    );
  const projects = slugs('projects');
  const services = slugs('services');
  const apps = slugs('apps');
  if (!projects.length && !services.length && !apps.length)
    throw new HttpError(400, 'REBUILD_NOTHING_TO_RESTORE', { server: name });
  const [hasP, hasS] = await Promise.all([
    nodes
      .agentOn<{ projects: string[] }>(serverId, 'GET', '/projects', undefined, 60_000)
      .then((r) => r.projects ?? []),
    nodes
      .agentOn<{ services: string[] }>(serverId, 'GET', '/services', undefined, 60_000)
      .then((r) => r.services ?? []),
  ]);
  const present = [...projects.filter((p) => hasP.includes(p)), ...services.filter((x) => hasS.includes(x))];
  if (present.length)
    throw new HttpError(409, 'REBUILD_SERVER_NOT_EMPTY', { server: name, running: present.join(', ') });
  const state: Rebuild = { server: name, started: new Date().toISOString(), finished: null, log: [], failed: false };
  rebuilds.set(serverId, state);
  audit(
    user.id,
    'server.rebuild',
    name,
    `${projects.length} projects, ${services.length} services, ${apps.length} apps`,
  );
  const log: Log = (l) => {
    state.log.push(l);
    logger.info('dr', `[rebuild ${name}] ${l}`);
  };
  // After `restore-all --at`, this server's backups taken between that point
  // and the restore belong to the abandoned timeline: never used here.
  const skip = rebuildSkip();
  const o: Opts = { skip };
  if (skip)
    log(`point in time of the last restore-all: ${skip.after} (backups from after it until ${skip.upTo} are not used)`);
  const inTimeline = (key: string) => {
    const m = /^_hangar\/(\d{4}-\d{2}-\d{2}\/\d{6}Z)\//.exec(key);
    return !skip || !m || !(m[1] > skip.after && m[1] <= skip.upTo);
  };
  // The rows this rebuild marked "restoring" (below).
  const selected: Record<'projects' | 'services', number[]> = { projects: [], services: [] };
  void (async () => {
    const t = Date.now();
    try {
      // The backup settings (restores on that server read the bucket).
      const { content } = await agent<{ content: string | null }>('GET', '/backup/target/file');
      if (content) await nodes.agentOn(serverId, 'PUT', '/backup/target/file', { content }, 30_000);
      // `sources`: where the uploaded code of each of its apps is in the
      // bucket, newest first (an older main agent does not send it).
      const env = await agent<{
        from: string | null;
        apps: Record<string, string>;
        services: Record<string, string>;
        sources?: Record<string, string[]>;
      }>('POST', '/restore/server-env/from-backup', { identity, server: name, ...(skip ? { skip } : {}) }, 30 * 60_000);
      const pick = <T>(got: Record<string, T>, want: string[]) =>
        Object.fromEntries(Object.entries(got).filter(([k]) => want.includes(k)));
      const put = await nodes.agentOn<{ apps?: Record<string, string>; services?: Record<string, string> }>(
        serverId,
        'PUT',
        '/restore/env-files',
        { apps: pick(env.apps, apps), services: pick(env.services, services) },
        120_000,
      );
      log(
        env.from
          ? `env files from ${env.from}: ${Object.keys(put.apps ?? {}).length} app(s), ${Object.keys(put.services ?? {}).length} service(s)`
          : 'no env files of this server in the registry backups: apps and services start with new values',
      );
      for (const s of services.filter((x) => !(x in env.services)))
        log(`service ${s}: no .env in the backup, created with new passwords`);
      for (const a of apps.filter((x) => !(x in env.apps))) log(`app ${a}: no env file in the backup`);
      // Upload apps (no Git repo) are built from their last uploaded code:
      // it goes back on the server before the deploys below.
      const uploads = (
        db.prepare(`SELECT slug FROM apps WHERE server_id = ? AND repo_url = '' ORDER BY slug`).all(serverId) as {
          slug: string;
        }[]
      ).map((r) => r.slug);
      const code = Object.fromEntries(
        Object.entries(pick(env.sources ?? {}, uploads))
          .map(([slug, keys]) => [slug, keys.filter(inTimeline)] as const)
          .filter(([, keys]) => keys.length),
      );
      if (Object.keys(code).length) {
        try {
          const r = await nodes.agentOn<{
            written?: Record<string, string>;
            present?: string[];
            failed?: Record<string, string>;
          }>(serverId, 'POST', '/restore/app-sources', { identity, sources: code }, 3 * 3600_000);
          const written = Object.entries(r.written ?? {});
          log(
            `uploaded code from the backups: ${written.length} app(s)${(r.present ?? []).length ? `, ${(r.present ?? []).length} already there` : ''}`,
          );
          for (const [slug, key] of written)
            log(`app ${slug}: uploaded code from ${key.split('/').slice(0, 3).join('/')}`);
          for (const [slug, msg] of Object.entries(r.failed ?? {}))
            log(`app ${slug}: uploaded code could not be restored (${String(msg).slice(0, 300)})`);
        } catch (e) {
          log(`uploaded code could not be restored: ${(e as Error).message.slice(0, 300)}`);
        }
      }
      for (const a of uploads.filter((x) => !(x in code)))
        log(`app ${a}: no uploaded code in the backups, upload it again`);
      // Stopped before the server was lost: stopped again once restored.
      const stoppedOn = (t: 'projects' | 'services') =>
        (
          db.prepare(`SELECT slug FROM ${t} WHERE server_id = ? AND status = 'stopped'`).all(serverId) as {
            slug: string;
          }[]
        ).map((r) => r.slug);
      o.stopped = { projects: stoppedOn('projects'), services: stoppedOn('services') };
      const msg = 'Rebuilding the server: restoring from the backups';
      // Held (recovery_hold) in the same write that marks them "restoring":
      // a restart of Hangar in the middle turns them into errors (recover.ts)
      // that stay held, never into errors the proxy serves again.
      db.exec('BEGIN');
      try {
        for (const t of ['projects', 'services'] as const) {
          db.prepare(
            `UPDATE ${t} SET status = 'restoring', status_message = ?, recovery_hold = 1 WHERE server_id = ?`,
          ).run(msg, serverId);
          selected[t] = (db.prepare(`SELECT id FROM ${t} WHERE server_id = ?`).all(serverId) as { id: number }[]).map(
            (r) => r.id,
          );
        }
        db.prepare(
          `UPDATE apps SET active_port = NULL, live_deployment_id = NULL, status = 'restoring', folders_hold = (folders != '[]') WHERE server_id = ?`,
        ).run(serverId);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      // Their addresses go first (the server's proxy may have them from when
      // it connected): nothing is created there while a route still leads to it.
      await withdrawRoutes(serverId, name);
      const p = await restoreProjects(identity, log, serverId, o);
      const s = await restoreServices(identity, log, serverId, o);
      const a = await redeployApps(log, serverId, o, await restoreAppFolders(identity, log, serverId, o));
      await syncProxy().catch((e) => log(`proxy sync: ${(e as Error).message}`));
      state.failed = p.ok < p.total || s.ok < s.total || a.ok + a.held < a.total;
      const summary = `projects ${p.ok}/${p.total}, services ${s.ok}/${s.total}${s.empty ? ` (${s.empty} without a backup, created empty)` : ''}, apps ${a.ok}/${a.total}${a.held ? ` (${a.held} held until rehearsal mode is ended)` : ''} in ${Math.round((Date.now() - t) / 60_000)} min`;
      log(`done: ${summary}`);
      audit(user.id, 'server.rebuild', name, summary);
    } catch (e) {
      state.failed = true;
      log(`FAILED: ${(e as Error).message.slice(0, 500)}`);
    } finally {
      // Whatever is still "restoring" here was not brought back: in error
      // and held, as after a restart.
      for (const t of ['projects', 'services'] as const)
        for (const id of selected[t])
          db.prepare(
            `UPDATE ${t} SET status = 'error', status_message = ?, recovery_hold = 1 WHERE id = ? AND status = 'restoring'`,
          ).run(REBUILD_STOPPED, id);
      state.finished = new Date().toISOString();
    }
  })();
  return state;
}

const REBUILD_STOPPED =
  'Rebuilding the server stopped before this was restored. Restore it from its newest backup, or rebuild the server again.';

/**
 * A rebuilt server's projects and services leave every proxy (they are held
 * and "restoring" now); throws unless that server's proxy took the list and
 * confirmed that it no longer serves their addresses (nginx reloads later,
 * or fails to: a sync that returned is not enough).
 */
async function withdrawRoutes(serverId: number, name: string) {
  const sync = await syncProxy();
  const down = sync.failed.find((f) => f.server === serverId);
  if (down)
    throw new Error(
      `the proxy on ${name} did not take the list without its old addresses (${down.message}); nothing was restored`,
    );
  await confirmWithdrawn(serverId, heldDomains(serverId)).catch((e) => {
    throw new Error(
      `the proxy on ${name} did not confirm that it no longer serves the old addresses (${(e as Error).message}); nothing was restored`,
    );
  });
}

export { getProject, getService };
