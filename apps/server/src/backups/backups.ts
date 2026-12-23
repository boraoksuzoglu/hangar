// Backups: nightly run, manual runs, history and restore into a new project.
// The agent does the work (pg_dump/tar -> age -> S3); the core keeps history
// and schedules. Restores need the age private key, which the person pastes
// in; it is passed to the agent once and never stored.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { agent } from '../lib/agent.ts';
import { registrySummary } from '../../../agent/src/backups/drill-plan.ts';
import { config } from '../lib/config.ts';
import { audit, db, kvGet, kvSet, type Project, type User } from '../lib/db.ts';
import { notify } from '../monitoring/notify.ts';
import { notifyT } from '../lib/locale.ts';
import { HttpError } from '../lib/errors.ts';
import {
  allocatePort,
  canAccess,
  confirmWithdrawn,
  getProject,
  heldDomains,
  publicUrl,
  setStatus,
  syncProxy,
  trackJob,
  validateNew,
} from '../supabase/projects.ts';
import { log, publicDetail } from '../../../agent/src/lib/log.ts';
import { isDue, lastSlot, sqlTime, type Attempt, type Freq } from './schedule.ts';
import { heldBack, inRehearsal } from './rehearsal.ts';
import { RESTORE_ALL_KEY } from '../system/recover.ts';
import { runningMove } from '../servers/move-journal.ts';
import type { Service } from '../services/services.ts';
import type { App } from '../apps/apps.ts';

export type BackupRow = {
  id: number;
  project_slug: string;
  prefix: string | null;
  status: 'running' | 'ok' | 'error';
  // bucket: found in the bucket, not in this registry (bucketBackups).
  trigger: 'nightly' | 'manual' | 'before-delete' | 'before-upgrade' | 'bucket';
  started_at: string;
  finished_at: string | null;
  bytes: number;
  message: string;
};

// For showing: when the agent cannot answer, `unavailable` is set (and
// `configured` is false). Safeguards before destructive work must not read
// that as "backups are off": they use backupsConfigured().
export async function backupStatus(): Promise<{ configured: boolean; bucket: string | null; unavailable?: true }> {
  try {
    return await agent('GET', '/backup/status');
  } catch (e) {
    log.error('backups', `backup status could not be read: ${(e as Error).message}`);
    return { configured: false, bucket: null, unavailable: true };
  }
}

/**
 * Are backups set up? For the last backup before a delete or an upgrade:
 * true or false, or an error when it cannot be known (the agent did not
 * answer, or answered something else) or the settings are there but not
 * usable (incomplete storage settings, a missing or malformed key). The
 * operation then stops instead of going ahead without a backup; going
 * ahead anyway is the explicit, audited "without a last backup" choice.
 */
export async function backupsConfigured(): Promise<boolean> {
  let st: { configured?: unknown; state?: unknown; problem?: unknown };
  try {
    st = await agent<typeof st>('GET', '/backup/status');
  } catch (e) {
    throw new HttpError(503, 'BACKUP_STATUS_UNAVAILABLE', { detail: (e as Error).message.slice(0, 300) });
  }
  if (st?.state === 'invalid')
    throw new HttpError(409, 'BACKUP_CONFIG_INVALID', { detail: String(st.problem ?? '').slice(0, 300) });
  const known =
    typeof st?.configured === 'boolean' &&
    (st.state === undefined || st.state === (st.configured ? 'configured' : 'unconfigured'));
  if (!known)
    throw new HttpError(503, 'BACKUP_STATUS_UNAVAILABLE', {
      detail: 'the agent gave an answer that is not understood',
    });
  return st.configured as boolean;
}

const running = new Set<string>();

/** A move runs on the project (other than `move`): no backup of it now (PROJECT_BUSY). */
export function refuseDuringMove(slug: string, move?: string) {
  const m = runningMove(db, 'project', slug);
  if (m && m.id !== move) throw new HttpError(409, 'PROJECT_BUSY');
}

// move: the id of the move this backup is part of (move.ts). Any other
// backup of a project a move runs on is refused (the move journal is the
// fence, in any process): it would start the database the move stopped.
export async function backupProject(
  slug: string,
  trigger: BackupRow['trigger'],
  userId: number | null = null,
  opts: { move?: string } = {},
): Promise<BackupRow> {
  refuseDuringMove(slug, opts.move);
  if (running.has(slug)) throw new HttpError(409, 'BACKUP_ALREADY_RUNNING');
  running.add(slug);
  const id = Number(
    db.prepare(`INSERT INTO backups (project_slug, status, trigger) VALUES (?, 'running', ?)`).run(slug, trigger)
      .lastInsertRowid,
  );
  try {
    const m = await agent<{ prefix: string; objects: Record<string, number> }>(
      'POST',
      `/projects/${slug}/backup`,
      undefined,
      6 * 3600_000,
    );
    const bytes = Object.values(m.objects).reduce((a, b) => a + b, 0);
    db.prepare(
      `UPDATE backups SET status = 'ok', prefix = ?, bytes = ?, finished_at = datetime('now') WHERE id = ?`,
    ).run(m.prefix, bytes, id);
    if (userId) audit(userId, 'backup.manual', slug, m.prefix);
  } catch (e) {
    if (trigger !== 'nightly')
      notify(
        'backup_failed',
        {
          title: notifyT('backups:backup.failed.title', { slug }),
          text: (e as Error).message.slice(0, 300),
          severity: 'critical',
          icon: '❌',
          link: `${config.panelUrl}/projects/${slug}/backups`,
          fields: [{ name: notifyT('backups:fields.project'), value: slug }],
        },
        { key: `${slug}:${id}`, everyMs: 0 },
      );
    db.prepare(`UPDATE backups SET status = 'error', message = ?, finished_at = datetime('now') WHERE id = ?`).run(
      (e as Error).message.slice(0, 2000),
      id,
    );
  } finally {
    running.delete(slug);
  }
  return db.prepare('SELECT * FROM backups WHERE id = ?').get(id) as BackupRow;
}

export function backupHistory(slug: string, limit = 60): BackupRow[] {
  return db
    .prepare('SELECT * FROM backups WHERE project_slug = ? ORDER BY id DESC LIMIT ?')
    .all(slug, limit) as BackupRow[];
}

export function lastBackups(): Record<string, BackupRow> {
  const rows = db
    .prepare(
      `SELECT * FROM backups WHERE id IN (SELECT max(id) FROM backups WHERE status = 'ok' GROUP BY project_slug)`,
    )
    .all() as BackupRow[];
  return Object.fromEntries(rows.map((r) => [r.project_slug, r]));
}

// Slugs that have backups, including deleted projects (admin restore page).
// Admins also see projects whose backups are only in the bucket: after a
// disaster without a registry backup, a new installation knows none of them
// (bucketBackups), and they can still be restored one by one.
export async function backupSources(user: User) {
  const rows = db
    .prepare(
      `SELECT project_slug AS slug, count(*) AS n, max(finished_at) AS last FROM backups
       WHERE status = 'ok' AND project_slug NOT LIKE '%:%' AND project_slug != '_hangar' GROUP BY project_slug ORDER BY project_slug`,
    )
    .all() as { slug: string; n: number; last: string | null }[];
  const out: { slug: string; n: number; last: string | null; bucket?: boolean }[] = rows.filter((r) => {
    const p = getProject(r.slug);
    return user.role === 'admin' || (p && canAccess(user, p));
  });
  if (user.role !== 'admin') return out;
  const known = new Set(out.map((r) => r.slug));
  const inBucket = await agent<{ slugs: string[] }>('GET', '/backups', undefined, 120_000)
    .then((r) => r.slugs ?? [])
    .catch(() => [] as string[]);
  for (const slug of inBucket.filter((x) => !known.has(x)).slice(0, 200)) {
    const list = await bucketBackups(slug).catch(() => [] as BackupRow[]);
    if (list.length) out.push({ slug, n: list.length, last: list[0].finished_at, bucket: true });
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

/** A project's complete backups as the bucket has them (newest first), in the shape of registry rows. */
export async function bucketBackups(slug: string): Promise<BackupRow[]> {
  const l = await agent<{ backups: { prefix: string; complete: boolean; objects: Record<string, number> }[] }>(
    'GET',
    `/backups/${slug}`,
    undefined,
    120_000,
  );
  return l.backups
    .filter((b) => b.complete)
    .map((b, i) => {
      const m = /(\d{4}-\d{2}-\d{2})\/(\d{2})(\d{2})(\d{2})Z$/.exec(b.prefix);
      const at = m ? `${m[1]} ${m[2]}:${m[3]}:${m[4]}` : '';
      return {
        id: -(i + 1),
        project_slug: slug,
        prefix: b.prefix,
        status: 'ok' as const,
        trigger: 'bucket' as const,
        started_at: at,
        finished_at: at,
        bytes: Object.values(b.objects ?? {}).reduce((x, y) => x + Number(y || 0), 0),
        message: '',
      };
    });
}

// ---------------- settings and schedule ----------------

const FREQS: Freq[] = ['off', 'daily', '12h', '6h'];
export type BackupSettings = {
  time: string; // HH:MM UTC of the first run of the day
  frequency: Freq; // default for projects and services
  items: Record<string, Freq>; // "project:<slug>" / "service:<slug>" / "app:<slug>" overrides
  hangar: boolean; // Hangar's own state, daily
};

export function backupSettings(): BackupSettings {
  const saved = JSON.parse(kvGet('backup_settings') ?? '{}') as Partial<BackupSettings>;
  const time = saved.time ?? config.backupTimeUtc;
  return {
    time: /^\d{2}:\d{2}$/.test(time) ? time : '00:30',
    frequency: saved.frequency && FREQS.includes(saved.frequency) ? saved.frequency : 'daily',
    items: saved.items ?? {},
    hangar: saved.hangar !== false,
  };
}

export function setBackupSettings(
  user: User,
  input: { time?: unknown; frequency?: unknown; items?: unknown; hangar?: unknown },
) {
  const cur = backupSettings();
  const next: BackupSettings = { ...cur };
  if (input.time !== undefined) {
    if (typeof input.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time))
      throw new HttpError(400, 'BACKUP_TIME_INVALID');
    next.time = input.time;
  }
  if (input.frequency !== undefined) {
    if (!FREQS.includes(input.frequency as Freq)) throw new HttpError(400, 'BACKUP_FREQUENCY_INVALID');
    next.frequency = input.frequency as Freq;
  }
  if (input.items !== undefined) {
    if (!input.items || typeof input.items !== 'object') throw new HttpError(400, 'LIST_INVALID');
    next.items = {};
    for (const [k, v] of Object.entries(input.items as Record<string, unknown>)) {
      if (!/^(project|service|app):[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(k))
        throw new HttpError(400, 'BACKUP_ITEM_INVALID', { item: k });
      if (v === null || v === 'default') continue;
      if (!FREQS.includes(v as Freq))
        throw new HttpError(400, 'BACKUP_ITEM_FREQUENCY_INVALID', { frequency: String(v) });
      next.items[k] = v as Freq;
    }
  }
  if (input.hangar !== undefined) next.hangar = input.hangar !== false;
  kvSet('backup_settings', JSON.stringify(next));
  audit(user.id, 'backup.settings', '', `${next.time} ${next.frequency} ${Object.keys(next.items).length} custom`);
  return next;
}

export const freqOf = (s: BackupSettings, key: string): Freq => s.items[key] ?? s.frequency;

export { lastSlot };
export type { Freq };

// Backups of this item started since the slot, newest first (backups/schedule.ts isDue).
function attemptsSince(key: string, slot: Date): Attempt[] {
  return db
    .prepare('SELECT status, started_at FROM backups WHERE project_slug = ? AND started_at >= ? ORDER BY id DESC')
    .all(key, sqlTime(slot)) as Attempt[];
}

function lastAttempt(key: string): Date | null {
  const r = db.prepare('SELECT max(started_at) AS at FROM backups WHERE project_slug = ?').get(key) as {
    at: string | null;
  };
  return r.at ? new Date(r.at.replace(' ', 'T') + 'Z') : null;
}

type ServerEnv = { name: string; apps: Record<string, string>; services: Record<string, string> };

// The env files of apps and services on joined servers (they live there, not
// here), asked from each connected server for the slugs the registry puts on
// it. Held in memory only and passed to the main agent, which encrypts them
// into the same tarball. A server that is not connected or does not answer
// is skipped with a warning, so the rest is still backed up. (The CLI's
// `backup nightly` has no connections: there every joined server is skipped.)
//
// Upload apps' code (no Git repo) is too large for the connection: each
// joined server encrypts and uploads its own under this registry backup's
// prefix (agent apps/source-backup.ts); `sources` names what arrived.
async function collectServerEnv(
  prefix: string,
): Promise<{ servers: ServerEnv[]; sources: Record<string, string[]>; warnings: string[] }> {
  const nodes = await import('../servers/nodes.ts');
  const servers: ServerEnv[] = [];
  const sources: Record<string, string[]> = {};
  const warnings: string[] = [];
  for (const s of nodes.listServers()) {
    const slugs = (t: string, where = '') =>
      (
        db.prepare(`SELECT slug FROM ${t} WHERE server_id = ?${where} ORDER BY slug`).all(s.id) as { slug: string }[]
      ).map((r) => r.slug);
    const apps = slugs('apps');
    const services = slugs('services');
    const uploads = slugs('apps', ` AND repo_url = ''`);
    if (!apps.length && !services.length) continue;
    const what = [apps.length && `${apps.length} apps`, services.length && `${services.length} services`]
      .filter(Boolean)
      .join(' and ');
    if (!s.online) {
      warnings.push(
        `server ${s.name} is not connected: the env files of its ${what}${uploads.length ? ` and the uploaded code of ${uploads.length} apps` : ''} are not in this backup`,
      );
      continue;
    }
    try {
      const r = await nodes.agentOn<{ apps?: Record<string, string>; services?: Record<string, string> }>(
        s.id,
        'POST',
        '/backup/env-files',
        { apps, services },
        120_000,
      );
      // Only the slugs that belong there.
      const pick = (got: Record<string, string> | undefined, want: string[]) =>
        Object.fromEntries(Object.entries(got ?? {}).filter(([k, v]) => want.includes(k) && typeof v === 'string'));
      servers.push({ name: s.name, apps: pick(r.apps, apps), services: pick(r.services, services) });
    } catch (e) {
      warnings.push(
        `could not get the env files from server ${s.name} (${(e as Error).message.slice(0, 200)}): the env files of its ${what} are not in this backup`,
      );
    }
    if (!uploads.length) continue;
    try {
      const r = await nodes.agentOn<{
        uploaded?: Record<string, number>;
        skipped?: Record<string, number>;
        failed?: Record<string, string>;
        limit?: number;
      }>(s.id, 'POST', '/backup/app-sources', { apps: uploads, prefix, server: s.name }, 3 * 3600_000);
      const got = Object.keys(r.uploaded ?? {}).filter((k) => uploads.includes(k));
      if (got.length) sources[s.name] = got;
      const mb = (b: number) => Math.round(b / 1e6);
      for (const [slug, bytes] of Object.entries(r.skipped ?? {}))
        warnings.push(
          `${s.name}: the uploaded code of app ${slug} is ${mb(bytes)} MB (limit ${mb(r.limit ?? 0)} MB): not in this backup`,
        );
      for (const [slug, msg] of Object.entries(r.failed ?? {}))
        warnings.push(
          `${s.name}: the uploaded code of app ${slug} could not be backed up (${String(msg).slice(0, 200)})`,
        );
    } catch (e) {
      warnings.push(
        `could not back up the uploaded code from server ${s.name} (${(e as Error).message.slice(0, 200)}): the code of its ${uploads.length} apps is not in this backup`,
      );
    }
  }
  return { servers, sources, warnings };
}

// The prefix of a registry backup (as the agent's stamp() makes it), chosen
// here so joined servers can put their uploaded code under it first.
export function registryPrefix(d = new Date()) {
  const iso = d.toISOString();
  return `_hangar/${iso.slice(0, 10)}/${iso.slice(11, 19).replace(/:/g, '')}Z`;
}

// What a restore would bring back of the registry (apps, services, projects,
// servers, addresses, users...). When it changes, the registry is backed up
// again within the hour instead of waiting for the next night, so an app added
// today is not lost with the server tonight.
function registryFingerprint(): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(registrySummary(db as unknown as Parameters<typeof registrySummary>[0])))
    .digest('hex');
}
const REGISTRY_FP = 'registry_backup_fp';
function registryChanged(): boolean {
  const last = lastAttempt('_hangar');
  if (last && Date.now() - last.getTime() < 3600_000) return false;
  try {
    return kvGet(REGISTRY_FP) !== registryFingerprint();
  } catch (e) {
    log.error('backups', `registry fingerprint: ${(e as Error).message}`);
    return false;
  }
}

async function backupRegistry(): Promise<BackupRow> {
  let fp: string | null = null;
  try {
    fp = registryFingerprint();
  } catch {}
  const id = Number(
    db.prepare(`INSERT INTO backups (project_slug, status, trigger) VALUES ('_hangar', 'running', 'nightly')`).run()
      .lastInsertRowid,
  );
  const nodes = await import('../servers/nodes.ts');
  const tmp = path.join(config.dataDir, 'registry-backup.db');
  fs.rmSync(tmp, { force: true });
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const prefix = registryPrefix();
    const { servers, sources, warnings } = await collectServerEnv(prefix);
    // While failover has the core run elsewhere: the main server fetches the
    // copy and adds its own files, or, if it is lost, only the registry is saved.
    const away = !!config.coreOn;
    const main = nodes.isOnline(null);
    if (!main)
      warnings.push('the main server cannot be reached: its env files and uploaded code are not in this backup');
    const r = await nodes.agentOn<{ prefix: string; bytes: number }>(
      main ? null : config.coreOn,
      'POST',
      '/backup/hangar',
      { servers, prefix, sources, ...(away ? (main ? { fetch: true } : { registryOnly: true }) : {}) },
      30 * 60_000,
    );
    // Done, but possibly without some joined server's files: the message says which.
    db.prepare(
      `UPDATE backups SET status = 'ok', prefix = ?, bytes = ?, message = ?, finished_at = datetime('now') WHERE id = ?`,
    ).run(r.prefix, r.bytes, warnings.join('\n'), id);
    if (fp) kvSet(REGISTRY_FP, fp);
  } catch (e) {
    db.prepare(`UPDATE backups SET status = 'error', message = ?, finished_at = datetime('now') WHERE id = ?`).run(
      (e as Error).message.slice(0, 2000),
      id,
    );
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return db.prepare('SELECT * FROM backups WHERE id = ?').get(id) as BackupRow;
}

async function ping(ok: boolean, detail: string) {
  const url = config.backupPingUrl;
  if (!url) return;
  try {
    await fetch(ok ? url : `${url.replace(/\/+$/, '')}/fail`, {
      method: 'POST',
      body: detail,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    log.error('backups', `backup ping failed: ${(e as Error).message}`);
  }
}

let running_ = false;
export const scheduleRunning = () => running_;

// Back up whatever is due (or everything that is not switched off, with
// `all`). Projects and services in turn, then Hangar's own state.
export async function runDue(all = false) {
  if (running_) return { ran: 0, failures: [] as string[], warnings: [] as string[] };
  running_ = true;
  const failures: string[] = [];
  let ran = 0;
  let services = 0;
  let apps = 0;
  try {
    const s = backupSettings();
    // Not yet backed up since the last slot (a failed attempt is retried with backoff).
    const due = (key: string, row: string) => {
      const f = freqOf(s, key);
      if (f === 'off') return false;
      if (all) return true;
      return isDue(attemptsSince(row, lastSlot(s.time, f)!));
    };
    const projects = db
      .prepare(`SELECT slug FROM projects WHERE status IN ('running', 'stopped') ORDER BY slug`)
      .all() as { slug: string }[];
    for (const { slug } of projects) {
      // A move runs on it: its own backup is the move's (the next run takes this one).
      if (runningMove(db, 'project', slug) || !due(`project:${slug}`, slug)) continue;
      ran++;
      const r = await backupProject(slug, 'nightly').catch(
        (e) => ({ status: 'error', message: (e as Error).message }) as BackupRow,
      );
      if (r.status !== 'ok') failures.push(`${slug}: ${r.message}`);
    }
    const { backupService } = await import('../services/services.ts');
    const svcs = db.prepare(`SELECT slug FROM services WHERE status = 'running' ORDER BY slug`).all() as {
      slug: string;
    }[];
    for (const { slug } of svcs) {
      if (runningMove(db, 'service', slug) || !due(`service:${slug}`, `svc:${slug}`)) continue;
      ran++;
      services++;
      const r = await backupService(slug, 'nightly').catch((e) => ({ status: 'error', message: (e as Error).message }));
      if (r.status !== 'ok') failures.push(`service ${slug}: ${r.message}`);
    }
    // Apps' persistent folders. One whose data has not come back from a
    // disaster is left out: empty folders must not become the newest backup.
    const { backupFolders } = await import('../apps/folders.ts');
    const withFolders = db
      .prepare(
        `SELECT * FROM apps WHERE folders != '[]' AND folders_hold = 0 AND status NOT IN ('new', 'restoring') ORDER BY slug`,
      )
      .all() as App[];
    for (const a of withFolders) {
      if (runningMove(db, 'app', a.slug) || !due(`app:${a.slug}`, `app:${a.slug}`)) continue;
      const r = await backupFolders(a, 'nightly').catch((e) => ({ status: 'error', message: (e as Error).message }));
      if (!r) continue; // not deployed with a folder yet
      ran++;
      apps++;
      if (r.status !== 'ok') failures.push(`app ${a.slug}: ${r.message}`);
    }
    // Taken, but incomplete (a joined server was not reachable).
    const warnings: string[] = [];
    if (s.hangar && (all || ran || isDue(attemptsSince('_hangar', lastSlot(s.time, 'daily')!)) || registryChanged())) {
      const r = await backupRegistry();
      if (r.status !== 'ok') failures.push(`Hangar registry: ${r.message}`);
      else if (r.message) warnings.push(...r.message.split('\n').map((w) => `Hangar registry incomplete: ${w}`));
    }
    if (ran || failures.length || warnings.length) {
      log.info('backups', `${ran} run, ${failures.length} failures, ${warnings.length} warnings`);
      const warnText = warnings.join('\n').slice(0, 1000);
      const link = `${config.panelUrl}/settings/backups`;
      // An incomplete backup goes out with the failures (that event is on by default).
      if (failures.length)
        notify(
          'backup_failed',
          {
            title: notifyT('backups:nightly.failed.title', { count: failures.length }),
            text: `${failures.join('\n').slice(0, 1500)}${warnText ? `\n\n${warnText}` : ''}`,
            severity: 'critical',
            icon: '❌',
            link,
            fields: [
              { name: notifyT('backups:fields.taken'), value: String(ran - failures.length) },
              { name: notifyT('backups:fields.errors'), value: String(failures.length) },
            ],
          },
          { key: 'scheduled', everyMs: 3600_000 },
        );
      else if (warnings.length)
        notify(
          'backup_failed',
          { title: notifyT('backups:nightly.incomplete.title'), text: warnText, severity: 'warn', icon: '⚠️', link },
          { key: 'scheduled', everyMs: 3600_000 },
        );
      else
        notify(
          'backup_ok',
          {
            title: notifyT('backups:nightly.ok.title', {
              list:
                [
                  notifyT('backups:parts.projects', { count: ran - services - apps }),
                  services ? notifyT('backups:parts.services', { count: services }) : '',
                  apps ? notifyT('backups:parts.apps', { count: apps }) : '',
                ]
                  .filter(Boolean)
                  .join(', ') + (s.hangar ? ` + ${notifyT('backups:parts.registry')}` : ''),
            }),
            severity: 'ok',
            icon: '💾',
            link,
          },
          { key: 'scheduled-ok', everyMs: 3600_000 },
        );
      await ping(failures.length === 0, [...failures, ...warnings].join('\n') || `${ran} backups ok`);
    }
    return { ran, failures, warnings };
  } finally {
    running_ = false;
  }
}

// Everything now (CLI `backup nightly`, the panel's "Back up everything now").
export const runNightly = () => runDue(true);

// After `./hangar restore-all`, the joined servers' env files from the
// registry backup wait on this server (the agent's restore/servers) until
// their server connects. That server then gets back the env files it is
// missing (nothing it has is overwritten); a service it no longer has is
// created again with its old passwords (its data comes back from its own
// backups, which need the private key); and the kept copies are removed.
// A server that has none of its projects and services (a new machine in
// place of a lost one: both servers were lost) is left empty: creating empty
// services there would only block its rebuild (dr.ts startRebuild), which
// brings them back with their data. Their .env files are staged there for it.
const puttingBack = new Set<number>();
export async function putBackServerEnv(serverId: number) {
  if (puttingBack.has(serverId)) return;
  puttingBack.add(serverId);
  try {
    const kept = await agent<{ apps?: Record<string, string>; services?: Record<string, string> }>(
      'GET',
      '/restore/server-env',
      undefined,
      60_000,
    );
    const mine = (table: 'apps' | 'services', got: Record<string, string> | undefined) =>
      Object.fromEntries(
        Object.entries(got ?? {}).filter(
          ([slug]) =>
            (
              db.prepare(`SELECT server_id FROM ${table} WHERE slug = ?`).get(slug) as
                { server_id: number | null } | undefined
            )?.server_id === serverId,
        ),
      );
    const apps = mine('apps', kept.apps);
    const services = mine('services', kept.services);
    if (!Object.keys(apps).length && !Object.keys(services).length) return;
    const nodes = await import('../servers/nodes.ts');
    const r = await nodes.agentOn<{ apps?: Record<string, string>; services?: Record<string, string> }>(
      serverId,
      'PUT',
      '/restore/env-files',
      { apps, services },
      120_000,
    );
    // Not brought back with its data: held (recovery_hold) until it is
    // restored or started by hand, whatever its status says.
    const set = (id: number, status: string, msg: string) =>
      db
        .prepare('UPDATE services SET status = ?, status_message = ?, recovery_hold = 1 WHERE id = ?')
        .run(status, publicDetail(msg, 2000), id);
    const { getService } = await import('../services/services.ts');
    const name = nodes.serverName(serverId) ?? String(serverId);
    const registered = (t: 'projects' | 'services') =>
      (db.prepare(`SELECT slug FROM ${t} WHERE server_id = ?`).all(serverId) as { slug: string }[]).map((x) => x.slug);
    const [hasP, hasS] = await Promise.all([
      nodes
        .agentOn<{ projects?: string[] }>(serverId, 'GET', '/projects', undefined, 60_000)
        .then((x) => x.projects ?? []),
      nodes
        .agentOn<{ services?: string[] }>(serverId, 'GET', '/services', undefined, 60_000)
        .then((x) => x.services ?? []),
    ]);
    const blank =
      !registered('projects').some((x) => hasP.includes(x)) && !registered('services').some((x) => hasS.includes(x));
    let created = 0;
    let waiting = 0;
    const missing: Service[] = [];
    for (const [slug, state] of Object.entries(r.services ?? {})) {
      const s = state === 'staged' ? getService(slug) : undefined;
      if (!s) continue;
      if (blank) {
        set(
          s.id,
          'error',
          `Disaster recovery: server ${name} has none of its projects and services (a new machine). Rebuild it from the backups (Settings → Backups → Rebuild a lost server) to bring this service back with its data.`,
        );
        waiting++;
        continue;
      }
      // Held before it exists again: no proxy sync between its creation and
      // its "error" may serve or open it. Created on 127.0.0.1 (agent
      // createService), and the registry says so.
      db.prepare(`UPDATE services SET status = 'creating', recovery_hold = 1, public = 0 WHERE id = ?`).run(s.id);
      missing.push(s);
    }
    // The server's proxy may still have their addresses (the sync when it
    // connected): they go first, and nothing is created until that proxy
    // confirms they are gone (nginx reloads after the sync returns, or fails to).
    let withdrawn = '';
    if (missing.length)
      withdrawn = await syncProxy().then(
        async (x) =>
          x.failed.find((f) => f.server === serverId)?.message ??
          (await confirmWithdrawn(serverId, heldDomains(serverId)).then(
            () => '',
            (e) => (e as Error).message || 'not confirmed',
          )),
        (e) => (e as Error).message || 'proxy sync failed',
      );
    for (const s of missing) {
      if (withdrawn) {
        set(
          s.id,
          'error',
          `Disaster recovery: the service was not on this server, and it was not created again because the proxy there did not confirm that it no longer serves its address (${withdrawn.slice(0, 300)}). Restore it from Backups.`,
        );
        continue;
      }
      try {
        await nodes.agentOn(
          serverId,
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
        // Empty: stopped and kept out of the scheduled backups ("error") so
        // that no app writes into it and no empty backup becomes the newest,
        // until its data is restored or someone starts it to accept it empty.
        const stopped = await nodes
          .agentOn(serverId, 'POST', `/services/${s.slug}/actions/stop`, undefined, 10 * 60_000)
          .then(
            () => true,
            () => false,
          );
        set(
          s.id,
          'error',
          `Disaster recovery: the service was not on this server, so it was created EMPTY${stopped ? ' and stopped' : ''} with its old passwords. Restore its data from Backups, or start it to accept it empty.`,
        );
        created++;
      } catch (e) {
        set(s.id, 'error', `Disaster recovery: could not be created again: ${(e as Error).message.slice(0, 500)}`);
      }
    }
    await agent(
      'POST',
      '/restore/server-env/forget',
      { apps: Object.keys(r.apps ?? {}), services: Object.keys(r.services ?? {}) },
      60_000,
    );
    const written = Object.values(r.apps ?? {}).filter((x) => x === 'written').length;
    audit(
      null,
      'hangar.restore_env',
      name,
      `${written} app env files put back, ${created} services created again${waiting ? `, ${waiting} left empty until the server is restored from backups` : ''}`,
    );
    log.info(
      'backups',
      `server ${serverId}: ${written} app env file(s) put back, ${created} service(s) created again, ${waiting} left until the server is restored from backups`,
    );
    if (created) await syncProxy().catch((e) => log.error('backups', `proxy sync failed: ${(e as Error).message}`));
  } catch (e) {
    log.error('backups', `server ${serverId}: putting back env files failed: ${(e as Error).message}`);
  } finally {
    puttingBack.delete(serverId);
  }
}

export function startBackupScheduler() {
  void import('../servers/nodes.ts').then((n) => n.onNodeHello((id) => void putBackServerEnv(id)));
  // An agent that does not answer is not "backups off": after 15 minutes of
  // that, the backup channels hear about it (scheduled backups are not running).
  let unknownSince: number | null = null;
  const tick = async () => {
    const st = await backupStatus();
    if (st.unavailable) {
      unknownSince ??= Date.now();
      if (Date.now() - unknownSince >= 15 * 60_000)
        notify(
          'backup_failed',
          {
            title: notifyT('backups:status.unavailable.title'),
            text: notifyT('backups:status.unavailable.text', {
              minutes: Math.round((Date.now() - unknownSince) / 60_000),
            }),
            severity: 'critical',
            icon: '❌',
            link: `${config.panelUrl}/settings/backups`,
          },
          { key: 'status-unavailable', everyMs: 6 * 3600_000 },
        );
      return;
    }
    unknownSince = null;
    if (!st.configured) return;
    // A rehearsal copy must not write backups into the live bucket.
    if (inRehearsal()) return heldBack('scheduled backups');
    // Not while restore-all is bringing things back (recover.ts): a registry
    // backup now would record the half-restored state as the newest.
    if (kvGet(RESTORE_ALL_KEY)) return;
    await runDue(false).catch((e) => log.error('backups', `scheduled backups: ${(e as Error).message}`));
  };
  setInterval(() => void tick(), 5 * 60_000).unref();
  setTimeout(() => void tick(), 90_000).unref();
}

// ---------------- restore ----------------

export async function restoreFromBackup(
  user: User,
  input: {
    source?: unknown;
    name?: unknown;
    slug?: unknown;
    domain?: unknown;
    keepKeys?: unknown;
    identity?: unknown;
    server?: unknown;
  },
): Promise<Project> {
  const source = typeof input.source === 'string' ? input.source : '';
  const m = /^([a-z][a-z0-9-]{1,30}[a-z0-9])\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.exec(source);
  if (!m) throw new HttpError(400, 'BACKUP_INVALID');
  const srcProject = getProject(m[1]);
  if (user.role !== 'admin' && !(srcProject && canAccess(user, srcProject)))
    throw new HttpError(404, 'BACKUP_NOT_FOUND');
  // A backup this registry recorded; for an admin also one only the bucket
  // has (restoring without the registry backup), if it is complete there.
  if (
    !db.prepare(`SELECT 1 FROM backups WHERE prefix = ? AND status = 'ok'`).get(source) &&
    !(
      user.role === 'admin' &&
      (await bucketBackups(m[1]).catch(() => [] as BackupRow[])).some((b) => b.prefix === source)
    )
  )
    throw new HttpError(404, 'BACKUP_NOT_FOUND');
  if (typeof input.identity !== 'string' || !input.identity.includes('AGE-SECRET-KEY-1'))
    throw new HttpError(400, 'BACKUP_KEY_REQUIRED');
  const v = validateNew(input);
  // The new project can go to any server (default: the main one); its agent
  // fetches the backup from the target itself (backup settings are shared).
  // It belongs to the original's owner: their quota.
  const owner = srcProject?.owner_id ?? user.id;
  const quota = await import('../users/quotas.ts');
  const server = quota.serverFor(owner, input.server);
  const { cpus } = await quota.enforce(user, owner, {
    kind: 'project',
    slug: v.slug,
    isNew: true,
    server,
    memMb: await quota.projectEstimateMb(srcProject?.components ?? null),
    domains: [v.domain],
    disk: true,
  });
  const port = await allocatePort([], server);
  const res = db
    .prepare(
      `INSERT INTO projects (slug, name, domain, gw_port, owner_id, status, server_id, cpus) VALUES (?, ?, ?, ?, ?, 'restoring', ?, ?)`,
    )
    .run(v.slug, v.name, v.domain, port, owner, server, cpus ?? null);
  const id = Number(res.lastInsertRowid);
  audit(user.id, 'project.restore', v.slug, source);
  const identity = input.identity;
  const keepKeys = input.keepKeys === true;
  trackJob(
    v.slug,
    (async () => {
      try {
        const r = await agent<{ report: string[]; warnings: string }>(
          'POST',
          `/projects/${v.slug}/restore`,
          { source, identity, gwPort: port, publicUrl: publicUrl({ domain: v.domain, gw_port: port }), keepKeys },
          6 * 3600_000,
        );
        setStatus(id, 'running', `Restored from a backup (${source}): ${r.report.join('; ')}`);
        // The owner's CPU cap (the backup's .env may carry another one).
        if (cpus)
          await agent('PUT', `/projects/${v.slug}/limits`, { cpus: String(cpus) }, 15 * 60_000).catch((e) =>
            log.error('backups', `limits ${v.slug}: ${(e as Error).message}`),
          );
        await syncProxy().catch((e) => log.error('backups', `proxy sync failed: ${e.message}`));
      } catch (e) {
        // Keep the row so the panel shows why; deleting it cleans up.
        setStatus(id, 'error', `Restore failed: ${(e as Error).message}`);
        audit(user.id, 'project.restore.failed', v.slug, (e as Error).message.slice(0, 500));
      }
    })(),
  );
  return getProject(v.slug)!;
}
