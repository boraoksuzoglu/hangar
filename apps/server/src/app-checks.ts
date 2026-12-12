// Deploy only after GitHub checks pass (per app: deploy_after_checks).
//
// A push does not deploy at once: a 'waiting' deployment is kept for the
// pushed commit and goes into the deploy queue when the commit's checks pass
// (check runs such as GitHub Actions jobs, and commit statuses). If one fails
// (or is cancelled / timed out) the deployment is 'skipped' and nothing
// changes on the server. GitHub's check_run, check_suite and status events
// re-check at once; a poll covers missed events and installations that have
// not accepted the permissions yet (then the API says so and the deployment
// is skipped with that reason). Rules:
//   - required_checks empty: every check run and commit status on the commit
//     except Hangar's own; check suites still running count as pending (a job
//     that waits for another one has no check run yet).
//   - required_checks set: only those names (a matrix job "test (20)" matches
//     "test"); the rest are ignored.
//   - no checks at all after a grace period (CI may start late): deploy anyway.
//   - still pending after the timeout: skipped.
//   - a newer push of the same app supersedes a waiting one; a manual deploy
//     (which ignores the setting) cancels it.
// The deploy builds exactly the commit that passed (the agent checks it out),
// not a newer one on the branch, and goes to the app's server as usual.

import { db } from './db.ts';
import { config } from './config.ts';
import { notify } from './notify.ts';
import { notifyT } from './locale.ts';
import { HttpError } from './errors.ts';
import { releaseWaiting, type App, type Deployment } from './apps.ts';
import { githubApi, githubAppId } from './github.ts';

export const MAX_REQUIRED_CHECKS = 20;
const POLL_MS = Number(process.env.HANGAR_CHECKS_POLL_MS) || 30_000;
const GRACE_MS = Number(process.env.HANGAR_CHECKS_GRACE_MS) || 2 * 60_000;
const TIMEOUT_MS = Number(process.env.HANGAR_CHECKS_TIMEOUT_MS) || 60 * 60_000;

export type CheckItem = {
  name: string;
  kind: 'check' | 'status';
  state: 'pending' | 'success' | 'failure';
  detail: string; // GitHub's status / conclusion
  url: string | null;
};

export type ChecksState = {
  sha: string;
  since: number; // ms: when the push arrived
  required: string[];
  items: CheckItem[];
  busySuites: string[]; // check suites still running (apps), all-checks mode only
  checkedAt: number | null;
  note: string; // why it deployed; written to the build log
  error: string; // last error reading the checks (retried)
};

// ---------------- settings ----------------

/** A list (or text: comma/newline separated, or a JSON array) -> check names. */
export function parseRequiredChecks(raw: unknown): string[] {
  let list: unknown = raw;
  if (raw === null) list = [];
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('[')) {
      try {
        list = JSON.parse(t);
      } catch {
        throw new HttpError(400, 'APP_REQUIRED_CHECKS_NOT_LIST');
      }
    } else list = t ? t.split(/[\n,]+/) : [];
  }
  if (!Array.isArray(list)) throw new HttpError(400, 'APP_REQUIRED_CHECKS_NOT_LIST');
  const out: string[] = [];
  for (const x of list) {
    if (typeof x !== 'string') throw new HttpError(400, 'APP_REQUIRED_CHECKS_NOT_TEXT');
    const n = x.trim();
    if (!n) continue;
    // eslint-disable-next-line no-control-regex -- rejects control characters
    if (n.length > 200 || /[\u0000-\u001f\u007f]/.test(n))
      throw new HttpError(400, 'APP_REQUIRED_CHECK_NAME_INVALID', { name: n.slice(0, 40) });
    if (!out.some((o) => o.toLowerCase() === n.toLowerCase())) out.push(n);
  }
  if (out.length > MAX_REQUIRED_CHECKS)
    throw new HttpError(400, 'APP_REQUIRED_CHECKS_TOO_MANY', { max: MAX_REQUIRED_CHECKS });
  return out;
}

export function requiredChecksOf(a: Pick<App, 'required_checks'>): string[] {
  try {
    const v = JSON.parse(a.required_checks ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function checksOf(d: Pick<Deployment, 'checks'>): ChecksState | null {
  if (!d.checks) return null;
  try {
    return JSON.parse(d.checks) as ChecksState;
  } catch {
    return null;
  }
}

/** For the agent: the commit to build and lines for the top of the build log. */
export function buildPin(d: Pick<Deployment, 'checks'>): { commit: string; notes: string[] } | null {
  const st = checksOf(d);
  if (!st || !/^[0-9a-f]{40}$/.test(st.sha)) return null;
  return { commit: st.sha, notes: st.note ? [st.note] : [] };
}

// ---------------- decision ----------------

/** A check named in required_checks: same name, or a matrix variant "name (…)". */
export function matchesRequired(name: string, req: string): boolean {
  const n = name.toLowerCase();
  const r = req.toLowerCase();
  return n === r || n.startsWith(`${r} (`);
}

const ago = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`);
const names = (list: CheckItem[]) => [...new Set(list.map((x) => x.name))].join(', ');

export function decide(
  st: Pick<ChecksState, 'items' | 'busySuites' | 'required'>,
  elapsedMs: number,
): { decision: 'deploy' | 'skip' | 'wait'; text: string } {
  const req = st.required;
  const relevant = req.length ? st.items.filter((x) => req.some((r) => matchesRequired(x.name, r))) : st.items;
  const failed = relevant.filter((x) => x.state === 'failure');
  if (failed.length) return { decision: 'skip', text: `GitHub checks failed: ${names(failed)}` };
  const pending = relevant.filter((x) => x.state === 'pending');
  if (req.length) {
    const missing = req.filter((r) => !st.items.some((x) => matchesRequired(x.name, r)));
    if (missing.length || pending.length)
      return {
        decision: 'wait',
        text: missing.length
          ? `Expected GitHub checks have not arrived: ${missing.join(', ')}`
          : `GitHub checks still running: ${names(pending)}`,
      };
    return { decision: 'deploy', text: `Required GitHub checks passed: ${names(relevant)}` };
  }
  if (!relevant.length && !st.busySuites.length) {
    if (elapsedMs >= GRACE_MS)
      return {
        decision: 'deploy',
        text: `The commit has no GitHub checks; waited ${ago(GRACE_MS)}, deploying anyway.`,
      };
    return { decision: 'wait', text: 'The commit has no GitHub checks yet.' };
  }
  if (pending.length || st.busySuites.length)
    return { decision: 'wait', text: `GitHub checks still running: ${names(pending) || st.busySuites.join(', ')}` };
  return { decision: 'deploy', text: `GitHub checks passed: ${names(relevant)}` };
}

// ---------------- reading the checks ----------------

const PASS = ['success', 'neutral', 'skipped'];

function runState(r: any): CheckItem['state'] {
  if (r?.status !== 'completed') return 'pending';
  return PASS.includes(r.conclusion) ? 'success' : 'failure';
}

/** Hangar's own commit statuses (if it ever posts one) are never waited on. */
export const isOwnStatus = (context: unknown) => typeof context === 'string' && /^hangar\b/i.test(context);

async function pages(installationId: number, p: string, key: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await githubApi<any>(installationId, `${p}${p.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const list = Array.isArray(r?.[key]) ? r[key] : [];
    out.push(...list);
    if (list.length < 100) break;
  }
  return out;
}

async function readChecks(a: App, sha: string, allChecks: boolean): Promise<Pick<ChecksState, 'items' | 'busySuites'>> {
  const inst = a.github_installation_id;
  if (!inst || !a.github_repo) throw new HttpError(400, 'APP_GITHUB_INSTALLATION_NOT_FOUND');
  const own = githubAppId();
  const base = `/repos/${a.github_repo}/commits/${sha}`;
  const [runs, statuses, suites] = await Promise.all([
    pages(inst, `${base}/check-runs`, 'check_runs'),
    pages(inst, `${base}/status`, 'statuses'),
    allChecks ? pages(inst, `${base}/check-suites`, 'check_suites') : Promise.resolve([]),
  ]);
  const items: CheckItem[] = [];
  for (const r of runs) {
    if (own && r?.app?.id === own) continue;
    items.push({
      name: String(r?.name ?? ''),
      kind: 'check',
      state: runState(r),
      detail: String(r?.conclusion ?? r?.status ?? ''),
      url: r?.html_url ?? r?.details_url ?? null,
    });
  }
  for (const s of statuses) {
    if (isOwnStatus(s?.context)) continue;
    const state = s?.state === 'success' ? 'success' : s?.state === 'pending' ? 'pending' : 'failure';
    items.push({
      name: String(s?.context ?? ''),
      kind: 'status',
      state,
      detail: String(s?.state ?? ''),
      url: s?.target_url ?? null,
    });
  }
  // A suite that runs (or is queued with check runs) may still create runs,
  // e.g. a job that needs another one. Queued suites without runs are ones no
  // workflow picked up: GitHub leaves those queued for ever.
  const busySuites = suites
    .filter(
      (s) =>
        !(own && s?.app?.id === own) &&
        (s?.status === 'in_progress' || (s?.status === 'queued' && Number(s?.latest_check_runs_count) > 0)),
    )
    .map((s) => String(s?.app?.name ?? s?.app?.slug ?? 'GitHub'));
  return { items, busySuites: [...new Set(busySuites)] };
}

// ---------------- waiting deployments ----------------

/** A push with deploy_after_checks: wait for this commit's checks. */
export function waitForChecks(a: App, sha: string, message: string): Deployment {
  db.prepare(
    `UPDATE deployments SET status = 'cancelled', error = ?, finished_at = datetime('now') WHERE app_id = ? AND status = 'waiting'`,
  ).run(`Replaced by a newer push (${sha.slice(0, 7)}); only the latest commit is deployed.`, a.id);
  const st: ChecksState = {
    sha,
    since: Date.now(),
    required: requiredChecksOf(a),
    items: [],
    busySuites: [],
    checkedAt: null,
    note: '',
    error: '',
  };
  const id = Number(
    db
      .prepare(
        `INSERT INTO deployments (app_id, status, trigger, commit_sha, commit_message, checks) VALUES (?, 'waiting', 'push', ?, ?, ?)`,
      )
      .run(a.id, sha, message.split('\n')[0].slice(0, 300), JSON.stringify(st)).lastInsertRowid,
  );
  void checkDeployment(id);
  return db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as Deployment;
}

/** A check_run / check_suite / status event: re-check the waiting deployments of that commit. */
export function onCheckEvent(repo: string, sha: unknown): string[] {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha) || !repo) return [];
  const rows = db
    .prepare(
      `SELECT d.id, a.slug FROM deployments d JOIN apps a ON a.id = d.app_id WHERE d.status = 'waiting' AND d.commit_sha = ? AND lower(a.github_repo) = lower(?)`,
    )
    .all(sha, repo) as { id: number; slug: string }[];
  for (const r of rows) void checkDeployment(r.id);
  return rows.map((r) => r.slug);
}

const busy = new Set<number>();
const again = new Set<number>();

export async function checkDeployment(id: number): Promise<void> {
  if (busy.has(id)) {
    again.add(id); // an event during a check: look once more afterwards
    return;
  }
  busy.add(id);
  try {
    do {
      again.delete(id);
      await checkOnce(id).catch((e) => console.error(`checks of deployment ${id}: ${(e as Error).message}`));
    } while (again.has(id));
  } finally {
    busy.delete(id);
  }
}

function save(id: number, st: ChecksState) {
  db.prepare(`UPDATE deployments SET checks = ? WHERE id = ? AND status = 'waiting'`).run(JSON.stringify(st), id);
}

function end(id: number, a: App, st: ChecksState, status: 'skipped' | 'cancelled', reason: string) {
  const r = db
    .prepare(
      `UPDATE deployments SET status = ?, error = ?, checks = ?, finished_at = datetime('now') WHERE id = ? AND status = 'waiting'`,
    )
    .run(status, reason.slice(0, 2000), JSON.stringify(st), id);
  if (status === 'skipped' && Number(r.changes) === 1)
    notify(
      'deploy_failed',
      {
        title: notifyT('apps:deploy.skipped.title', { app: a.name, id }),
        text: reason.slice(0, 300),
        severity: 'warn',
        icon: '⏭',
        link: `${config.panelUrl}/apps/${a.slug}`,
        fields: [
          { name: notifyT('apps:fields.app'), value: a.name },
          { name: notifyT('apps:fields.commit'), value: st.sha.slice(0, 7) },
        ],
      },
      { key: String(id), everyMs: 0 },
    );
}

function release(id: number, st: ChecksState, note: string) {
  st.note = note;
  releaseWaiting(id, JSON.stringify(st));
}

async function checkOnce(id: number) {
  const d = db.prepare(`SELECT * FROM deployments WHERE id = ? AND status = 'waiting'`).get(id) as
    Deployment | undefined;
  if (!d) return;
  const a = db.prepare('SELECT * FROM apps WHERE id = ?').get(d.app_id) as App | undefined;
  const st = checksOf(d);
  if (!a || !st) return;
  if (a.auto_deploy !== 1 || !a.github_repo)
    return end(id, a, st, 'cancelled', 'Automatic deploy on push was turned off.');
  if (a.deploy_after_checks !== 1) return release(id, st, 'Waiting for GitHub checks was turned off; deploying.');
  st.required = requiredChecksOf(a);
  const elapsed = Date.now() - st.since;
  try {
    Object.assign(st, await readChecks(a, st.sha, !st.required.length), { error: '' });
  } catch (e) {
    const msg = (e as Error).message;
    // No permission (the app or its installation lacks Checks / Commit statuses: read) or no access to the repo.
    if (/GitHub (403|404)\b/.test(msg))
      return end(
        id,
        a,
        st,
        'skipped',
        `Could not read the GitHub checks: ${msg}. The GitHub App needs read access to "Checks" and "Commit statuses", and the installation must have accepted the new permissions.`,
      );
    st.error = msg;
    if (elapsed >= TIMEOUT_MS)
      return end(id, a, st, 'skipped', `Could not read the GitHub checks within ${ago(TIMEOUT_MS)}: ${msg}`);
    return save(id, st);
  }
  st.checkedAt = Date.now();
  const r = decide(st, elapsed);
  if (r.decision === 'deploy') return release(id, st, r.text);
  if (r.decision === 'skip') return end(id, a, st, 'skipped', r.text);
  if (elapsed >= TIMEOUT_MS)
    return end(id, a, st, 'skipped', `The GitHub checks did not finish within ${ago(TIMEOUT_MS)}. ${r.text}`);
  save(id, st);
}

/** Poll the waiting deployments (missed events, a restart of the core). */
export function startChecks() {
  const tick = async () => {
    const ids = db.prepare(`SELECT id FROM deployments WHERE status = 'waiting' ORDER BY id`).all() as { id: number }[];
    for (const { id } of ids) await checkDeployment(id);
  };
  setTimeout(() => void tick(), 5_000).unref();
  setInterval(() => void tick(), POLL_MS).unref();
}
