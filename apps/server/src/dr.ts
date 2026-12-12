// Disaster recovery, core side (`./hangar restore-all`, after the agent has
// put the old registry in place): bring back every project and service from
// its newest backup, rebuild every app from Git, then the addresses. Only
// what lived on the main server is marked "restoring" (agent dr.ts install);
// joined servers' projects, services and apps stay where they are. A joined
// server that is gone is rebuilt with startRebuild (below).

import { agent } from './agent.ts';
import { audit, db, kvDelete, type Project, type User } from './db.ts';
import { RESTORE_ALL_KEY } from './recover.ts';
import { HttpError } from './errors.ts';
import { extraDomains, getProject, publicUrl, setStatus, syncProxy } from './projects.ts';
import { enqueueDeploy, getApp, type App } from './apps.ts';
import { getService, type Service } from './services.ts';
import { log as logger } from '../../agent/src/log.ts';

type Log = (line: string) => void;
type Listed = { backups: { prefix: string; complete: boolean; objects: Record<string, number> }[] };

// Rows of one server only (a rebuilt joined server), or every "restoring" one.
const on = (server?: number) => (server ? ` AND server_id = ${Number(server)}` : '');

// `restore-all --at <date/time>`: the registry is the one taken then, and
// every project and service comes from its newest complete backup taken at or
// before that moment (never a newer one), so they belong to the same point
// in time. Prefixes end in <YYYY-MM-DD>/<HHMMSS>Z, which sorts as time.
export const AT_RE = /^\d{4}-\d{2}-\d{2}\/\d{6}Z$/;
export function pickBackup<B extends { prefix: string; complete: boolean }>(list: B[], at?: string): B | undefined {
  return list.find((b) => b.complete && (!at || b.prefix.split('/').slice(-2).join('/') <= at));
}

async function restoreProjects(identity: string, log: Log, server?: number, at?: string) {
  const rows = db
    .prepare(`SELECT * FROM projects WHERE status = 'restoring'${on(server)} ORDER BY id`)
    .all() as Project[];
  let ok = 0;
  for (const p of rows) {
    const latest = pickBackup((await agent<Listed>('GET', `/backups/${p.slug}`, undefined, 120_000)).backups, at);
    if (!latest) {
      setStatus(p.id, 'error', `Disaster recovery: this project has no backup${at ? ` from ${at} or before` : ''}.`);
      log(`project ${p.slug}: NO BACKUP${at ? ` at or before ${at}` : ''}`);
      continue;
    }
    const t = Date.now();
    try {
      const r = await agent<{ report: string[] }>(
        'POST',
        `/projects/${p.slug}/restore`,
        { source: latest.prefix, identity, gwPort: p.gw_port, publicUrl: publicUrl(p), keepKeys: true },
        6 * 3600_000,
      );
      const extra = extraDomains(p);
      if (extra.length)
        await agent('PUT', `/projects/${p.slug}/domains`, { publicUrl: publicUrl(p), extraHosts: extra });
      setStatus(
        p.id,
        'running',
        `Disaster recovery: restored from the backup ${latest.prefix} (${r.report.join('; ')})`,
      );
      log(`project ${p.slug}: ok from ${latest.prefix} in ${Math.round((Date.now() - t) / 1000)}s`);
      ok++;
    } catch (e) {
      setStatus(p.id, 'error', `Disaster recovery failed: ${(e as Error).message}`);
      log(`project ${p.slug}: FAILED ${(e as Error).message}`);
    }
  }
  return { ok, total: rows.length };
}

async function restoreServices(identity: string, log: Log, server?: number, at?: string) {
  const rows = db
    .prepare(`SELECT * FROM services WHERE status = 'restoring'${on(server)} ORDER BY id`)
    .all() as Service[];
  let ok = 0;
  let empty = 0;
  const set = (s: Service, status: string, msg: string) =>
    db.prepare('UPDATE services SET status = ?, status_message = ? WHERE id = ?').run(status, msg, s.id);
  for (const s of rows) {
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
      const latest = pickBackup(
        (await agent<Listed>('GET', `/service-backups/${s.slug}`, undefined, 120_000)).backups,
        at,
      );
      if (latest) {
        await agent('POST', `/services/${s.slug}/restore`, { source: latest.prefix, identity }, 6 * 3600_000);
        set(s, 'running', `Disaster recovery: restored from the backup ${latest.prefix}`);
        log(`service ${s.slug}: ok from ${latest.prefix}`);
        ok++;
      } else {
        // Created (with its old passwords) so it can be filled, but not
        // counted as restored: "error" keeps it out of the scheduled backups
        // (an empty backup would become the newest) until someone looks;
        // starting it again from the panel accepts it as it is.
        set(
          s,
          'error',
          'Disaster recovery: there was no backup of this service, so it was created EMPTY. Restore its data from another backup, or start it to accept it empty.',
        );
        log(`service ${s.slug}: NO BACKUP, created EMPTY (not counted as restored)`);
        empty++;
      }
    } catch (e) {
      set(s, 'error', `Disaster recovery failed: ${(e as Error).message}`);
      log(`service ${s.slug}: FAILED ${(e as Error).message}`);
    }
  }
  return { ok, total: rows.length, empty };
}

// Each app is built again from the commit that was live (its last live
// deployment in the registry), not from whatever its branch points at now.
// If that commit cannot be checked out any more (force-pushed away), the
// branch's latest is built instead and the log says so.
async function redeployApps(log: Log, server?: number) {
  const rows = db.prepare(`SELECT * FROM apps WHERE status = 'restoring'${on(server)} ORDER BY id`).all() as App[];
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
      log(
        `app ${a.slug}: the live commit ${live!.slice(0, 12)} is gone from the repository; building ${a.branch} instead`,
      );
      row = await wait(enqueueDeploy(getApp(a.slug)!, 'manual', null).id);
    }
    log(
      `app ${a.slug}: ${row.status}${pin ? ` (commit ${live!.slice(0, 12)})` : ''}${row.error ? ` (${row.error.slice(0, 200)})` : ''}`,
    );
    if (row.status === 'live') ok++;
  }
  return { ok, total: rows.length };
}

export async function restoreAll(identity: string, log: Log, opts: { at?: string } = {}) {
  if (!identity.includes('AGE-SECRET-KEY-1')) throw new Error('the private key (AGE-SECRET-KEY-1…) is required');
  if (opts.at !== undefined && !AT_RE.test(opts.at)) throw new Error('--at must look like 2026-12-10/003012Z');
  const at = opts.at;
  if (at) log(`point in time: ${at} (projects and services from their newest backup at or before it)`);
  const t = Date.now();
  audit(null, 'hangar.restore_all', '', 'started');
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
  let projects, services, apps;
  try {
    projects = await restoreProjects(identity, log, undefined, at);
    services = await restoreServices(identity, log, undefined, at);
    // Apps after services and projects: they connect to them on start.
    apps = await redeployApps(log);
  } finally {
    // The install step's marker (recover.ts): from now on a restart treats
    // rows still "restoring" as interrupted.
    kvDelete(RESTORE_ALL_KEY);
  }
  await syncProxy().catch((e) => log(`proxy sync: ${(e as Error).message}`));
  const summary = `projects ${projects.ok}/${projects.total}, services ${services.ok}/${services.total}${services.empty ? ` (${services.empty} without a backup, created empty)` : ''}, apps ${apps.ok}/${apps.total} in ${Math.round((Date.now() - t) / 60_000)} min`;
  audit(null, 'hangar.restore_all', '', summary);
  log(`done: ${summary}`);
  return {
    projects,
    services,
    apps,
    failed: projects.ok < projects.total || services.ok < services.total || apps.ok < apps.total,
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
  const nodes = await import('./nodes.ts');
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
      }>('POST', '/restore/server-env/from-backup', { identity, server: name }, 30 * 60_000);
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
      const code = pick(env.sources ?? {}, uploads);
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
      const msg = 'Rebuilding the server: restoring from the backups';
      db.prepare(`UPDATE projects SET status = 'restoring', status_message = ? WHERE server_id = ?`).run(msg, serverId);
      db.prepare(`UPDATE services SET status = 'restoring', status_message = ? WHERE server_id = ?`).run(msg, serverId);
      db.prepare(
        `UPDATE apps SET active_port = NULL, live_deployment_id = NULL, status = 'restoring' WHERE server_id = ?`,
      ).run(serverId);
      const p = await restoreProjects(identity, log, serverId);
      const s = await restoreServices(identity, log, serverId);
      const a = await redeployApps(log, serverId);
      await syncProxy().catch((e) => log(`proxy sync: ${(e as Error).message}`));
      state.failed = p.ok < p.total || s.ok < s.total || a.ok < a.total;
      const summary = `projects ${p.ok}/${p.total}, services ${s.ok}/${s.total}${s.empty ? ` (${s.empty} without a backup, created empty)` : ''}, apps ${a.ok}/${a.total} in ${Math.round((Date.now() - t) / 60_000)} min`;
      log(`done: ${summary}`);
      audit(user.id, 'server.rebuild', name, summary);
    } catch (e) {
      state.failed = true;
      log(`FAILED: ${(e as Error).message.slice(0, 500)}`);
    } finally {
      state.finished = new Date().toISOString();
    }
  })();
  return state;
}

export { getProject, getService };
