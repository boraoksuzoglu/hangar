// Supabase version upgrades: a backup first, then the agent swaps the
// project's Supabase files and images for the ones shipped with this Hangar
// version, health-checks it and goes back on its own if anything fails.

import { agent } from '../lib/agent.ts';
import { audit, type Project, type User } from '../lib/db.ts';
import { esc, notify } from '../monitoring/notify.ts';
import { notifyT } from '../lib/locale.ts';
import { config } from '../lib/config.ts';
import { getProject, jobRunning, setStatus, trackJob } from './projects.ts';
import { HttpError } from '../lib/errors.ts';

export type Version = { version: string | null; commit: string; date: string };
export type UpgradeNote = { version: string; breaking: boolean; requires: string[]; guide: string | null };
export type UpgradePlan = {
  slug: string;
  current: Version | null;
  available: Version;
  upToDate: boolean;
  incomplete: boolean;
  changes: { service: string; from: string | null; to: string | null }[];
  envAdded: string[];
  notes: UpgradeNote[];
  blocked: string | null;
};

export async function upgradePlan(p: Project) {
  const plan = await agent<UpgradePlan>('GET', `/projects/${p.slug}/upgrade`);
  // Keep the list's badge in step with what the project page shows.
  if (cache)
    cache.data[p.slug] = {
      upToDate: plan.upToDate,
      blocked: plan.blocked,
      current: plan.current?.version ?? null,
      incomplete: plan.incomplete,
    };
  return plan;
}

let cache: {
  at: number;
  data: Record<string, { upToDate: boolean; blocked: string | null; current: string | null; incomplete: boolean }>;
} | null = null;

// Which projects have an upgrade waiting (cached for a minute).
export async function upgradesAvailable() {
  if (!cache || Date.now() - cache.at > 60_000) {
    try {
      // Projects on joined servers are checked by those servers.
      const all = await (
        await import('../servers/nodes.ts')
      ).onEveryServer<Record<string, unknown>>('GET', '/upgrades');
      cache = { at: Date.now(), data: Object.assign({}, ...all.map((x) => x.r)) };
    } catch {
      return {};
    }
  }
  return cache.data;
}

const label = (v: Version | null) =>
  v ? (v.version ? `v${v.version}` : `${v.date} (${v.commit.slice(0, 7)})`) : 'old version';

export async function startUpgrade(user: User, p: Project, options: { skipBackup?: boolean } = {}) {
  if (jobRunning(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  (await import('../servers/failover.ts')).projectNotProtected(p);
  const plan = await upgradePlan(p);
  // A failed start leaves the project in "error"; the upgrade can be retried.
  if (p.status !== 'running' && !(p.status === 'error' && plan.incomplete))
    throw new HttpError(409, 'PROJECT_UPGRADE_NOT_RUNNING');
  if (plan.blocked) throw new HttpError(409, 'PROJECT_UPGRADE_BLOCKED', { detail: plan.blocked });
  if (plan.upToDate) throw new HttpError(400, 'PROJECT_UP_TO_DATE');
  cache = null;
  audit(
    user.id,
    'project.upgrade.start',
    p.slug,
    `${label(plan.current)} -> ${label(plan.available)}${options.skipBackup ? ' (without a backup first)' : ''}`,
  );
  setStatus(p.id, 'upgrading', options.skipBackup ? 'Upgrading…' : 'Taking a backup before the upgrade…');
  trackJob(
    p.slug,
    (async () => {
      let agentCalled = false;
      try {
        if (!options.skipBackup) {
          const { backupProject, backupsConfigured } = await import('../backups/backups.ts');
          if (await backupsConfigured()) {
            const b = await backupProject(p.slug, 'before-upgrade', user.id);
            if (b.status !== 'ok') throw new Error(`The backup failed, so the upgrade was not done: ${b.message}`);
          }
        }
        setStatus(p.id, 'upgrading', 'Installing the new version…');
        agentCalled = true;
        const r = await agent<UpgradePlan & { report: string[] }>(
          'POST',
          `/projects/${p.slug}/upgrade`,
          undefined,
          60 * 60_000,
        );
        setStatus(p.id, 'running', `Supabase upgraded: ${label(plan.available)}`);
        audit(
          user.id,
          'project.upgrade',
          p.slug,
          `${label(plan.current)} -> ${label(plan.available)}; ${r.report.join('; ')}`.slice(0, 1000),
        );
        notify(
          'upgrade',
          `⬆️ <b>${esc(p.name)}</b> ${esc(notifyT('projects:upgrade.done', { version: label(plan.available) }))}\n${esc(config.panelUrl)}/projects/${p.slug}`,
          {
            key: `upgrade:${p.slug}`,
            everyMs: 0,
          },
        );
      } catch (e) {
        const raw = (e as Error).message;
        // NOT_STARTED: download or config check failed; the agent put the old
        // files back and the old containers never stopped. STARTED: the new
        // containers ran (and may have migrated the database), so the agent
        // does not switch back; retry, or restore the backup taken before.
        // Anything else from the agent (a timeout, a lost connection) may
        // have happened after the start: treat it as started.
        const started = agentCalled && !/^NOT_STARTED: /.test(raw);
        const msg = raw.replace(/^(NOT_)?STARTED: /, '');
        const text = started
          ? `The upgrade was left incomplete: the new version did not start cleanly. Try again, or restore the backup taken before the upgrade into a new project. Error: ${msg}`
          : `The upgrade failed; the project is running the old version. Error: ${msg}`;
        setStatus(p.id, started ? 'error' : 'running', text);
        audit(user.id, 'project.upgrade.failed', p.slug, msg.slice(0, 500));
        notify(
          'upgrade',
          `❌ <b>${esc(p.name)}</b> ${esc(notifyT(started ? 'projects:upgrade.incomplete' : 'projects:upgrade.failed'))}\n${esc(msg.slice(0, 400))}\n${esc(config.panelUrl)}/projects/${p.slug}/danger`,
          {
            key: `upgrade:${p.slug}`,
            everyMs: 0,
          },
        );
      } finally {
        cache = null;
      }
    })(),
  );
  return getProject(p.slug)!;
}
