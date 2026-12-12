// GitHub integration (Stage 7.2) through a GitHub App that Hangar creates on
// the person's account with GitHub's manifest flow:
//   1. the panel posts a manifest to github.com/settings/apps/new
//   2. GitHub creates the app and redirects back with a one-time code
//   3. the core exchanges the code for the app's id, private key and webhook
//      secret, and stores them in $HANGAR_DATA/github-app.json (600); they are
//      never shown in the panel or logs
//   4. the person installs the app on their account and picks repositories
// Deploys of private repos use short-lived installation tokens. Push webhooks
// (HMAC-verified) trigger deploys of apps that follow that repo and branch.
// Apps that deploy only after their GitHub checks pass (app-checks.ts) read
// check runs and commit statuses ("Checks" and "Commit statuses": read) and
// get check_run, check_suite and status events. An app created before those
// were in the manifest has to get them in its GitHub settings, and each
// installation has to accept them (status() reports what is missing).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { audit, db, kvDelete, kvGet, kvSet, type User } from './db.ts';
import { HttpError, errorBody } from './errors.ts';
import { changedFiles, pushTouches } from './app-watch.ts';
import {
  enqueueDeploy,
  mayUseInstallation,
  setGithubInstallationResolver,
  setGithubTokenProvider,
  type App,
} from './apps.ts';
import { isOwnStatus, onCheckEvent, waitForChecks } from './app-checks.ts';

const FILE = path.join(config.dataDir, 'github-app.json');
const API = process.env.HANGAR_GITHUB_API ?? 'https://api.github.com';
const WEB = process.env.HANGAR_GITHUB_WEB ?? 'https://github.com';

type AppCreds = {
  id: number;
  slug: string;
  name: string;
  html_url: string;
  pem: string;
  webhook_secret: string;
  client_id: string;
  owner: string;
};

function creds(): AppCreds | null {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8')) as AppCreds;
  } catch {
    return null;
  }
}

export function appJwt(c: Pick<AppCreds, 'id' | 'pem'>, now = Math.floor(Date.now() / 1000)): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: String(c.id) })}`;
  return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), c.pem).toString('base64url')}`;
}

async function gh<T = any>(method: string, p: string, auth: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'hangar',
      ...(auth ? { authorization: auth } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok)
    throw new HttpError(502, 'GITHUB_API_ERROR', {
      status: res.status,
      detail: String(
        (() => {
          try {
            return JSON.parse(text).message;
          } catch {
            return text.slice(0, 200);
          }
        })() ?? '',
      ),
    });
  return (text ? JSON.parse(text) : {}) as T;
}

// ---------------- manifest flow ----------------

export function manifestFor(user: User, org: string) {
  if (org && !/^[A-Za-z0-9-]{1,39}$/.test(org)) throw new HttpError(400, 'GITHUB_ORG_INVALID');
  const state = crypto.randomBytes(16).toString('hex');
  kvSet('github_manifest_state', JSON.stringify({ state, userId: user.id, exp: Date.now() + 15 * 60_000 }));
  const name = `Hangar ${config.panelHost}`.slice(0, 34);
  const manifest = {
    name,
    url: config.panelUrl,
    hook_attributes: { url: `${config.panelUrl}/api/github/webhook`, active: true },
    redirect_url: `${config.panelUrl}/api/github/manifest/callback`,
    setup_url: `${config.panelUrl}/apps?github=installed`,
    setup_on_update: true,
    public: false,
    // checks + statuses: deploy only after a commit's GitHub checks pass (app-checks.ts).
    default_permissions: { contents: 'read', metadata: 'read', checks: 'read', statuses: 'read' },
    default_events: ['push', 'check_run', 'check_suite', 'status'],
  };
  const action = org
    ? `${WEB}/organizations/${org}/settings/apps/new?state=${state}`
    : `${WEB}/settings/apps/new?state=${state}`;
  return { action, manifest: JSON.stringify(manifest) };
}

export async function manifestCallback(user: User, code: string | undefined, state: string | undefined) {
  const saved = JSON.parse(kvGet('github_manifest_state') ?? 'null') as {
    state: string;
    userId: number;
    exp: number;
  } | null;
  if (!saved || !state || saved.state !== state || saved.exp < Date.now() || saved.userId !== user.id)
    throw new HttpError(400, 'GITHUB_SETUP_EXPIRED');
  if (!code || !/^[A-Za-z0-9_-]{8,100}$/.test(code)) throw new HttpError(400, 'GITHUB_CODE_INVALID');
  kvDelete('github_manifest_state');
  const r = await gh<any>('POST', `/app-manifests/${code}/conversions`, '');
  const c: AppCreds = {
    id: r.id,
    slug: r.slug,
    name: r.name,
    html_url: r.html_url,
    pem: r.pem,
    webhook_secret: r.webhook_secret,
    client_id: r.client_id,
    owner: r.owner?.login ?? '',
  };
  fs.writeFileSync(FILE, JSON.stringify(c), { mode: 0o600 });
  audit(user.id, 'github.connect', c.slug, c.owner);
  return c;
}

export function disconnect(user: User) {
  fs.rmSync(FILE, { force: true });
  tokens.clear();
  audit(user.id, 'github.disconnect');
}

// ---------------- installations, repos, tokens ----------------

const tokens = new Map<number, { token: string; exp: number }>();

export async function installationToken(installationId: number): Promise<string> {
  const c = creds();
  if (!c) throw new HttpError(400, 'GITHUB_NOT_CONNECTED');
  const t = tokens.get(installationId);
  if (t && t.exp - Date.now() > 5 * 60_000) return t.token;
  const r = await gh<{ token: string; expires_at: string }>(
    'POST',
    `/app/installations/${installationId}/access_tokens`,
    `Bearer ${appJwt(c)}`,
  );
  tokens.set(installationId, { token: r.token, exp: Date.parse(r.expires_at) });
  return r.token;
}

/** GET with an installation token (app-checks.ts). */
export async function githubApi<T = any>(installationId: number, p: string): Promise<T> {
  return gh<T>('GET', p, `token ${await installationToken(installationId)}`);
}

export const githubAppId = (): number | null => creds()?.id ?? null;

// What "deploy after checks" needs from the app and from each installation.
const CHECK_PERMS = ['checks', 'statuses'] as const;
const CHECK_EVENTS = ['check_run', 'check_suite', 'status'] as const;
const hasChecks = (perms: Record<string, string> | undefined) =>
  CHECK_PERMS.every((k) => perms?.[k] === 'read' || perms?.[k] === 'write');

type Installation = { id: number; account: string; repositorySelection: string; checks: boolean };

async function listInstallations(c: AppCreds): Promise<Installation[]> {
  const list = await gh<any[]>('GET', '/app/installations', `Bearer ${appJwt(c)}`);
  return list.map((i) => ({
    id: i.id,
    account: i.account?.login ?? '',
    repositorySelection: i.repository_selection,
    checks: hasChecks(i.permissions),
  }));
}

export async function status() {
  const c = creds();
  if (!c) return { connected: false as const };
  let installations: Installation[] = [];
  let error = '';
  // Checks permissions: on the app itself (settings) and accepted by each installation.
  let checks: { app: boolean; events: boolean; installations: string[]; settingsUrl: string } | null = null;
  try {
    installations = await listInstallations(c);
    const me = await gh<any>('GET', '/app', `Bearer ${appJwt(c)}`).catch(() => null);
    const org = me?.owner?.type === 'Organization';
    checks = {
      app: me ? hasChecks(me.permissions) : true,
      events: me ? CHECK_EVENTS.every((e) => Array.isArray(me.events) && me.events.includes(e)) : true,
      installations: installations.filter((i) => !i.checks).map((i) => i.account),
      settingsUrl: org
        ? `${WEB}/organizations/${c.owner}/settings/apps/${c.slug}/permissions`
        : `${WEB}/settings/apps/${c.slug}/permissions`,
    };
  } catch (e) {
    error = (e as Error).message;
  }
  return {
    connected: true as const,
    app: { name: c.name, slug: c.slug, owner: c.owner, url: c.html_url },
    installUrl: `${c.html_url}/installations/new`,
    installations,
    checks,
    error,
  };
}

export async function repos() {
  const c = creds();
  if (!c) throw new HttpError(400, 'GITHUB_NOT_CONNECTED');
  const st = { installations: await listInstallations(c) };
  const out: { fullName: string; private: boolean; defaultBranch: string; installationId: number; pushedAt: string }[] =
    [];
  for (const inst of st.installations) {
    const token = await installationToken(inst.id);
    for (let page = 1; page <= 10; page++) {
      const r = await gh<{ repositories: any[] }>(
        'GET',
        `/installation/repositories?per_page=100&page=${page}`,
        `token ${token}`,
      );
      for (const x of r.repositories)
        out.push({
          fullName: x.full_name,
          private: x.private,
          defaultBranch: x.default_branch,
          installationId: inst.id,
          pushedAt: x.pushed_at,
        });
      if (r.repositories.length < 100) break;
    }
  }
  return out.sort((a, b) => (b.pushedAt ?? '').localeCompare(a.pushedAt ?? ''));
}

export async function branches(installationId: number, fullName: string) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(fullName)) throw new HttpError(400, 'GITHUB_REPO_INVALID');
  const token = await installationToken(installationId);
  const r = await gh<any[]>('GET', `/repos/${fullName}/branches?per_page=100`, `token ${token}`);
  return r.map((b) => b.name as string);
}

// Which installation can read this repo (for a new app or a settings change).
export async function installationFor(fullName: string): Promise<number | null> {
  try {
    return (await repos()).find((r) => r.fullName.toLowerCase() === fullName.toLowerCase())?.installationId ?? null;
  } catch {
    return null;
  }
}

setGithubTokenProvider(async (a: App) =>
  a.github_installation_id && creds() ? installationToken(a.github_installation_id) : null,
);
setGithubInstallationResolver(async (fullName) => (creds() ? installationFor(fullName) : null));

// ---------------- webhook ----------------

export function verifySignature(secret: string, body: string, header: string | undefined): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`);
  const got = Buffer.from(header);
  return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}

export function handleWebhook(event: string | undefined, signature: string | undefined, body: string) {
  const c = creds();
  if (!c) return { status: 404, result: errorBody('GITHUB_NOT_CONNECTED') };
  if (!verifySignature(c.webhook_secret, body, signature))
    return { status: 401, result: errorBody('GITHUB_WEBHOOK_SIGNATURE_INVALID') };
  let p: any;
  try {
    p = JSON.parse(body);
  } catch {
    return { status: 400, result: errorBody('REQUEST_JSON_INVALID') };
  }
  if (event === 'ping') return { status: 200, result: { ok: true } };
  // Checks of a commit changed: apps waiting for them look again (Hangar's own are ignored).
  if (event === 'check_run' || event === 'check_suite' || event === 'status') {
    const own =
      (event === 'check_run' && p?.check_run?.app?.id === c.id) ||
      (event === 'check_suite' && p?.check_suite?.app?.id === c.id) ||
      (event === 'status' && isOwnStatus(p?.context));
    if (own) return { status: 202, result: { ignored: true } };
    const sha = event === 'status' ? p?.sha : event === 'check_run' ? p?.check_run?.head_sha : p?.check_suite?.head_sha;
    return { status: 200, result: { checking: onCheckEvent(String(p?.repository?.full_name ?? ''), sha) } };
  }
  if (event !== 'push' || typeof p?.ref !== 'string' || !p.ref.startsWith('refs/heads/') || p.deleted)
    return { status: 202, result: { ignored: true } };
  const branch = p.ref.slice('refs/heads/'.length);
  const full = String(p.repository?.full_name ?? '');
  const apps = db
    .prepare(`SELECT * FROM apps WHERE lower(github_repo) = lower(?) AND branch = ? AND auto_deploy = 1`)
    .all(full, branch) as App[];
  // Watch paths: only apps with a changed file under theirs (a monorepo).
  const changed = changedFiles(p);
  const sha = typeof p.after === 'string' && /^[0-9a-f]{40}$/.test(p.after) ? p.after : null;
  const message = String(p.head_commit?.message ?? '');
  const deployed: string[] = [];
  const skipped: string[] = [];
  const waiting: string[] = [];
  const refused: string[] = [];
  for (const a of apps) {
    // Only for an app whose owner may use the App's token for this repo (apps.ts memberRepos).
    if (!a.github_installation_id && p.installation?.id && mayUseInstallation(a.owner_id, full))
      db.prepare('UPDATE apps SET github_installation_id = ? WHERE id = ?').run(p.installation.id, a.id);
    if (!pushTouches(a, changed)) {
      skipped.push(a.slug);
      continue;
    }
    // Deploy after the commit's GitHub checks pass (app-checks.ts).
    if (a.deploy_after_checks === 1 && sha) {
      waitForChecks(a, sha, message);
      waiting.push(a.slug);
      continue;
    }
    try {
      enqueueDeploy(a, 'push', null);
      deployed.push(a.slug);
    } catch (e) {
      // The owner is over their soft disk limit (quotas.ts): audited and reported there.
      refused.push(a.slug);
      console.error(`push ${a.slug}: ${(e as Error).message}`);
    }
  }
  return {
    status: 200,
    result: { deployed, skipped, ...(waiting.length ? { waiting } : {}), ...(refused.length ? { refused } : {}) },
  };
}
