// Studio on demand, protected by the panel session.
//
// Studio has no login of its own, so it is served on the project's domain
// behind nginx `auth_request`:
//   1. The panel (logged in) asks for Studio: the core starts the container
//      and returns a one-time ticket link on the project domain.
//   2. /__hangar/studio-login?ticket=… on the project domain turns the ticket
//      into a host-only cookie for that domain only.
//   3. For every Studio request nginx calls /__hangar/studio-auth; the core
//      checks the cookie and answers with the gateway's Basic auth header, so
//      the Studio credentials never leave the server.
// Studio is stopped again after HANGAR_STUDIO_IDLE_MINUTES without requests.

import { agent } from '../lib/agent.ts';
import { config } from '../lib/config.ts';
import { db, type Project, type User } from '../lib/db.ts';
import { newToken, sha256 } from '../users/auth.ts';
import { canAccess, projectByDomain } from './projects.ts';
import { DEFAULT_LOCALE, fixedT, normalizeLocale } from '../lib/i18n.ts';
import { log } from '../../../agent/src/lib/log.ts';

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

export const STUDIO_COOKIE = '__Host-hangar_studio';
const STUDIO_SESSION_HOURS = 12;

type Ticket = { projectId: number; userId: number; expires: number };
const tickets = new Map<string, Ticket>();
const lastAccess = new Map<number, number>();
const studioState = new Map<number, 'starting' | 'running' | 'stopped'>();
const basicAuth = new Map<number, string>();
const starting = new Map<number, Promise<void>>();

export async function ensureStudio(p: Project): Promise<void> {
  if (studioState.get(p.id) === 'running') return;
  let job = starting.get(p.id);
  if (!job) {
    studioState.set(p.id, 'starting');
    job = agent('POST', `/projects/${p.slug}/actions/studio-start`)
      .then(() => {
        studioState.set(p.id, 'running');
        lastAccess.set(p.id, Date.now());
      })
      .catch((e) => {
        studioState.set(p.id, 'stopped');
        throw e;
      })
      .finally(() => starting.delete(p.id));
    starting.set(p.id, job);
  }
  return job;
}

export function studioRunning(p: Project) {
  return studioState.get(p.id) ?? 'stopped';
}

export function issueTicket(user: User, p: Project): string {
  const t = newToken();
  tickets.set(sha256(t), { projectId: p.id, userId: user.id, expires: Date.now() + 60_000 });
  return `https://${p.domain}/__hangar/studio-login?ticket=${encodeURIComponent(t)}`;
}

export function redeemTicket(host: string, ticket: string): { project: Project; cookie: string } | null {
  const key = sha256(ticket);
  const t = tickets.get(key);
  tickets.delete(key);
  if (!t || t.expires < Date.now()) return null;
  const p = projectByDomain(host);
  if (!p || p.id !== t.projectId) return null;
  const cookie = newToken();
  db.prepare('INSERT INTO studio_sessions (token_hash, project_id, user_id, expires_at) VALUES (?, ?, ?, ?)').run(
    sha256(cookie),
    p.id,
    t.userId,
    Date.now() + STUDIO_SESSION_HOURS * 3600_000,
  );
  return { project: p, cookie };
}

// Cookie valid for this host's project, and the user still has access?
export function studioSession(host: string, cookie: string | undefined): Project | null {
  if (!cookie) return null;
  const p = projectByDomain(host);
  if (!p) return null;
  const row = db
    .prepare(
      `SELECT s.expires_at, u.id, u.email, u.role FROM studio_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.project_id = ?`,
    )
    .get(sha256(cookie), p.id) as
    { expires_at: number; id: number; email: string; role: 'admin' | 'member' } | undefined;
  if (!row || row.expires_at < Date.now()) return null;
  if (!canAccess({ id: row.id, email: row.email, role: row.role }, p)) return null;
  return p;
}

export async function gatewayBasicAuth(p: Project): Promise<string> {
  let v = basicAuth.get(p.id);
  if (!v) {
    const r = await agent<Record<string, string>>('POST', `/projects/${p.slug}/values`, {
      keys: ['DASHBOARD_USERNAME', 'DASHBOARD_PASSWORD'],
    });
    v = `Basic ${Buffer.from(`${r.DASHBOARD_USERNAME}:${r.DASHBOARD_PASSWORD}`).toString('base64')}`;
    basicAuth.set(p.id, v);
  }
  return v;
}

export function touch(p: Project) {
  lastAccess.set(p.id, Date.now());
}

export function forgetProject(id: number) {
  studioState.delete(id);
  lastAccess.delete(id);
  basicAuth.delete(id);
}

// On start: learn which Studios are running; then stop idle ones every minute.
export async function startStudioReaper() {
  const projects = db.prepare(`SELECT * FROM projects WHERE status = 'running'`).all() as Project[];
  for (const p of projects) {
    try {
      const st = await agent<{ services: { service: string; state: string }[] }>('GET', `/projects/${p.slug}`);
      const running = st.services.some((s) => s.service === 'studio' && s.state === 'running');
      studioState.set(p.id, running ? 'running' : 'stopped');
      if (running) lastAccess.set(p.id, Date.now());
    } catch {
      /* agent not ready; the reaper retries */
    }
  }
  setInterval(async () => {
    const now = Date.now();
    for (const [k, t] of tickets) if (t.expires < now) tickets.delete(k);
    db.prepare('DELETE FROM studio_sessions WHERE expires_at < ?').run(now);
    for (const [id, state] of studioState) {
      if (state !== 'running') continue;
      if (now - (lastAccess.get(id) ?? 0) < config.studioIdleMinutes * 60_000) continue;
      const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Project | undefined;
      if (!p) {
        forgetProject(id);
        continue;
      }
      try {
        await agent('POST', `/projects/${p.slug}/actions/studio-stop`);
        studioState.set(id, 'stopped');
        log.info('studio', `studio stopped for ${p.slug} (idle)`);
      } catch (e) {
        log.error('studio', `studio stop failed for ${p.slug}: ${(e as Error).message}`);
      }
    }
  }, 60_000).unref();
}

/** The page shown while Studio starts, in the visitor's language (the panel's hangar_locale cookie; default English). */
export function startingPage(cookieLocale?: string): string {
  const lang = normalizeLocale(cookieLocale) ?? DEFAULT_LOCALE;
  const tr = fixedT(lang);
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="3"><title>${esc(tr('studio:starting.title'))}</title>
<style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0f1115;color:#e6e6e6}
.s{width:28px;height:28px;border:3px solid #333;border-top-color:#3ecf8e;border-radius:50%;animation:r 1s linear infinite;margin:0 auto 16px}
@keyframes r{to{transform:rotate(360deg)}}</style></head>
<body><div><div class="s"></div>${esc(tr('studio:starting.text'))}</div></body></html>`;
}
