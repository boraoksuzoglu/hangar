// Maintenance: weekly disk clean-up and Hangar updates from its Git repo.
// The agent does the work; this keeps the schedule, the last results and
// the GitHub token (only needed when Hangar is installed from a private fork:
// the Hangar GitHub App can read it).
//
// Update channels: "main" follows the newest commit on the repo's branch
// (the default); "stable" follows the newest release vX.Y.Z on GitHub
// (pre-releases are skipped, and so is a tag whose release is not published:
// its tests are still running, or failed). Stable reads the tags, releases
// and CHANGELOG.md at the tag through GitHub's REST API: without a token for
// a public repo, with the GitHub App's installation token for a private one.

import { agent } from '../lib/agent.ts';
import { audit, db, kvDelete, kvGet, kvSet, type User } from '../lib/db.ts';
import { esc, notify } from '../monitoring/notify.ts';
import { notifyT } from '../lib/locale.ts';
import { config } from '../lib/config.ts';
import { HttpError } from '../lib/errors.ts';
import {
  compareSemver,
  groupCommits,
  parseChangelog,
  runningCommit,
  runningVersion,
  sectionsBetween,
  stableReleases,
  type CommitGroup,
  type Tag,
} from './releases.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { inRehearsal } from '../backups/rehearsal.ts';

type Commit = { commit: string; date: string; author: string; subject: string };
export type Version = {
  git: boolean;
  src: string;
  branch?: string;
  commit?: string;
  date?: string;
  subject?: string;
  version?: string | null;
  remote?: string;
  githubRepo?: string | null;
};
export type Channel = 'main' | 'stable';
/** Release notes of one version: its CHANGELOG.md section, or the GitHub release's text. */
export type ReleaseNote = {
  version: string;
  date: string | null;
  body: string;
  source: 'changelog' | 'release' | 'none';
};
export type UpdateCheck = Version & {
  channel: Channel;
  /** The version and commit this Hangar runs. */
  current: { version: string; commit: string | null };
  /** What an update brings (null: up to date). tag: the release (stable channel). */
  available: { version: string | null; commit: string; tag: string | null } | null;
  /** Stable channel: the newest release, also when it is not newer. */
  latestRelease?: string | null;
  behind: Commit[];
  ahead: number;
  dirty: string[];
  /** Stable: the notes of every release after the current version, newest first. */
  notes: ReleaseNote[];
  /** Main: the new commits grouped by area (at most 50, merges left out). */
  groups: CommitGroup<Commit>[];
  totalCommits: number;
  compareUrl: string | null;
  checkedAt: string;
};
type AgentCheck = Version & {
  target?: { ref: string; commit: string; version: string | null };
  behind: Commit[];
  behindCount?: number;
  ahead: number;
  dirty: string[];
  checkedAt: string;
};
type CleanupResult = { freed: number; report: { step: string; freed: number; detail: string }[]; at: string };

const GITHUB_API = config.githubApi;
const GITHUB_WEB = config.githubWeb;

async function token(repo: string | null | undefined): Promise<string | undefined> {
  if (!repo) return undefined;
  try {
    const gh = await import('../apps/github.ts');
    const id = await gh.installationFor(repo);
    return id ? await gh.installationToken(id) : undefined;
  } catch {
    return undefined;
  }
}

/** GitHub REST GET: no token for a public repo, the installation token for a private one. */
async function ghGet<T>(p: string, tok: string | undefined): Promise<T> {
  const res = await fetch(`${GITHUB_API}${p}`, {
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'hangar',
      ...(tok ? { authorization: `token ${tok}` } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 404 && !tok) throw new HttpError(502, 'UPDATE_GITHUB_REPO_NOT_FOUND');
    let msg = text.slice(0, 200);
    try {
      msg = JSON.parse(text).message;
    } catch {}
    throw new HttpError(502, 'GITHUB_API_ERROR', { status: res.status, detail: msg });
  }
  return JSON.parse(text) as T;
}

async function listTags(repo: string, tok: string | undefined): Promise<Tag[]> {
  const out: Tag[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await ghGet<{ name: string; commit?: { sha: string } }[]>(
      `/repos/${repo}/tags?per_page=100&page=${page}`,
      tok,
    );
    out.push(...r.map((t) => ({ name: t.name, commit: t.commit?.sha ?? '' })));
    if (r.length < 100) break;
  }
  return out;
}

type Published = { tag_name: string; body: string | null; published_at: string | null };

/** The newest published releases; drafts and pre-releases are left out. */
async function listPublished(repo: string, tok: string | undefined): Promise<Published[]> {
  const all = await ghGet<(Published & { draft: boolean; prerelease: boolean })[]>(
    `/repos/${repo}/releases?per_page=100`,
    tok,
  );
  return all.filter((r) => !r.draft && !r.prerelease);
}

/** Notes of the given versions: CHANGELOG.md at the tag first, GitHub release texts for what it lacks. */
async function releaseNotes(
  repo: string,
  tok: string | undefined,
  tag: string,
  from: string,
  versions: string[],
  published: Published[],
): Promise<ReleaseNote[]> {
  const file = await ghGet<{ content?: string; encoding?: string }>(
    `/repos/${repo}/contents/CHANGELOG.md?ref=${encodeURIComponent(tag)}`,
    tok,
  ).catch(() => null);
  const md = file?.content && file.encoding === 'base64' ? Buffer.from(file.content, 'base64').toString('utf8') : '';
  const sections = sectionsBetween(parseChangelog(md), from, tag.slice(1));
  const notes: ReleaseNote[] = versions.map((v) => {
    const s = sections.find((x) => compareSemver(x.version, v) === 0);
    return s
      ? { version: v, date: s.date, body: s.body, source: 'changelog' }
      : { version: v, date: null, body: '', source: 'none' };
  });
  for (const n of notes) {
    const r = n.source === 'none' ? published.find((x) => x.tag_name === `v${n.version}`) : undefined;
    if (r?.body?.trim())
      Object.assign(n, { body: r.body.trim(), date: r.published_at?.slice(0, 10) ?? null, source: 'release' });
  }
  return notes;
}

// ---------------- channel, versions ----------------

/**
 * The update channel: the panel's setting, else HANGAR_UPDATE_CHANNEL, else
 * stable. Installs older than that default keep main (migration 32).
 */
export function updateChannel(): Channel {
  const v = kvGet('update_channel') ?? config.updateChannel ?? kvGet('update_channel_default');
  return v === 'main' ? 'main' : 'stable';
}

export function setUpdateChannel(user: User, channel: unknown) {
  if (channel !== 'main' && channel !== 'stable') throw new HttpError(400, 'UPDATE_CHANNEL_INVALID');
  const before = updateChannel();
  kvSet('update_channel', channel);
  // The last check was made for the other channel.
  if (before !== channel) kvDelete('update_check');
  audit(user.id, 'hangar.update_channel', channel);
  return { channel };
}

type Build = { version: string; commit: string | null };

/** When the running version started (seen at boot: the build differs from the one before). */
export function lastUpdate(): { at: string; from: Build; to: Build } | null {
  const raw = kvGet('last_update');
  return raw ? JSON.parse(raw) : null;
}

export function recordRunningBuild() {
  const now: Build = { version: runningVersion(), commit: runningCommit() };
  if (!now.commit) return;
  const raw = kvGet('running_build');
  const prev = raw ? (JSON.parse(raw) as Build) : null;
  if (prev && (prev.commit !== now.commit || prev.version !== now.version)) {
    kvSet('last_update', JSON.stringify({ at: new Date().toISOString(), from: prev, to: now }));
    // The last check was made for the build before: it would offer what is installed now, or something older.
    kvDelete('update_check');
    kvDelete('update_check_day');
  }
  kvSet('running_build', JSON.stringify(now));
}

/** Version facts for the panel and MCP (no agent call). */
export function hangarInfo() {
  const c = lastCheck();
  return {
    version: runningVersion(),
    commit: runningCommit(),
    channel: updateChannel(),
    available: c?.available ?? null,
    checkedAt: c?.checkedAt ?? null,
    lastUpdate: lastUpdate(),
  };
}

// ---------------- updates ----------------

export async function version() {
  return (await import('../servers/nodes.ts')).agentOn<Version>(null, 'GET', '/hangar/version');
}

export async function checkForUpdates(): Promise<UpdateCheck> {
  (await import('../servers/nodes.ts')).notAway();
  const v = await version();
  if (!v.git) throw new HttpError(409, 'UPDATE_NOT_GIT_CHECKOUT', { path: v.src });
  const channel = updateChannel();
  const tok = await token(v.githubRepo);
  const current = { version: runningVersion(), commit: runningCommit() ?? v.commit ?? null };
  const web = v.githubRepo ? `${GITHUB_WEB}/${v.githubRepo}` : null;
  const base = {
    ...v,
    channel,
    current,
    ahead: 0,
    dirty: [] as string[],
    notes: [] as ReleaseNote[],
    groups: [] as CommitGroup<Commit>[],
    totalCommits: 0,
    compareUrl: null as string | null,
  };
  let result: UpdateCheck;
  if (channel === 'stable') {
    if (!v.githubRepo) throw new HttpError(409, 'UPDATE_STABLE_NEEDS_GITHUB');
    const [tags, published] = await Promise.all([listTags(v.githubRepo, tok), listPublished(v.githubRepo, tok)]);
    const releases = stableReleases(tags);
    // A fork that only makes tags has no releases: there the tags count.
    const newest = published.length ? releases.find((x) => published.some((p) => p.tag_name === x.tag)) : releases[0];
    if (!newest || compareSemver(newest.version, current.version) <= 0) {
      result = {
        ...base,
        available: null,
        latestRelease: newest?.version ?? null,
        behind: [],
        checkedAt: new Date().toISOString(),
      };
    } else {
      const r = await agent<AgentCheck>('POST', '/hangar/update-check', { token: tok, tag: newest.tag }, 180_000);
      // Also the versions in between that were never published: what they changed comes with this one.
      const newer = releases
        .filter((x) => compareSemver(x.version, current.version) > 0 && compareSemver(x.version, newest.version) <= 0)
        .map((x) => x.version);
      const has = r.behind.length > 0;
      result = {
        ...base,
        ...strip(r),
        channel,
        current,
        latestRelease: newest.version,
        available: has ? { version: newest.version, commit: r.target?.commit ?? newest.commit, tag: newest.tag } : null,
        notes: has ? await releaseNotes(v.githubRepo, tok, newest.tag, current.version, newer, published) : [],
        totalCommits: r.behindCount ?? r.behind.length,
        compareUrl: web && has ? `${web}/compare/${r.commit}...${newest.tag}` : null,
      };
    }
  } else {
    const r = await agent<AgentCheck>('POST', '/hangar/update-check', { token: tok }, 180_000);
    const g = groupCommits(r.behind, 50);
    const has = r.behind.length > 0;
    result = {
      ...base,
      ...strip(r),
      channel,
      current,
      available: has
        ? { version: r.target?.version ?? null, commit: r.target?.commit ?? r.behind[0].commit, tag: null }
        : null,
      groups: g.groups,
      totalCommits: r.behindCount ?? g.total,
      compareUrl: web && has ? `${web}/compare/${r.commit}...${r.target?.commit ?? r.behind[0].commit}` : null,
    };
  }
  kvSet('update_check', JSON.stringify(result));
  return result;
}

// The agent's answer without the fields only this module needs.
function strip(r: AgentCheck) {
  const { target: _t, behindCount: _b, ...rest } = r;
  return rest;
}

/** The last check, if it was made for the current channel. */
export function lastCheck(): UpdateCheck | null {
  const raw = kvGet('update_check');
  if (!raw) return null;
  const c = JSON.parse(raw) as Partial<UpdateCheck> & { behind: Commit[] };
  // A check saved before channels existed: the main channel, without groups.
  const full = {
    channel: 'main' as Channel,
    current: { version: runningVersion(), commit: c.commit ?? null },
    available: c.behind?.length ? { version: null, commit: c.behind[0].commit, tag: null } : null,
    notes: [],
    groups: groupCommits(c.behind ?? [], 50).groups,
    totalCommits: c.behind?.length ?? 0,
    compareUrl: null,
    ...c,
  } as UpdateCheck;
  return full.channel === updateChannel() ? full : null;
}

export async function startUpdate(user: User) {
  (await import('../servers/nodes.ts')).notAway();
  const v = await version();
  let tag: string | undefined;
  if (updateChannel() === 'stable') {
    // The newest release, checked again now.
    const c = await checkForUpdates();
    if (!c.available?.tag) return { started: false, reason: 'up to date' };
    tag = c.available.tag;
  }
  const r = await agent<{
    started: boolean;
    reason?: string;
    to?: Commit;
    target?: { version: string | null; commit: string };
  }>('POST', '/hangar/update', { token: await token(v.githubRepo), ...(tag ? { tag } : {}) }, 180_000);
  if (r.started) audit(user.id, 'hangar.update', tag ?? r.to?.commit.slice(0, 7) ?? '', r.to?.subject ?? '');
  return r;
}

/** A server's update log (0 / null = the main one; joined servers log their own updates). */
export async function updateLog(server: number | null = null) {
  const { agentOn } = await import('../servers/nodes.ts');
  return agentOn<{ text: string; running: boolean }>(server, 'GET', '/hangar/update-log');
}

/** The bullet lines of release notes as plain text (for messages). */
export function noteLines(notes: ReleaseNote[]): string[] {
  return notes.flatMap((n) =>
    n.body
      .split('\n')
      .filter((l) => /^\s*[-*]\s+/.test(l))
      .map(
        (l) =>
          `• ${l
            .replace(/^\s*[-*]\s+/, '')
            .replace(/\*\*|`/g, '')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')}`,
      ),
  );
}

// ---------------- clean-up ----------------

/** Clean-up on one server, or on every connected one (server undefined). */
export async function runCleanup(
  userId: number | null,
  server?: number | null,
): Promise<CleanupResult & { server: number }> {
  const nodes = await import('../servers/nodes.ts');
  const targets =
    server === undefined
      ? [
          null,
          ...nodes
            .listServers()
            .filter((s) => s.online)
            .map((s) => s.id),
        ]
      : [server || null];
  let total: (CleanupResult & { server: number }) | null = null;
  for (const id of targets) {
    try {
      const r = await nodes.agentOn<CleanupResult>(id, 'POST', '/maintenance/cleanup', undefined, 30 * 60_000);
      kvSet(id ? `cleanup_last:${id}` : 'cleanup_last', JSON.stringify(r));
      if (userId)
        audit(
          userId,
          'hangar.cleanup',
          nodes.serverName(id) ?? nodes.mainLabel(),
          `${Math.round(r.freed / 1024 ** 2)} MB`,
        );
      const prev = total as (CleanupResult & { server: number }) | null;
      total = prev ? { ...prev, freed: prev.freed + r.freed } : { ...r, server: id ?? 0 };
    } catch (e) {
      if (server !== undefined) throw e;
      log.error('maintenance', `cleanup on ${nodes.serverName(id) ?? 'main'}: ${(e as Error).message}`);
    }
  }
  // Registry housekeeping: a year of audit log is plenty.
  db.prepare(`DELETE FROM audit WHERE at < datetime('now', '-365 days')`).run();
  if (!total) throw new HttpError(500, 'CLEANUP_NO_SERVER');
  return total;
}

export function lastCleanup(server = 0): CleanupResult | null {
  const raw = kvGet(server ? `cleanup_last:${server}` : 'cleanup_last');
  return raw ? (JSON.parse(raw) as CleanupResult) : null;
}

// ---- old log lines (the agent's log-retention.ts) ----

type LogCleanup = {
  containers: number;
  lines: number;
  bytes: number;
  otherDriver: number;
  authEvents: number;
  problems: string[];
  at: string;
};
const MAX_LOG_DAYS = 3650;

/** Container logs are kept for this many days; 0: only limited by size. */
export const logDays = () => Number(kvGet('log_retention_days') ?? 0) || 0;

export function lastLogCleanup(server = 0): LogCleanup | null {
  const raw = kvGet(`log_cleanup_last:${server}`);
  return raw ? (JSON.parse(raw) as LogCleanup) : null;
}

export async function setLogDays(user: User, days: unknown) {
  if (!Number.isInteger(days) || (days as number) < 0 || (days as number) > MAX_LOG_DAYS)
    throw new HttpError(400, 'LOG_RETENTION_DAYS_INVALID', { max: MAX_LOG_DAYS });
  kvSet('log_retention_days', String(days));
  audit(user.id, 'hangar.log_retention', '', String(days));
  // What is too old already goes now, not tomorrow.
  if (days) void cleanLogs(true).catch((e) => log.error('maintenance', `log clean-up: ${(e as Error).message}`));
  return { days: logDays() };
}

// Every server once a day; one that is not connected is done when it is back.
// Runs without a limit too: projects have their own for Auth's events.
let cleaningLogs = false;
let cleanAgain = false;
export async function cleanLogs(now = false): Promise<void> {
  // A run under way may have started with the old number of days: one more after it.
  if (cleaningLogs) {
    cleanAgain ||= now;
    return;
  }
  cleaningLogs = true;
  try {
    const nodes = await import('../servers/nodes.ts');
    const day = new Date().toISOString().slice(0, 10);
    const servers = nodes.listServers().filter((s) => s.online);
    for (const id of [null, ...servers.map((s) => s.id)]) {
      const key = `log_cleanup_day:${id ?? 0}`;
      if (!now && kvGet(key) === day) continue;
      kvSet(key, day);
      try {
        const r = await nodes.agentOn<LogCleanup>(id, 'POST', '/maintenance/logs', { days: logDays() }, 60 * 60_000);
        kvSet(`log_cleanup_last:${id ?? 0}`, JSON.stringify(r));
      } catch (e) {
        log.error('maintenance', `log clean-up on ${nodes.serverName(id) ?? 'main'}: ${(e as Error).message}`);
      }
    }
  } finally {
    cleaningLogs = false;
  }
  if (cleanAgain) {
    cleanAgain = false;
    await cleanLogs(true);
  }
}

export type DiskUsage = {
  docker: { type: string; total: number; active: number; bytes: number; reclaimable: number }[];
  disk: { total: number; free: number } | null;
};
export async function diskUsage(server: number | null = null) {
  const { agentOn } = await import('../servers/nodes.ts');
  return agentOn<DiskUsage>(server, 'GET', '/maintenance/disk', undefined, 180_000);
}

// Clean-up on Sundays after the nightly backup; an update check once a day,
// with a notification when a new version is out (once per version).
export function startMaintenance() {
  recordRunningBuild();
  const tick = async () => {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    if (now.getUTCDay() === 0 && now.getUTCHours() >= 2 && kvGet('cleanup_day') !== day) {
      kvSet('cleanup_day', day);
      await runCleanup(null)
        .then((r) => log.info('maintenance', `weekly cleanup: freed ${Math.round(r.freed / 1024 ** 2)} MB`))
        .catch((e) => log.error('maintenance', `weekly cleanup: ${(e as Error).message}`));
    }
    if (now.getUTCHours() >= 3) await cleanLogs();
    if (kvGet('update_check_day') !== day && now.getUTCHours() >= 6 && !inRehearsal() && !config.coreOn) {
      kvSet('update_check_day', day);
      try {
        const r = await checkForUpdates();
        const newest = r.available ? (r.available.tag ?? r.available.commit) : null;
        if (newest && kvGet('update_notified') !== newest) {
          kvSet('update_notified', newest);
          const text = r.available?.tag
            ? `⬆️ <b>${notifyT('updates:release', { version: esc(r.available.version ?? '') })}</b> ${notifyT('updates:releaseCurrent', { current: esc(r.current.version) })}\n${esc(noteLines(r.notes).slice(0, 6).join('\n'))}`
            : `⬆️ <b>${notifyT('updates:available')}</b>: ${notifyT('updates:changes', { count: r.totalCommits })}\n${esc(
                r.groups
                  .flatMap((g) => g.commits)
                  .slice(0, 5)
                  .map((c) => `• ${c.subject}`)
                  .join('\n'),
              )}`;
          notify('hangar_update', `${text}\n${esc(config.panelUrl)}/settings/system`, {
            key: `update:${newest}`,
            everyMs: 0,
          });
        }
      } catch (e) {
        log.error('maintenance', `update check: ${(e as Error).message}`);
      }
    }
  };
  setInterval(() => void tick(), 10 * 60_000).unref();
  setTimeout(() => void tick(), 60_000).unref();
}
