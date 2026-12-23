// Backup verification: the newest backup of every project, service and app
// with persistent folders is opened (projects into a throwaway Postgres, see
// agent backups/verify.ts) and checked. Needs the backups' private key: pasted for
// one run, or - only if the admin chooses it - kept on the server (encrypted)
// for a weekly run.

import { agent } from '../lib/agent.ts';
import { audit, db, kvGet, kvSet, type User } from '../lib/db.ts';
import { decrypt, encrypt } from '../users/security.ts';
import { HttpError } from '../lib/errors.ts';
import { esc, notify } from '../monitoring/notify.ts';
import { notifyT } from '../lib/locale.ts';
import { drillRunning } from './drill.ts';
import { backupsConfigured } from './backups.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { heldBack, inRehearsal } from './rehearsal.ts';

type Check = { name: string; ok: boolean; detail: string };
export type VerifyResult = {
  key: string;
  kind: 'project' | 'service' | 'app';
  slug: string;
  source: string;
  ok: boolean;
  checks: Check[];
  at: string;
  durationMs: number;
  backupAt: string | null;
};
type Stored = { keyEnc?: string; weekly: boolean; results: VerifyResult[]; lastRun?: string };

const load = (): Stored => JSON.parse(kvGet('backup_verify') ?? '{"weekly":false,"results":[]}') as Stored;
const save = (s: Stored) => kvSet('backup_verify', JSON.stringify(s));
let running: { started: string; done: number; total: number } | null = null;

export const isKey = (v: unknown): v is string => typeof v === 'string' && v.includes('AGE-SECRET-KEY-1');
export const verifyRunning = () => running !== null;

// The key kept for the weekly run (only when the admin turned it on): the
// restore drill may use it too. Never sent anywhere but the agents.
export function storedIdentity(): string | null {
  const s = load();
  return s.weekly && s.keyEnc ? decrypt(s.keyEnc) : null;
}

export function verifyView() {
  const s = load();
  const latest = new Map<string, VerifyResult>();
  for (const r of s.results) if (!latest.has(r.key)) latest.set(r.key, r);
  return {
    weekly: s.weekly,
    hasKey: !!s.keyEnc,
    lastRun: s.lastRun ?? null,
    running,
    results: [...latest.values()].sort((a, b) => a.key.localeCompare(b.key)),
  };
}

export function setVerifySettings(user: User, input: { weekly?: unknown; identity?: unknown; removeKey?: unknown }) {
  const s = load();
  if (input.removeKey === true) delete s.keyEnc;
  if (isKey(input.identity)) s.keyEnc = encrypt(input.identity.trim());
  s.weekly = input.weekly === true;
  if (s.weekly && !s.keyEnc) throw new HttpError(400, 'VERIFY_KEY_NOT_SAVED');
  save(s);
  audit(user.id, 'backup.verify_settings', '', `weekly=${s.weekly} key=${s.keyEnc ? 'stored' : 'none'}`);
  return verifyView();
}

function targets() {
  const latestOk = (key: string, since = '') =>
    (
      db
        .prepare(
          `SELECT prefix FROM backups WHERE project_slug = ? AND status = 'ok' AND prefix IS NOT NULL AND started_at >= ? ORDER BY id DESC LIMIT 1`,
        )
        .get(key, since) as { prefix: string } | undefined
    )?.prefix;
  const out: { key: string; kind: VerifyResult['kind']; slug: string; source: string }[] = [];
  for (const { slug } of db
    .prepare(`SELECT slug FROM projects WHERE status IN ('running', 'stopped') ORDER BY slug`)
    .all() as { slug: string }[]) {
    const source = latestOk(slug);
    if (source) out.push({ key: `project:${slug}`, kind: 'project', slug, source });
  }
  for (const { slug } of db.prepare(`SELECT slug FROM services WHERE status = 'running' ORDER BY slug`).all() as {
    slug: string;
  }[]) {
    const source = latestOk(`svc:${slug}`);
    if (source) out.push({ key: `service:${slug}`, kind: 'service', slug, source });
  }
  // Since the app was created: an earlier app of that name may have left backups.
  for (const { slug, created_at } of db
    .prepare(`SELECT slug, created_at FROM apps WHERE folders != '[]' ORDER BY slug`)
    .all() as { slug: string; created_at: string }[]) {
    const source = latestOk(`app:${slug}`, created_at);
    if (source) out.push({ key: `app:${slug}`, kind: 'app', slug, source });
  }
  return out;
}

export async function startVerification(user: User | null, identity?: unknown, only?: string) {
  // Asked first: without backups there is nothing to verify, whatever the key.
  const configured = await backupsConfigured();
  if (running) throw new HttpError(409, 'VERIFY_ALREADY_RUNNING');
  if (drillRunning()) throw new HttpError(409, 'VERIFY_DRILL_RUNNING');
  if (!configured) throw new HttpError(400, 'BACKUPS_NOT_CONFIGURED');
  const s = load();
  const id = isKey(identity) ? identity : s.keyEnc ? decrypt(s.keyEnc) : null;
  if (!id) throw new HttpError(400, 'BACKUP_KEY_REQUIRED');
  const list = targets().filter((t) => !only || t.key === only);
  if (!list.length) throw new HttpError(400, 'VERIFY_NOTHING_TO_VERIFY');
  running = { started: new Date().toISOString(), done: 0, total: list.length };
  audit(user?.id ?? null, 'backup.verify', only ?? '', `${list.length} backups`);
  void (async () => {
    const failed: string[] = [];
    try {
      for (const t of list) {
        let r: Omit<VerifyResult, 'key' | 'kind' | 'slug' | 'at'>;
        try {
          r = await agent(
            'POST',
            { project: '/backup/verify', service: '/service-backup/verify', app: '/app-backup/verify' }[t.kind],
            { source: t.source, identity: id },
            3 * 3600_000,
          );
        } catch (e) {
          r = {
            source: t.source,
            ok: false,
            checks: [{ name: 'verification', ok: false, detail: (e as Error).message.slice(0, 300) }],
            durationMs: 0,
            backupAt: null,
          };
        }
        const cur = load();
        cur.results = [
          { ...r, key: t.key, kind: t.kind, slug: t.slug, at: new Date().toISOString() },
          ...cur.results,
        ].slice(0, 200);
        save(cur);
        if (!r.ok)
          failed.push(
            `${t.slug}: ${r.checks
              .filter((c) => !c.ok)
              .map((c) => `${c.name} ${c.detail}`)
              .join('; ')}`,
          );
        running!.done++;
      }
    } finally {
      const cur = load();
      cur.lastRun = new Date().toISOString();
      save(cur);
      running = null;
      if (failed.length)
        notify(
          'backup_failed',
          `⚠️ <b>${esc(notifyT('backups:verify.failed.title'))}</b>\n${failed.map((f) => f.replace(/</g, '&lt;')).join('\n')}`,
          { key: 'verify' },
        );
      else
        notify('backup_ok', `✅ ${esc(notifyT('backups:verify.ok.text', { count: list.length }))}`, { key: 'verify' });
    }
  })();
  return verifyView();
}

// Weekly, Saturday after 03:30 UTC, when the admin turned it on.
export function startVerifyScheduler() {
  const tick = () => {
    const s = load();
    if (!s.weekly || !s.keyEnc || running || drillRunning()) return;
    if (inRehearsal()) return heldBack('scheduled backup verification');
    const now = new Date();
    if (now.getUTCDay() !== 6 || now.getUTCHours() * 60 + now.getUTCMinutes() < 210) return;
    if (s.lastRun && now.getTime() - new Date(s.lastRun).getTime() < 5 * 86400_000) return;
    startVerification(null).catch((e) => log.error('verify', `backup verify: ${(e as Error).message}`));
  };
  setInterval(tick, 15 * 60_000).unref();
}
