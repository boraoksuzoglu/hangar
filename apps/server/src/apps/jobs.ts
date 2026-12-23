// App jobs: cron jobs ("every night at 03:00 run npm run cleanup") and
// background workers ("node worker.js", always running), both from the
// app's live image with the same env. Workers follow every deploy.

import { agent } from '../lib/agent.ts';
import { audit, db, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { notify } from '../monitoring/notify.ts';
import { notifyT } from '../lib/locale.ts';
import { heldForMove, linkedServices, liveSite, recoveryBlockers, supabaseEnv, type App } from './apps.ts';
import { serviceEnvFor } from '../services/services.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { heldBack, inRehearsal } from '../backups/rehearsal.ts';

export type Job = {
  id: number;
  app_id: number;
  kind: 'cron' | 'worker';
  name: string;
  command: string;
  schedule: string;
  tz: string;
  enabled: number;
  memory: string;
  last_run: string | null;
  last_status: string;
  last_output: string;
};

// ---- cron expressions: minute hour day-of-month month day-of-week ----

function field(spec: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of spec.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    let [lo, hi] = m[1] === '*' ? [min, max] : (m[1].split('-').map(Number).concat([]) as number[]);
    if (hi === undefined) hi = m[2] ? max : lo;
    const step = m[2] ? Number(m[2]) : 1;
    if (lo < min || hi > max || lo > hi || step < 1) return null;
    for (let v = lo; v <= hi; v += step) out.add(v === 7 && max === 7 ? 0 : v);
  }
  return out;
}

const ALIASES: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
};

export function parseCron(expr: string) {
  const e = ALIASES[expr.trim()] ?? expr.trim();
  const parts = e.split(/\s+/);
  if (parts.length !== 5) return null;
  const f = [
    field(parts[0], 0, 59),
    field(parts[1], 0, 23),
    field(parts[2], 1, 31),
    field(parts[3], 1, 12),
    field(parts[4], 0, 7),
  ];
  if (f.some((x) => !x)) return null;
  return {
    min: f[0]!,
    hour: f[1]!,
    dom: f[2]!,
    mon: f[3]!,
    dow: f[4]!,
    domAny: parts[2] === '*',
    dowAny: parts[4] === '*',
  };
}

function partsIn(d: Date, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      minute: 'numeric',
      hour: 'numeric',
      day: 'numeric',
      month: 'numeric',
      weekday: 'short',
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return {
    min: Number(p.minute),
    hour: Number(p.hour),
    dom: Number(p.day),
    mon: Number(p.month),
    dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday),
  };
}

export function cronMatches(expr: string, tz: string, d: Date) {
  const c = parseCron(expr);
  if (!c) return false;
  const t = partsIn(d, tz);
  const day =
    c.domAny && c.dowAny
      ? true
      : c.domAny
        ? c.dow.has(t.dow)
        : c.dowAny
          ? c.dom.has(t.dom)
          : c.dom.has(t.dom) || c.dow.has(t.dow);
  return c.min.has(t.min) && c.hour.has(t.hour) && c.mon.has(t.mon) && day;
}

export function nextRuns(expr: string, tz: string, n = 3) {
  const out: string[] = [];
  let t = Math.ceil(Date.now() / 60_000) * 60_000;
  for (let i = 0; i < 366 * 24 * 60 && out.length < n; i++, t += 60_000)
    if (cronMatches(expr, tz, new Date(t))) out.push(new Date(t).toISOString());
  return out;
}

// ---- CRUD ----

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

function validTz(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function listJobs(a: App): Job[] {
  return db.prepare('SELECT * FROM app_jobs WHERE app_id = ? ORDER BY kind, name').all(a.id) as Job[];
}

function getJob(a: App, id: number) {
  const j = db.prepare('SELECT * FROM app_jobs WHERE id = ? AND app_id = ?').get(id, a.id) as Job | undefined;
  if (!j) throw new HttpError(404, 'JOB_NOT_FOUND');
  return j;
}

function validated(input: Record<string, unknown>, cur?: Job) {
  const kind = (cur?.kind ?? str(input.kind)) as Job['kind'];
  if (!['cron', 'worker'].includes(kind)) throw new HttpError(400, 'JOB_KIND_INVALID');
  const name = cur?.name ?? str(input.name).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(name)) throw new HttpError(400, 'JOB_NAME_INVALID');
  const command = input.command !== undefined ? str(input.command) : (cur?.command ?? '');
  if (!command || command.length > 4000) throw new HttpError(400, 'JOB_COMMAND_REQUIRED');
  const memory = input.memory !== undefined ? str(input.memory).toLowerCase() : (cur?.memory ?? '256m');
  if (!/^\d{2,5}m$|^\d{1,2}g$/.test(memory)) throw new HttpError(400, 'JOB_MEMORY_FORMAT_INVALID');
  let schedule = '';
  let tz = 'UTC';
  if (kind === 'cron') {
    schedule = input.schedule !== undefined ? str(input.schedule) : (cur?.schedule ?? '');
    if (!parseCron(schedule)) throw new HttpError(400, 'JOB_SCHEDULE_INVALID');
    tz = input.tz !== undefined ? str(input.tz) : (cur?.tz ?? 'UTC');
    if (!validTz(tz)) throw new HttpError(400, 'JOB_TIMEZONE_INVALID');
  }
  const enabled = input.enabled !== undefined ? input.enabled === true : cur ? !!cur.enabled : true;
  return { kind, name, command, memory, schedule, tz, enabled };
}

// A static site served by the proxy has no runtime to run commands in.
function noStatic(a: App) {
  if (liveSite(a).static) throw new HttpError(400, 'JOB_STATIC_SITE');
}

// A worker runs all the time: its memory counts toward the owner's quota.
async function checkWorker(user: User, a: App, id: number, v: { kind: string; memory: string; enabled: boolean }) {
  if (v.kind !== 'worker') return;
  const quota = await import('../users/quotas.ts');
  await quota.enforce(user, a.owner_id, {
    kind: 'app',
    slug: a.slug,
    memMb: quota.appMemAfter(a, { worker: { id, mb: v.enabled ? quota.memMb(v.memory) : 0 } }),
  });
}

export async function createJob(user: User, a: App, input: Record<string, unknown>) {
  noStatic(a);
  // A move's write freeze: its workers are not started or changed meanwhile.
  if (heldForMove(a)) throw new HttpError(409, 'APP_MOVING');
  const v = validated(input);
  if (db.prepare('SELECT 1 FROM app_jobs WHERE app_id = ? AND name = ?').get(a.id, v.name))
    throw new HttpError(409, 'JOB_NAME_TAKEN');
  await checkWorker(user, a, 0, v);
  const id = Number(
    db
      .prepare(
        'INSERT INTO app_jobs (app_id, kind, name, command, schedule, tz, enabled, memory) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(a.id, v.kind, v.name, v.command, v.schedule, v.tz, v.enabled ? 1 : 0, v.memory).lastInsertRowid,
  );
  audit(user.id, `app.job.create`, a.slug, `${v.kind} ${v.name}`);
  if (v.kind === 'worker') await syncWorkers(a);
  return getJob(a, id);
}

export async function updateJob(user: User, a: App, id: number, input: Record<string, unknown>) {
  const cur = getJob(a, id);
  if (heldForMove(a)) throw new HttpError(409, 'APP_MOVING');
  const v = validated(input, cur);
  await checkWorker(user, a, id, v);
  db.prepare('UPDATE app_jobs SET command = ?, schedule = ?, tz = ?, enabled = ?, memory = ? WHERE id = ?').run(
    v.command,
    v.schedule,
    v.tz,
    v.enabled ? 1 : 0,
    v.memory,
    id,
  );
  audit(user.id, 'app.job.update', a.slug, cur.name);
  if (cur.kind === 'worker') await syncWorkers(a);
  return getJob(a, id);
}

export async function deleteJob(user: User, a: App, id: number) {
  const cur = getJob(a, id);
  if (heldForMove(a)) throw new HttpError(409, 'APP_MOVING');
  db.prepare('DELETE FROM app_jobs WHERE id = ?').run(id);
  audit(user.id, 'app.job.delete', a.slug, cur.name);
  if (cur.kind === 'worker') await syncWorkers(a);
}

// ---- running ----

async function liveContext(a: App) {
  const live = a.live_deployment_id
    ? (db.prepare('SELECT image, static FROM deployments WHERE id = ?').get(a.live_deployment_id) as
        { image: string | null; static: number } | undefined)
    : undefined;
  if (!live?.image || live.static === 1) return null;
  const linked = await serviceEnvFor(linkedServices(a));
  // The app's CPU limit applies to its jobs and workers too (only sent when set).
  return {
    image: live.image,
    extraEnv: { ...(await supabaseEnv(a)), ...linked.env },
    networks: linked.networks,
    ...(a.cpus ? { cpus: a.cpus } : {}),
  };
}

const runningJobs = new Set<number>();

export async function runJobNow(user: User | null, a: App, id: number) {
  const j = getJob(a, id);
  if (j.kind !== 'cron') throw new HttpError(400, 'JOB_RUN_CRON_ONLY');
  noStatic(a);
  if (runningJobs.has(j.id)) throw new HttpError(409, 'JOB_RUNNING');
  // A move's write freeze: nothing of the app runs until it is over.
  if (heldForMove(a)) throw new HttpError(409, 'APP_MOVING');
  if (inRehearsal()) throw new HttpError(409, 'REHEARSAL_APPS_HELD');
  // Not against a database disaster recovery did not bring back (it may be
  // empty) until someone restored or accepted it (deploys.ts recoveryHold).
  const held = recoveryBlockers(a);
  if (held.length) throw new HttpError(409, 'APP_RECOVERY_INCOMPLETE', { what: held.join(', ') });
  const ctx = await liveContext(a);
  if (!ctx) throw new HttpError(409, 'APP_NOT_LIVE');
  // Asked again after the await, right before the job counts as running: a
  // move that began meanwhile (it looked at runningJobs) must not see one
  // start behind its back.
  if (runningJobs.has(j.id)) throw new HttpError(409, 'JOB_RUNNING');
  if (heldForMove(a)) throw new HttpError(409, 'APP_MOVING');
  if (user) audit(user.id, 'app.job.run', a.slug, j.name);
  runningJobs.add(j.id);
  db.prepare(`UPDATE app_jobs SET last_run = datetime('now'), last_status = 'running' WHERE id = ?`).run(j.id);
  try {
    const r = await agent<{ code: number; output: string; timedOut: boolean; durationMs: number }>(
      'POST',
      `/apps/${a.slug}/jobs/run`,
      { ...ctx, name: j.name, command: j.command, memory: j.memory, timeoutS: 3600 },
      2 * 3600_000,
    );
    const status = r.timedOut ? 'timeout' : r.code === 0 ? 'ok' : `exit ${r.code}`;
    db.prepare('UPDATE app_jobs SET last_status = ?, last_output = ? WHERE id = ?').run(
      status,
      r.output.slice(-8000),
      j.id,
    );
    if (status !== 'ok')
      notify(
        'job_failed',
        `⚠️ ${notifyT('apps:jobFailed', { app: a.name, job: j.name, status })}\n<pre>${r.output.slice(-600).replace(/</g, '&lt;')}</pre>`,
        { key: `job:${j.id}` },
      );
    return { status, ...r };
  } catch (e) {
    db.prepare('UPDATE app_jobs SET last_status = ?, last_output = ? WHERE id = ?').run(
      'error',
      (e as Error).message,
      j.id,
    );
    throw e;
  } finally {
    runningJobs.delete(j.id);
  }
}

// Worker changes of one app go out one at a time, each deciding from the
// registry as it is when its turn comes: a sync that read the app before a
// move's freeze (or before a recovery hold) cannot start workers after it.
const workerTurns = new Map<number, Promise<unknown>>();
function inTurn<T>(appId: number, fn: () => Promise<T>): Promise<T> {
  const run = (workerTurns.get(appId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  workerTurns.set(appId, tail);
  void tail.then(() => {
    if (workerTurns.get(appId) === tail) workerTurns.delete(appId);
  });
  return run;
}

/**
 * Workers of an app, after a deploy, a change or stop/start. None run while
 * the app is stopped, in a rehearsal copy, or while its project or a linked
 * service is being restored or was not brought back by disaster recovery
 * (recoveryBlockers). A move owns the workers of the apps it holds: only
 * its own calls (`move`) change them then.
 */
export function syncWorkers(a: Pick<App, 'id' | 'slug'>, opts: { move?: boolean } = {}) {
  return inTurn(a.id, async () => {
    const read = () => db.prepare('SELECT * FROM apps WHERE id = ?').get(a.id) as App | undefined;
    let fresh = read();
    if (!fresh || (!opts.move && heldForMove(fresh))) return;
    const runs = (x: App) => x.status !== 'stopped' && !inRehearsal() && !recoveryBlockers(x, opts).length;
    let ctx = runs(fresh) ? await liveContext(fresh) : null;
    // Read again after the await: what changed meanwhile decides.
    fresh = read();
    if (!fresh || (!opts.move && heldForMove(fresh))) return;
    if (!runs(fresh)) ctx = null;
    const workers = db
      .prepare(`SELECT name, command, memory FROM app_jobs WHERE app_id = ? AND kind = 'worker' AND enabled = 1`)
      .all(a.id) as { name: string; command: string; memory: string }[];
    return agent('PUT', `/apps/${fresh.slug}/workers`, ctx ? { ...ctx, workers } : { workers: [] }, 10 * 60_000);
  });
}

/** The app's cron jobs running now (names). */
export function runningJobsOf(a: Pick<App, 'id'>): string[] {
  return (
    db.prepare(`SELECT id, name FROM app_jobs WHERE app_id = ? AND kind = 'cron'`).all(a.id) as {
      id: number;
      name: string;
    }[]
  )
    .filter((j) => runningJobs.has(j.id))
    .map((j) => j.name);
}

/**
 * Removes every worker of the app (a move's write freeze); throws if one is
 * still there, or if a cron job of it is running on its server (also one
 * started before a restart of the core).
 */
export async function stopWorkers(a: App) {
  // In turn with syncWorkers: one already under way finishes first.
  const r = await inTurn(a.id, () =>
    agent<{ workers?: { name: string }[]; jobs?: string[] }>(
      'PUT',
      `/apps/${a.slug}/workers`,
      { workers: [] },
      10 * 60_000,
    ),
  );
  const left = (r?.workers ?? []).map((w) => w.name);
  if (left.length) throw new Error(`the workers of ${a.slug} did not stop: ${left.join(', ')}`);
  if (r?.jobs?.length) throw new Error(`a cron job of ${a.slug} is still running (${r.jobs.join(', ')})`);
}

export const workerStatus = (a: App) =>
  agent<{ workers: { name: string; state: string; status: string }[] }>('GET', `/apps/${a.slug}/workers`);
export const workerLogs = (a: App, name: string, lines: number) =>
  agent<{ text: string }>('GET', `/apps/${a.slug}/workers/${encodeURIComponent(name)}/logs?lines=${lines}`);

export function startJobScheduler() {
  let lastMinute = 0;
  setInterval(() => {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute === lastMinute) return;
    // A rehearsal copy runs no app cron jobs (they would act on the world: mails, payments, APIs).
    if (inRehearsal()) return heldBack('app cron jobs');
    lastMinute = minute;
    const now = new Date(minute * 60_000);
    const due = db
      .prepare(
        `SELECT j.*, a.slug AS app_slug FROM app_jobs j JOIN apps a ON a.id = j.app_id JOIN deployments d ON d.id = a.live_deployment_id
               WHERE j.kind = 'cron' AND j.enabled = 1 AND a.status != 'stopped' AND d.static = 0`,
      )
      .all() as (Job & { app_slug: string })[];
    for (const j of due) {
      if (!cronMatches(j.schedule, j.tz, now) || runningJobs.has(j.id)) continue;
      const a = db.prepare('SELECT * FROM apps WHERE id = ?').get(j.app_id) as App;
      runJobNow(null, a, j.id).catch((e) => log.error('jobs', `job ${j.app_slug}/${j.name}: ${(e as Error).message}`));
    }
  }, 10_000).unref();
}
