// Restore drill: proves that everything can be
// brought back after losing a server, without touching anything live and
// without a second server. The newest backup of everything is opened in
// throwaway containers on the server it belongs to (agent backups/drill.ts), checked
// and removed:
//   - Hangar's own backup: decrypted, unpacked, its registry opened and
//     compared with the live one (counts, schema version, what it lacks).
//   - Supabase projects: database restored into a throwaway Postgres and
//     compared with the backup's own counts and the live database; Storage
//     files unpacked and counted; the settings archive listed.
//   - Services: Postgres (pg_restore), MongoDB (mongorestore), Redis (RDB
//     loaded into a throwaway Redis), volume archives unpacked.
//   - Apps: does the registry backup hold what a redeploy needs (Git source
//     or the uploaded code, env, secret files' key, addresses)? The backup of
//     their persistent folders is unpacked and its files counted.
// Every step is timed; the report estimates the total recovery time.
//
// The private key follows the verification's rules (verify.ts): pasted for
// this run (held in memory only while it runs), or the key the admin chose
// to keep for the weekly verification. It is never logged or stored by the
// drill, and never part of a report. One drill at a time; it does not run
// alongside a verification.

import crypto from 'node:crypto';
import { config } from '../lib/config.ts';
import { audit, db, kvGet, kvSet, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { notify } from '../monitoring/notify.ts';
import { notifyT } from '../lib/locale.ts';
import { isKey, storedIdentity, verifyRunning } from './verify.ts';
import { backupSettings, backupStatus, freqOf } from './backups.ts';
import * as nodes from '../servers/nodes.ts';
import * as P from '../../../agent/src/backups/drill-plan.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { heldBack, inRehearsal } from './rehearsal.ts';

type Trigger = 'manual' | 'monthly' | 'mcp';
export type DrillItem = {
  key: string;
  kind: P.ItemKind;
  slug: string;
  name: string;
  // Where it lives, and where the drill opened it (null: not opened).
  server: string;
  ranOn: string | null;
  source: string | null;
  backupAt: string | null;
  level: P.Level | 'skipped';
  checks: P.DrillCheck[];
  durations: P.Durations;
  bytes: number;
};
export type DrillReport = {
  id: string;
  trigger: Trigger;
  by: string | null;
  keySource: 'pasted' | 'stored';
  startedAt: string;
  finishedAt: string | null;
  level: P.Level | 'cancelled' | 'interrupted';
  durationMs: number;
  items: DrillItem[];
  space: { server: string; free: number; needed: number; reserve: number; missingImages: string[] }[];
  estimate: ReturnType<typeof P.estimateRecovery> | null;
  summary: string;
};
type Stored = {
  monthly: boolean;
  reports: DrillReport[];
  lastAttempt?: string;
  current?: { id: string; startedAt: string; trigger: Trigger; by: string | null; keySource: 'pasted' | 'stored' };
};

// Reports kept (newest first).
export const KEEP_REPORTS = 10;
export const RUNBOOK_URL = config.runbookUrl;

const load = (): Stored => JSON.parse(kvGet('restore_drill') ?? '{"monthly":false,"reports":[]}') as Stored;
const save = (s: Stored) => kvSet('restore_drill', JSON.stringify(s));

type Planned = DrillItem & { serverId: number | null; template?: string };
let running: {
  report: DrillReport;
  plan: Planned[];
  done: number;
  current: string | null;
  cancelled: boolean;
  servers: (number | null)[];
  at: number | null | undefined;
} | null = null;

export const drillRunning = () => running !== null;

const zero = (): P.Durations => ({ downloadMs: 0, decryptMs: 0, restoreMs: 0 });
const label = (id: number | null) => (id ? (nodes.serverName(id) ?? `#${id}`) : nodes.mainLabel());

// ---------------- plan ----------------

function latest(key: string, since = '') {
  return db
    .prepare(
      `SELECT prefix, bytes FROM backups WHERE project_slug = ? AND status = 'ok' AND prefix IS NOT NULL AND started_at >= ? ORDER BY id DESC LIMIT 1`,
    )
    .get(key, since) as { prefix: string; bytes: number } | undefined;
}

function plan(): Planned[] {
  const out: Planned[] = [];
  const settings = backupSettings();
  const base = (p: Partial<Planned> & Pick<Planned, 'key' | 'kind' | 'slug' | 'name'>): Planned => ({
    server: label(p.serverId ?? null),
    serverId: null,
    ranOn: null,
    source: null,
    backupAt: null,
    level: 'ok',
    checks: [],
    durations: zero(),
    bytes: 0,
    ...p,
  });
  const missing = (key: string, what: string): P.DrillCheck =>
    freqOf(settings, key) === 'off'
      ? { name: 'backup', level: 'warn', detail: `backups are off: ${what} would not come back` }
      : { name: 'backup', level: 'error', detail: `no successful backup: ${what} would not come back` };

  const reg = latest('_hangar');
  out.push(
    base({
      key: 'registry',
      kind: 'registry',
      slug: '_hangar',
      name: 'Hangar registry',
      source: reg?.prefix ?? null,
      bytes: reg?.bytes ?? 0,
      ...(reg
        ? {}
        : {
            level: 'error',
            checks: [
              {
                name: 'backup',
                level: 'error',
                detail: settings.hangar
                  ? 'the Hangar registry has no successful backup'
                  : '"Also back up Hangar\'s settings" is off: if the server is lost, users, settings and env files would not come back',
              },
            ],
          }),
    }),
  );
  for (const p of db
    .prepare(`SELECT slug, name, server_id FROM projects WHERE status IN ('running', 'stopped', 'error') ORDER BY slug`)
    .all() as {
    slug: string;
    name: string;
    server_id: number | null;
  }[]) {
    const b = latest(p.slug);
    out.push(
      base({
        key: `project:${p.slug}`,
        kind: 'project',
        slug: p.slug,
        name: p.name,
        serverId: p.server_id,
        source: b?.prefix ?? null,
        bytes: b?.bytes ?? 0,
        ...(b ? {} : { checks: [missing(`project:${p.slug}`, 'the database and files')] }),
      }),
    );
  }
  for (const s of db
    .prepare(
      `SELECT slug, name, template, server_id FROM services WHERE status IN ('running', 'stopped', 'error') ORDER BY slug`,
    )
    .all() as {
    slug: string;
    name: string;
    template: string;
    server_id: number | null;
  }[]) {
    const b = latest(`svc:${s.slug}`);
    out.push(
      base({
        key: `service:${s.slug}`,
        kind: 'service',
        slug: s.slug,
        name: s.name,
        serverId: s.server_id,
        template: s.template,
        source: b?.prefix ?? null,
        bytes: b?.bytes ?? 0,
        ...(b ? {} : { checks: [missing(`service:${s.slug}`, 'its data')] }),
      }),
    );
  }
  for (const a of db
    .prepare(`SELECT slug, name, server_id, folders, created_at, live_deployment_id FROM apps ORDER BY slug`)
    .all() as {
    slug: string;
    name: string;
    server_id: number | null;
    folders: string;
    created_at: string;
    live_deployment_id: number | null;
  }[]) {
    const keeps = a.folders !== '[]';
    const b = keeps ? latest(`app:${a.slug}`, a.created_at) : undefined;
    out.push(
      base({
        key: `app:${a.slug}`,
        kind: 'app',
        slug: a.slug,
        name: a.name,
        serverId: a.server_id,
        source: b?.prefix ?? null,
        bytes: b?.bytes ?? 0,
        // Not deployed yet: nothing in its folders.
        ...(keeps && !b && a.live_deployment_id
          ? { checks: [missing(`app:${a.slug}`, 'the files in its persistent folders')] }
          : {}),
      }),
    );
  }
  for (const i of out) if (i.checks.length) i.level = P.levelOf(i.checks);
  return out;
}

// Where an item is opened: its own server, or (when that one is not
// connected) the main server, without the live comparison.
const runsOn = (i: Planned) => (i.serverId && nodes.isOnline(i.serverId) ? i.serverId : null);

// ---------------- view and settings ----------------

const brief = (r: DrillReport) => ({
  id: r.id,
  startedAt: r.startedAt,
  finishedAt: r.finishedAt,
  level: r.level,
  trigger: r.trigger,
  durationMs: r.durationMs,
  estimateMs: r.estimate?.totalMs ?? null,
  summary: r.summary,
});

export function drillView() {
  const s = load();
  const hasKey = storedIdentity() !== null;
  return {
    monthly: s.monthly,
    hasKey,
    nextMonthly: s.monthly && hasKey ? P.nextMonthly(new Date()).toISOString() : null,
    keepReports: KEEP_REPORTS,
    runbookUrl: RUNBOOK_URL,
    running: running
      ? {
          id: running.report.id,
          startedAt: running.report.startedAt,
          done: running.done,
          total: running.plan.length,
          current: running.current,
          cancelling: running.cancelled,
          items: running.report.items,
        }
      : null,
    last: s.reports[0] ?? null,
    history: s.reports.map(brief),
  };
}

export function drillReport(id: string) {
  return load().reports.find((r) => r.id === id) ?? null;
}

export function setDrillSettings(user: User, input: { monthly?: unknown }) {
  const s = load();
  if (input.monthly !== undefined) {
    if (input.monthly === true && storedIdentity() === null) throw new HttpError(400, 'DRILL_MONTHLY_KEY_REQUIRED');
    s.monthly = input.monthly === true;
  }
  save(s);
  audit(user.id, 'backup.drill_settings', '', `monthly=${s.monthly}`);
  return drillView();
}

// ---------------- run ----------------

export async function startDrill(user: User | null, input: { identity?: unknown }, trigger: Trigger = 'manual') {
  if (running) throw new HttpError(409, 'DRILL_ALREADY_RUNNING');
  if (verifyRunning()) throw new HttpError(409, 'DRILL_VERIFY_RUNNING');
  // Without backups there is nothing to drill: say so before asking for the key.
  if (!(await backupStatus()).configured) throw new HttpError(400, 'BACKUPS_NOT_CONFIGURED');
  const pasted = isKey(input.identity);
  const identity = pasted ? (input.identity as string) : storedIdentity();
  if (!identity) throw new HttpError(400, 'DRILL_KEY_REQUIRED');
  const items = plan();
  if (!items.some((i) => i.source)) throw new HttpError(400, 'DRILL_NO_BACKUPS');
  const id = crypto.randomBytes(4).toString('hex');

  // Disk space and images, on every server that opens something.
  const per = new Map<number | null, Planned[]>();
  for (const i of items) if (i.source) per.set(runsOn(i), [...(per.get(runsOn(i)) ?? []), i]);
  const space: DrillReport['space'] = [];
  const problems: string[] = [];
  for (const [server, list] of per) {
    const name = label(server);
    try {
      const r = await nodes.agentOn<{
        ok: boolean;
        free: number;
        needed: number;
        reserve: number;
        busy: boolean;
        docker: boolean;
        missingImages: string[];
      }>(
        server,
        'POST',
        '/drill/preflight',
        { id, items: list.map((i) => ({ kind: i.kind, bytes: i.bytes, template: i.template })) },
        120_000,
      );
      space.push({
        server: name,
        free: r.free,
        needed: r.needed,
        reserve: r.reserve,
        missingImages: r.missingImages ?? [],
      });
      if (r.busy) problems.push(`${name}: another drill is running`);
      else if (r.docker === false) problems.push(`${name}: Docker is unreachable`);
      else if (!r.ok)
        problems.push(
          `${name}: ${P.fmtBytes(r.free)} free on disk; the largest backup needs ~${P.fmtBytes(r.needed)} and ${P.fmtBytes(r.reserve)} must stay free`,
        );
    } catch (e) {
      problems.push(`${name}: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  if (problems.length) throw new HttpError(409, 'DRILL_PREFLIGHT_FAILED', { detail: problems.join('; ') });
  const servers = [...per.keys()];
  const begun: (number | null)[] = [];
  try {
    for (const s of servers) {
      await nodes.agentOn(s, 'POST', '/drill/begin', { id }, 60_000);
      begun.push(s);
    }
  } catch (e) {
    for (const s of begun) await nodes.agentOn(s, 'POST', '/drill/end', { id }, 60_000).catch(() => {});
    throw new HttpError(409, 'DRILL_START_FAILED', { detail: (e as Error).message.slice(0, 200) });
  }

  const by = user?.email ?? null;
  const report: DrillReport = {
    id,
    trigger,
    by,
    keySource: pasted ? 'pasted' : 'stored',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    level: 'ok',
    durationMs: 0,
    items: [],
    space,
    estimate: null,
    summary: '',
  };
  running = { report, plan: items, done: 0, current: null, cancelled: false, servers, at: undefined };
  const s = load();
  s.current = { id, startedAt: report.startedAt, trigger, by, keySource: report.keySource };
  save(s);
  audit(
    user?.id ?? null,
    'backup.drill',
    id,
    `${trigger}, ${items.length} items, key: ${pasted ? 'pasted' : 'stored'}`,
  );
  void execute(identity);
  return drillView();
}

const strip = (i: Planned): DrillItem => {
  const { serverId: _s, template: _t, ...rest } = i;
  return rest;
};

async function execute(identity: string) {
  const r = running!;
  let registry: { summary: P.RegistrySummary | null; files: string[] } | null = null;
  let live: P.RegistrySummary | null = null;
  try {
    live = P.registrySummary(db as unknown as P.Db);
  } catch (e) {
    log.error('drill', `live registry summary: ${(e as Error).message}`);
  }
  const liveApps = new Map((live?.apps ?? []).map((a) => [a.slug, a]));
  try {
    for (const item of r.plan) {
      if (r.cancelled) {
        r.report.items.push({
          ...strip(item),
          level: 'skipped',
          checks: [{ name: 'cancelled', level: 'warn', detail: 'the drill was cancelled' }],
        });
        r.done++;
        continue;
      }
      r.current = `${item.kind === 'registry' ? 'Hangar registry' : item.kind === 'project' ? `project ${item.slug}` : item.kind === 'service' ? `service ${item.slug}` : `app ${item.slug}`}`;
      if (item.kind === 'app') {
        const backed = registry?.summary?.apps.find((a) => a.slug === item.slug) ?? null;
        // Does it have env vars at all? (Asked from its server; unknown if offline.)
        let liveEnv: boolean | null = null;
        const backedFiles = registry?.summary ? registry.files : null;
        if (backed && backedFiles && !P.appEnvPaths(backed.slug, backed.server).some((f) => backedFiles.includes(f))) {
          const sid =
            (
              db.prepare('SELECT server_id FROM apps WHERE slug = ?').get(item.slug) as
                { server_id: number | null } | undefined
            )?.server_id ?? null;
          liveEnv = await nodes
            .agentOn<{ values?: Record<string, string> }>(sid, 'GET', `/apps/${item.slug}/env`, undefined, 30_000)
            .then((x) => Object.keys(x.values ?? {}).length > 0)
            .catch(() => null);
        }
        const rebuild: P.DrillCheck[] = registry?.summary
          ? P.appChecks(backed, registry.files, liveApps.get(item.slug) ?? null, liveEnv)
          : [
              {
                name: 'registry',
                level: 'error',
                detail: "the Hangar registry backup could not be opened: this app's settings would not come back",
              },
            ];
        item.checks = [...rebuild, ...item.checks];
        item.level = P.levelOf(item.checks);
      }
      if (item.source) {
        const on = runsOn(item);
        r.at = on;
        item.ranOn = label(on);
        try {
          if (item.kind === 'registry') {
            const res = await nodes.agentOn<{
              level: P.Level;
              checks: P.DrillCheck[];
              durations: P.Durations;
              bytes: number;
              backupAt: string | null;
              summary: P.RegistrySummary | null;
              files: string[];
            }>(null, 'POST', '/drill/registry', { id: r.report.id, source: item.source, identity, live }, 3 * 3600_000);
            registry = { summary: res.summary, files: res.files ?? [] };
            Object.assign(item, {
              level: res.level,
              checks: res.checks,
              durations: res.durations,
              bytes: res.bytes,
              backupAt: res.backupAt,
            });
          } else {
            const res = await nodes.agentOn<{
              level: P.Level;
              checks: P.DrillCheck[];
              durations: P.Durations;
              bytes: number;
              backupAt: string | null;
              live: boolean;
            }>(
              on,
              'POST',
              '/drill/item',
              {
                id: r.report.id,
                item: { kind: item.kind, slug: item.slug, source: item.source, live: on === item.serverId },
                identity,
              },
              12 * 3600_000,
            );
            const checks = [...res.checks];
            if (item.serverId && on !== item.serverId)
              checks.unshift({
                name: 'server',
                level: 'warn',
                detail: `${item.server} is not connected: the backup was opened on the main server and could not be compared with live`,
              });
            if (item.kind === 'service' && registry?.files.length)
              checks.push(P.serviceEnvCheck(item.slug, item.serverId ? item.server : null, registry.files));
            // An app's own checks come first (above).
            if (item.kind === 'app') checks.unshift(...item.checks);
            Object.assign(item, {
              level: P.levelOf(checks),
              checks,
              durations: res.durations,
              bytes: res.bytes,
              backupAt: res.backupAt,
            });
            if ((res as { cancelled?: boolean }).cancelled) item.level = 'skipped';
          }
        } catch (e) {
          item.checks = [...item.checks, { name: 'drill', level: 'error', detail: (e as Error).message.slice(0, 300) }];
          item.level = 'error';
        }
        r.at = undefined;
      }
      r.report.items.push(strip(item));
      r.done++;
    }
  } catch (e) {
    log.error('drill', `drill ${r.report.id}: ${(e as Error).message}`);
  } finally {
    await finish(r).catch((e) => log.error('drill', `drill ${r.report.id}: finishing: ${(e as Error).message}`));
    if (running === r) running = null;
  }
}

function buildTimes(): Map<string, number | null> {
  const rows = db
    .prepare(
      `SELECT a.slug, (SELECT (julianday(d.finished_at) - julianday(d.started_at)) * 86400000 FROM deployments d
         WHERE d.app_id = a.id AND d.status IN ('live', 'superseded') AND d.started_at IS NOT NULL AND d.finished_at IS NOT NULL ORDER BY d.id DESC LIMIT 1) AS ms
       FROM apps a`,
    )
    .all() as { slug: string; ms: number | null }[];
  return new Map(rows.map((x) => [x.slug, x.ms === null ? null : Math.round(x.ms)]));
}

async function finish(r: NonNullable<typeof running>) {
  const report = r.report;
  for (const s of r.servers)
    await nodes
      .agentOn(s, 'POST', '/drill/end', { id: report.id }, 120_000)
      .catch((e) => log.error('drill', `drill end on ${label(s)}: ${(e as Error).message}`));
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.parse(report.finishedAt) - Date.parse(report.startedAt);
  const levels = report.items.filter((i) => i.level !== 'skipped').map((i) => i.level as P.Level);
  report.level = r.cancelled ? 'cancelled' : P.worst(levels);
  // Per server, by where things live: "if this server is gone".
  const builds = buildTimes();
  const groups = new Map<string, P.EstimateServer>();
  const group = (i: Planned) => {
    const key = i.serverId ? i.server : '';
    if (!groups.has(key)) groups.set(key, { name: i.server, main: !i.serverId, items: [], appBuildMs: [] });
    return groups.get(key)!;
  };
  for (const i of r.plan) {
    if (i.kind === 'app') group(i).appBuildMs.push(builds.get(i.slug) ?? null);
    if (i.source)
      group(i).items.push({ kind: i.kind, ms: i.durations.downloadMs + i.durations.decryptMs + i.durations.restoreMs });
  }
  if (!groups.has('')) groups.set('', { name: nodes.mainLabel(), main: true, items: [], appBuildMs: [] });
  report.estimate = P.estimateRecovery(
    [...groups.entries()]
      .sort((a, b) => (a[0] === '' ? -1 : b[0] === '' ? 1 : a[0].localeCompare(b[0])))
      .map(([, v]) => v),
  );
  const n = (l: string) => report.items.filter((i) => i.level === l).length;
  report.summary = r.cancelled
    ? `Cancelled: ${report.items.filter((i) => i.level !== 'skipped').length}/${report.items.length} items checked.`
    : `${n('ok')} ok, ${n('warn')} warnings, ${n('error')} errors. Estimated total restore time: ~${P.durText(report.estimate.totalMs)}.`;
  const s = load();
  s.reports = [report, ...s.reports.filter((x) => x.id !== report.id)].slice(0, KEEP_REPORTS);
  delete s.current;
  save(s);
  running = null;
  audit(null, 'backup.drill.done', report.id, `${report.level}: ${report.summary}`);
  const link = `${config.panelUrl}/settings/backups`;
  if (report.level === 'error') {
    const bad = report.items
      .filter((i) => i.level === 'error')
      .map(
        (i) =>
          `${i.name}: ${i.checks
            .filter((c) => c.level === 'error')
            .map((c) => `${c.name}: ${c.detail}`)
            .join('; ')}`,
      );
    notify(
      'backup_failed',
      {
        title: notifyT('backups:drill.failed.title', { count: bad.length }),
        text: bad.join('\n').slice(0, 1500),
        severity: 'critical',
        icon: '🧯',
        link,
        fields: [
          { name: notifyT('backups:fields.ok'), value: String(n('ok')) },
          { name: notifyT('backups:fields.warnings'), value: String(n('warn')) },
          { name: notifyT('backups:fields.errors'), value: String(bad.length) },
        ],
      },
      { key: `drill:${report.id}`, everyMs: 0 },
    );
  } else if (report.level === 'ok' || report.level === 'warn')
    notify(
      'backup_ok',
      {
        title: notifyT(report.level === 'warn' ? 'backups:drill.ok.titleWarnings' : 'backups:drill.ok.title'),
        text: report.summary,
        severity: 'ok',
        icon: '🧯',
        link,
      },
      { key: `drill:${report.id}`, everyMs: 0 },
    );
}

export async function cancelDrill(user: User | null) {
  if (!running) throw new HttpError(409, 'DRILL_NOT_RUNNING');
  running.cancelled = true;
  audit(user?.id ?? null, 'backup.drill.cancel', running.report.id);
  // The item in progress stops at once (its processes and containers go).
  if (running.at !== undefined)
    await nodes.agentOn(running.at, 'POST', '/drill/cancel', { id: running.report.id }, 120_000).catch(() => {});
  return drillView();
}

// ---------------- startup and schedule ----------------

// A drill that was running when Hangar stopped: recorded as interrupted;
// the agents remove what it left (they also do when they start).
function recoverInterrupted() {
  const s = load();
  if (!s.current) return;
  const c = s.current;
  s.reports = [
    {
      id: c.id,
      trigger: c.trigger,
      by: c.by,
      keySource: c.keySource,
      startedAt: c.startedAt,
      finishedAt: new Date().toISOString(),
      level: 'interrupted' as const,
      durationMs: 0,
      items: [],
      space: [],
      estimate: null,
      summary: 'Interrupted: Hangar restarted while the drill was running.',
    },
    ...s.reports,
  ].slice(0, KEEP_REPORTS);
  delete s.current;
  save(s);
}

export function startDrillScheduler() {
  recoverInterrupted();
  const sweep = (server: number | null) => {
    if (running) return;
    nodes.agentOn(server, 'POST', '/drill/sweep', {}, 120_000).catch(() => {});
  };
  setTimeout(() => sweep(null), 30_000).unref();
  nodes.onNodeHello((id) => sweep(id));
  const tick = () => {
    const s = load();
    if (!s.monthly || running || verifyRunning() || storedIdentity() === null) return;
    if (inRehearsal()) return heldBack('monthly restore drills');
    if (!P.monthlyDue(new Date(), s.reports[0]?.startedAt ?? null)) return;
    // A start that failed (disk, a server busy) is tried again after 6 hours.
    if (s.lastAttempt && Date.now() - Date.parse(s.lastAttempt) < 6 * 3600_000) return;
    s.lastAttempt = new Date().toISOString();
    save(s);
    startDrill(null, {}, 'monthly').catch((e) => {
      log.error('drill', `monthly restore drill: ${(e as Error).message}`);
      notify(
        'backup_failed',
        {
          title: notifyT('backups:drill.monthlyNotStarted.title'),
          text: (e as Error).message.slice(0, 500),
          severity: 'warn',
          icon: '🧯',
          link: `${config.panelUrl}/settings/backups`,
        },
        { key: 'drill-start', everyMs: 24 * 3600_000 },
      );
    });
  };
  setInterval(tick, 15 * 60_000).unref();
}
