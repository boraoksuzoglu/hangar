// Hangar core: panel API, panel UI (static), Studio gate. Later: MCP, backups.

import { Hono, type Context } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type http from 'node:http';
import { config } from './config.ts';
import { clientIp } from './client-ip.ts';
import { HSTS, panelCsp } from './security-headers.ts';
import { audit, db, type User } from './db.ts';
import { HttpError, errorBody, toErrorResponse, type ErrorCode, type ErrorParams } from './errors.ts';
import { SUPPORTED_LOCALES, normalizeLocale } from './i18n.ts';
import { notifyLocale, notifyT, savedUserLocale, setNotifyLocale, setUserLocale } from './locale.ts';
import { startUpgrade, upgradePlan, upgradesAvailable } from './upgrades.ts';
import * as svc from './services.ts';
import * as maint from './maintenance.ts';
import { runningChangelog, runningCommit, runningVersion } from './releases.ts';
import * as fns from './functions.ts';
import * as smtp from './smtp.ts';
import * as mig from './migrate.ts';
import * as dns from './dns.ts';
import * as verify from './verify.ts';
import * as drill from './drill.ts';
import * as pitr from './pitr.ts';
import * as uptime from './uptime.ts';
import * as stats from './stats.ts';
import * as jobs from './jobs.ts';
import * as secretFiles from './secret-files.ts';
import * as appFolders from './app-folders.ts';
import * as failover from './failover.ts';
import { runningMove } from './move-journal.ts';
import * as appRoutes from './app-routes.ts';
import * as addresses from './domains.ts';
import { effectiveWatchPaths, watchPathsOf } from './app-watch.ts';
import { checksOf, requiredChecksOf, startChecks } from './app-checks.ts';
import { onLogin } from './logins.ts';
import * as appUpd from './appupdates.ts';
import { startAlerts } from './alerts.ts';
import * as report from './report.ts';
import * as groups from './groups.ts';
import { groupGraph, saveLayout } from './group-graph.ts';
import { tokenUser } from './mcp.ts';
import * as quota from './quotas.ts';
import {
  checkSetupToken,
  createInvite,
  createSession,
  deleteInvite,
  deleteSession,
  deleteUserSessions,
  ensureSetupToken,
  finishSetup,
  hashPassword,
  loginBlocked,
  loginFailed,
  loginSucceeded,
  passwordProblem,
  sessionUser,
  SESSION_DAYS,
  takeInvite,
  userCount,
  verifyPassword,
} from './auth.ts';
import {
  getProject,
  createProject,
  deleteProject,
  isBusy,
  listProjects,
  liveStatus,
  projectAction,
  projectByDomain,
  setComponents,
  componentsOf,
  projectForUser,
  cloneProject,
  projectKeys,
  proxyStatus,
  publicUrl,
  localAddress,
  readMailTemplates,
  readSettings,
  syncProxy,
  writeMailTemplates,
  writeSettings,
  addDomain,
  extraDomains,
  removeDomain,
  setPrimaryDomain,
  setLimits,
  statusTone,
  PRIMARY_DOMAIN_TEXT,
} from './projects.ts';
import {
  STUDIO_COOKIE,
  ensureStudio,
  gatewayBasicAuth,
  issueTicket,
  redeemTicket,
  startStudioReaper,
  startingPage,
  studioRunning,
  studioSession,
  touch,
} from './studio.ts';
import { agent } from './agent.ts';
import * as nodes from './nodes.ts';
import { createToken, handleMcp, listTokens, revokeToken, setTokenScope } from './mcp.ts';
import { scopeOf, scopeView } from './scope.ts';
import * as github from './github.ts';
import * as notifier from './notify.ts';
import { currentProblems, history, startMonitor, type Host } from './monitor.ts';
import { startServerWatch } from './watch.ts';
import * as sec from './security.ts';
import {
  supabaseEnvNames,
  appAction,
  appForUser,
  canAccessApp,
  getApp,
  memberRepos,
  appUrl,
  appLocalAddresses,
  createApp,
  deleteApp,
  deployments,
  enqueueDeploy,
  listApps,
  linkedServices,
  liveContainer,
  liveFramework,
  liveSite,
  queueState,
  readEnv,
  recoverDeployments,
  redirectDomains,
  updateApp,
  writeEnv,
  type App,
} from './apps.ts';
import {
  backupHistory,
  backupProject,
  refuseDuringMove,
  backupSettings,
  backupSources,
  bucketBackups,
  backupStatus,
  backupsConfigured,
  freqOf,
  lastBackups,
  lastSlot,
  restoreFromBackup,
  runNightly,
  scheduleRunning,
  setBackupSettings,
  startBackupScheduler,
} from './backups.ts';
import { log } from '../../agent/src/log.ts';
import { every } from './schedule.ts';
import { reconcileOnBoot } from './recover.ts';
import { endRehearsal, rehearsal } from './rehearsal.ts';

type Env = { Variables: { user: User } };
const app = new Hono<Env>();
const SESSION_COOKIE = config.secureCookies ? '__Host-hangar_session' : 'hangar_session';
const PENDING_COOKIE = config.secureCookies ? '__Host-hangar_2fa' : 'hangar_2fa';
const REMEMBER_COOKIE = config.secureCookies ? '__Host-hangar_device' : 'hangar_device';

const hostOf = (c: Context) => (c.req.header('x-forwarded-host') ?? c.req.header('host') ?? '').toLowerCase();
// The client's address: X-Real-IP / X-Forwarded-For only from a proxy that
// sets them (client-ip.ts), else the socket's address.
const IP_TRUST = { proxyMode: config.proxyMode, trusted: config.trustedProxies };
const ipOf = (c: Context) =>
  clientIp(
    (c.env as { incoming?: http.IncomingMessage } | undefined)?.incoming?.socket?.remoteAddress,
    (n) => c.req.header(n),
    IP_TRUST,
  );

app.onError((err, c) => {
  const r = toErrorResponse(err);
  if (r.internal) log.error('core', err);
  return c.json(r.body, r.status as 400);
});

// An error answer from a route or middleware (same shape as thrown errors).
const fail = (c: Context, status: number, code: ErrorCode, params?: ErrorParams) =>
  c.json(errorBody(code, params), status as 400);

// ---------------- Studio gate (requests on project domains) ----------------

// The project domain of a Studio request. A joined server's proxy relays these
// to the panel over HTTPS with its relay key and the original host; the host
// counts only for projects that server runs.
const studioHost = (c: Context) => {
  const relay = c.req.header('x-hangar-node');
  if (!relay) return hostOf(c);
  const s = nodes.serverForRelay(relay);
  const host = (c.req.header('x-hangar-host') ?? '').toLowerCase();
  const p = s ? projectByDomain(host) : undefined;
  return p && p.server_id === s!.id ? host : '';
};

app.get('/__hangar/studio-auth', async (c) => {
  // nginx auth_request needs 401; Caddy's forward_auth (which sends
  // X-Forwarded-Uri) passes the answer to the browser, so redirect instead.
  const deny = () => (c.req.header('x-forwarded-uri') ? c.redirect('/__hangar/studio-login', 302) : c.body(null, 401));
  const p = studioSession(studioHost(c), getCookie(c, STUDIO_COOKIE));
  if (!p) return deny();
  if (studioRunning(p) !== 'running') return deny();
  touch(p);
  c.header('X-Hangar-Studio-Auth', await gatewayBasicAuth(p));
  return c.body(null, 204);
});

app.get('/__hangar/studio-login', async (c) => {
  const host = studioHost(c);
  const ticket = c.req.query('ticket');
  if (ticket) {
    const r = redeemTicket(host, ticket);
    if (!r) return c.redirect(`${config.panelUrl}/`, 302);
    setCookie(c, STUDIO_COOKIE, r.cookie, {
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      maxAge: 12 * 3600,
    });
    return c.redirect('/project/default', 302);
  }
  const p = studioSession(host, getCookie(c, STUDIO_COOKIE));
  if (!p) {
    const proj = projectByDomain(host);
    return c.redirect(proj ? `${config.panelUrl}/projects/${proj.slug}` : `${config.panelUrl}/`, 302);
  }
  if (studioRunning(p) === 'running') return c.redirect('/project/default', 302);
  ensureStudio(p).catch((e) => log.error('core', `studio start failed for ${p.slug}: ${e.message}`));
  return c.html(startingPage(getCookie(c, 'hangar_locale')));
});

// Everything else under /__hangar on a project domain does not exist.
app.all('/__hangar/*', (c) => c.body(null, 404));

// Only the panel's own host below this point.
app.use('*', async (c, next) => {
  if (config.proxyMode !== 'none' && hostOf(c) !== config.panelHost) return c.body(null, 404);
  await next();
  // Every panel response (security-headers.ts): HSTS only for an https panel.
  try {
    if (config.secureCookies) c.res.headers.set('Strict-Transport-Security', HSTS);
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
  } catch {}
});

// ---------------- MCP ----------------

app.all('/mcp', (c) => handleMcp(c.req.raw));

// GitHub push webhooks: signed by GitHub, no session or CSRF header.
app.post('/api/github/webhook', async (c) => {
  const r = github.handleWebhook(
    c.req.header('x-github-event'),
    c.req.header('x-hub-signature-256'),
    await c.req.text(),
  );
  return c.json(r.result, r.status as 200);
});

// ---------------- API ----------------

const api = new Hono<Env>();

// CSRF: mutating requests must carry a custom header (not sendable by plain
// cross-site forms) and, if present, a matching Origin.
api.use('*', async (c, next) => {
  // Bearer tokens (scripts, curl) are not sent by browsers on their own.
  const bearer = /^Bearer\s/i.test(c.req.header('authorization') ?? '');
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && !bearer) {
    if (c.req.header('x-hangar') !== '1') return fail(c, 403, 'CSRF_HEADER_MISSING');
    const origin = c.req.header('origin');
    if (origin && origin !== config.panelUrl) return fail(c, 403, 'CSRF_ORIGIN_MISMATCH');
  }
  c.header('Cache-Control', 'no-store');
  await next();
});

const body = async (c: Context): Promise<Record<string, any>> => {
  try {
    const b = await c.req.json();
    return b && typeof b === 'object' ? b : {};
  } catch {
    return {};
  }
};

function startSession(c: Context, userId: number, fresh = false) {
  const token = createSession(userId);
  if (fresh) sec.markFresh(token);
  setCookie(c, SESSION_COOKIE, token, {
    path: '/',
    secure: config.secureCookies,
    httpOnly: true,
    sameSite: 'Lax',
    maxAge: SESSION_DAYS * 86400,
  });
  // After the session cookie (clients that take the first cookie get the session).
  const u = db.prepare('SELECT id, email FROM users WHERE id = ?').get(userId) as
    { id: number; email: string } | undefined;
  if (u) onLogin(c, u, ipOf(c));
}

function rememberCookie(c: Context, userId: number) {
  setCookie(c, REMEMBER_COOKIE, sec.rememberDevice(userId), {
    path: '/',
    secure: config.secureCookies,
    httpOnly: true,
    sameSite: 'Lax',
    maxAge: sec.REMEMBER_DAYS * 86400,
  });
}

// Changes when the core restarts (the panel reloads itself after an update).
const BOOT_ID = Math.random().toString(36).slice(2, 10);

// Public status page (no session): only the monitors marked public.
// Never cached: a cached "closed" 404 (or an old list) would hide a monitor
// that was just marked public. The data is small and cheap to build.
api.get('/public/status', (c) => {
  const s = uptime.publicStatus();
  return s ? c.json(s) : fail(c, 404, 'NOT_FOUND');
});

api.get('/state', (c) => {
  const user = sessionUser(getCookie(c, SESSION_COOKIE));
  const twoFactor = user
    ? {
        methods: sec.methods(user.id),
        required: sec.requires2fa(user),
        setupRequired: sec.requires2fa(user) && !sec.hasSecondFactor(user.id) && !sec.isTrustedIp(ipOf(c)),
        trustedIp: sec.isTrustedIp(ipOf(c)),
      }
    : null;
  // The version only for signed-in users (it tells an outsider which fixes are missing).
  return c.json({
    needsSetup: userCount() === 0,
    user: user ? { ...user, locale: savedUserLocale(user.id) } : null,
    twoFactor,
    orgName: config.orgName,
    domainSuffix: config.domainSuffix,
    proxyMode: config.proxyMode,
    bootId: BOOT_ID,
    ...(user ? { version: runningVersion(), rehearsal: rehearsal() } : {}),
  });
});

api.post('/setup', async (c) => {
  const b = await body(c);
  if (userCount() > 0) throw new HttpError(409, 'SETUP_ALREADY_DONE');
  if (!checkSetupToken(b.token)) throw new HttpError(403, 'SETUP_LINK_INVALID');
  const email = String(b.email ?? '').trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'EMAIL_INVALID');
  const problem = passwordProblem(b.password);
  if (problem) throw new HttpError(400, problem.code, problem.params);
  const res = db
    .prepare(`INSERT INTO users (email, password_hash, role) VALUES (?, ?, 'admin')`)
    .run(email, await hashPassword(b.password));
  finishSetup();
  const id = Number(res.lastInsertRowid);
  audit(id, 'setup.admin', email);
  startSession(c, id);
  return c.json({ ok: true });
});

api.post('/login', async (c) => {
  const b = await body(c);
  const email = String(b.email ?? '').trim();
  const ip = ipOf(c);
  if (loginBlocked(ip, email)) {
    notifier.notify(
      'security',
      {
        title: notifyT('auth:loginBlocked.title'),
        text: notifyT('auth:loginBlocked.text'),
        severity: 'warn',
        icon: '🔐',
        link: `${config.panelUrl}/settings/audit`,
        fields: [{ name: 'IP', value: ip }],
      },
      { key: ip, everyMs: 3600_000 },
    );
    throw new HttpError(429, 'LOGIN_RATE_LIMITED');
  }
  const row = db.prepare('SELECT id, password_hash FROM users WHERE email = ?').get(email) as
    { id: number; password_hash: string } | undefined;
  // Same work whether or not the user exists.
  const ok = row ? await verifyPassword(String(b.password ?? ''), row.password_hash) : (await hashPassword('x'), false);
  if (!row || !ok) {
    loginFailed(ip, email);
    audit(null, 'login.failed', email, ip);
    throw new HttpError(401, 'LOGIN_INVALID');
  }
  loginSucceeded(email);
  if (sec.isTrustedIp(ip)) {
    audit(row.id, 'login.trusted_ip', email, ip);
    startSession(c, row.id, true);
    return c.json({ ok: true });
  }
  if (sec.hasSecondFactor(row.id)) {
    if (sec.isRemembered(row.id, getCookie(c, REMEMBER_COOKIE))) {
      audit(row.id, 'login.remembered_device', email, ip);
      startSession(c, row.id);
      return c.json({ ok: true });
    }
    setCookie(c, PENDING_COOKIE, sec.createPending(row.id, b.remember === true), {
      path: '/',
      secure: config.secureCookies,
      httpOnly: true,
      sameSite: 'Lax',
      maxAge: 300,
    });
    return c.json({ needs2fa: true, methods: sec.methods(row.id) });
  }
  audit(row.id, 'login', email, ip);
  startSession(c, row.id);
  return c.json({ ok: true });
});

function finishPending(c: Context, userId: number, remember: boolean, how: string) {
  sec.dropPending(getCookie(c, PENDING_COOKIE));
  deleteCookie(c, PENDING_COOKIE, { path: '/', secure: config.secureCookies });
  const u = db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string };
  audit(userId, `login.${how}`, u.email, ipOf(c));
  loginSucceeded(u.email);
  startSession(c, userId, true);
  if (remember) rememberCookie(c, userId);
}

api.post('/login/2fa', async (c) => {
  const b = await body(c);
  const p = sec.getPending(getCookie(c, PENDING_COOKIE));
  if (!p) throw new HttpError(401, 'LOGIN_EXPIRED');
  const method = String(b.method ?? '');
  if (!sec.verifyCode(p.userId, method, b.code, ipOf(c))) throw new HttpError(401, 'CODE_INVALID');
  finishPending(c, p.userId, p.remember || b.remember === true, `2fa_${method}`);
  return c.json({ ok: true });
});

api.post('/login/passkey/options', async (c) => {
  const p = sec.getPending(getCookie(c, PENDING_COOKIE));
  return c.json(await sec.passkeyAuthOptions(p ? p.userId : null));
});

api.post('/login/passkey/verify', async (c) => {
  const b = await body(c);
  const p = sec.getPending(getCookie(c, PENDING_COOKIE));
  const userId = await sec.passkeyVerify(b.challengeId, b.response, ipOf(c), { passwordless: !p });
  if (p && p.userId !== userId) throw new HttpError(400, 'PASSKEY_WRONG_ACCOUNT');
  finishPending(c, userId, (p?.remember ?? false) || b.remember === true, p ? '2fa_passkey' : 'passkey');
  return c.json({ ok: true });
});

api.post('/invites/accept', async (c) => {
  const b = await body(c);
  const inv = typeof b.token === 'string' ? takeInvite(b.token) : null;
  if (!inv) throw new HttpError(400, 'INVITE_INVALID');
  const problem = passwordProblem(b.password);
  if (problem) throw new HttpError(400, problem.code, problem.params);
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(inv.email)) throw new HttpError(409, 'EMAIL_TAKEN');
  const res = db
    .prepare('INSERT INTO users (email, password_hash, role) VALUES (?, ?, ?)')
    .run(inv.email, await hashPassword(b.password), inv.role);
  deleteInvite(b.token);
  // A new member starts with the default quota (Settings → Users).
  quota.applyDefaults(Number(res.lastInsertRowid));
  audit(Number(res.lastInsertRowid), 'invite.accepted', inv.email);
  startSession(c, Number(res.lastInsertRowid));
  return c.json({ ok: true });
});

api.get('/invites/:token', (c) => {
  const inv = takeInvite(c.req.param('token'));
  if (!inv) throw new HttpError(404, 'INVITE_INVALID');
  return c.json({ email: inv.email });
});

// ---- joining servers (no session: the node token or nothing) ----
api.get('/nodes/install.sh', (c) =>
  c.body(nodes.installScript(), 200, {
    'content-type': 'text/x-shellscript; charset=utf-8',
    'cache-control': 'no-store',
  }),
);
// Files a joined server fetches from the panel (an uploaded source archive).
api.get('/nodes/files', async (c) => {
  const m = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
  const main = !!m && nodes.isMainToken(m[1]);
  if (!m || (!main && !nodes.serverForToken(m[1]))) return fail(c, 401, 'TOKEN_INVALID');
  const name = c.req.query('name') ?? '';
  if (!/^uploads\/[a-z0-9-]+\.(tgz|zip)$/.test(name) && !(main && name === 'registry-backup.db'))
    return fail(c, 400, 'FILE_INVALID');
  const file = path.join(config.dataDir, name);
  if (!fs.existsSync(file)) return fail(c, 404, 'NOT_FOUND');
  return new Response(fs.readFileSync(file), {
    headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' },
  });
});
api.get('/nodes/source.tgz', async (c) => {
  const m = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
  if (!m || !nodes.serverForToken(m[1])) return fail(c, 401, 'TOKEN_INVALID');
  nodes.notAway();
  const r = await agent<{ file: string; commit: string }>('POST', '/hangar/source-bundle', {}, 5 * 60_000);
  const data = fs.readFileSync(path.join(config.dataDir, r.file));
  return new Response(data, {
    headers: { 'content-type': 'application/gzip', 'x-hangar-commit': r.commit, 'cache-control': 'no-store' },
  });
});

// Accounts that must use 2-step login can only set it up until they do.
const needs2faSetup = (c: Context, user: User) =>
  sec.requires2fa(user) && !sec.hasSecondFactor(user.id) && !sec.isTrustedIp(ipOf(c));

// Upload an app's source as one archive (tar.gz or zip) and optionally
// deploy it: from the panel (session) or from a laptop with an MCP token:
//   tar czf - --exclude=node_modules --exclude=.next . | curl -T - -H "Authorization: Bearer hgr_…" "<panel>/api/apps/<slug>/source/archive?deploy=1"
api.put('/apps/:slug/source/archive', async (c) => {
  const m = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
  let user = sessionUser(getCookie(c, SESSION_COOKIE));
  // A session gets the same 2FA-setup gate as every other session route (below); tokens follow /mcp's rules.
  if (user && needs2faSetup(c, user)) return fail(c, 403, 'TWO_FACTOR_SETUP_REQUIRED');
  if (!user && m) {
    const t = tokenUser(m[1]);
    if (t?.t.read_only) return fail(c, 403, 'TOKEN_SCOPE_FORBIDDEN');
    // A limited token's user reaches only its own apps (appForUser below).
    user = t?.user ?? null;
  }
  if (!user) return fail(c, 401, 'SESSION_OR_TOKEN_REQUIRED');
  const a = appForUser(user, c.req.param('slug'));
  if (a.repo_url) throw new HttpError(409, 'APP_SOURCE_FROM_GIT_UPLOAD');
  fs.mkdirSync(path.join(config.dataDir, 'uploads'), { recursive: true });
  const id = randomBytes(8).toString('hex');
  const file = path.join(config.dataDir, 'uploads', `${id}.part`);
  const body = c.req.raw.body;
  if (!body) throw new HttpError(400, 'ARCHIVE_REQUIRED');
  let size = 0;
  // pipeline: a file that cannot be written (no space, no permission) fails this request only.
  try {
    await pipeline(
      body as unknown as AsyncIterable<Uint8Array>,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > 200 * 1024 * 1024) throw new HttpError(413, 'ARCHIVE_TOO_LARGE');
          yield chunk;
        }
      },
      fs.createWriteStream(file, { mode: 0o644 }),
    );
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  // A large upload takes a while: still allowed, and still the same app?
  const still = m && !sessionUser(getCookie(c, SESSION_COOKIE)) ? tokenUser(m[1])?.user : user;
  const now = still && getApp(a.slug);
  if (!now || now.id !== a.id || !canAccessApp(still, now)) {
    fs.rmSync(file, { force: true });
    throw new HttpError(404, 'APP_NOT_FOUND');
  }
  // zip or tar.gz, told apart by the first bytes ("PK" / 1f 8b).
  const head = Buffer.alloc(2);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, head, 0, 2, 0);
  fs.closeSync(fd);
  const name = `uploads/${id}.${head.toString('latin1') === 'PK' ? 'zip' : 'tgz'}`;
  fs.renameSync(file, path.join(config.dataDir, name));
  const r = await agent<{ count: number; bytes: number; excluded: number }>(
    'PUT',
    `/apps/${a.slug}/source/archive`,
    { file: name },
    15 * 60_000,
  );
  fs.rmSync(path.join(config.dataDir, name), { force: true }); // a joined server downloaded its own copy
  audit(user.id, 'app.source', a.slug, `archive ${r.count} files`);
  const d =
    c.req.query('deploy') === '1' || c.req.query('deploy') === 'true' ? enqueueDeploy(a, 'manual', user.id) : null;
  return c.json({ ...r, deployment_id: d?.id ?? null, url: appUrl(a) });
});

// Everything below needs a session.
api.use('*', async (c, next) => {
  const user = sessionUser(getCookie(c, SESSION_COOKIE));
  if (!user) return fail(c, 401, 'SESSION_REQUIRED');
  c.set('user', user);
  // Accounts that must use 2-step login can only set it up until they do.
  if (needs2faSetup(c, user) && !/^\/api\/(me|logout)(\/|$)/.test(c.req.path))
    return fail(c, 403, 'TWO_FACTOR_SETUP_REQUIRED');
  await next();
});

const fresh = (c: Context<Env>) => sec.requireFresh(c.get('user'), getCookie(c, SESSION_COOKIE), ipOf(c));

const adminOnly = async (c: Context<Env>, next: () => Promise<void>) => {
  if (c.get('user').role !== 'admin') return fail(c, 403, 'ADMIN_REQUIRED');
  await next();
};

api.post('/logout', (c) => {
  deleteSession(getCookie(c, SESSION_COOKIE));
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: config.secureCookies });
  return c.json({ ok: true });
});

api.post('/me/password', async (c) => {
  const b = await body(c);
  const user = c.get('user');
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id) as { password_hash: string };
  if (!(await verifyPassword(String(b.current ?? ''), row.password_hash)))
    throw new HttpError(400, 'PASSWORD_CURRENT_INVALID');
  const problem = passwordProblem(b.password);
  if (problem) throw new HttpError(400, problem.code, problem.params);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(b.password), user.id);
  deleteUserSessions(user.id, getCookie(c, SESSION_COOKIE));
  sec.forgetDevices(user.id);
  audit(user.id, 'password.change');
  return c.json({ ok: true });
});

// ---- 2-step login: own account ----

// The panel language of the signed-in user (null: follow the browser).
api.patch('/account', async (c) => {
  const b = await body(c);
  if (!('locale' in b)) throw new HttpError(400, 'NOTHING_TO_CHANGE');
  const locale = b.locale === null || b.locale === '' ? null : normalizeLocale(b.locale);
  if (b.locale !== null && b.locale !== '' && !locale)
    throw new HttpError(400, 'LOCALE_UNSUPPORTED', {
      locale: String(b.locale).slice(0, 20),
      supported: SUPPORTED_LOCALES.join(', '),
    });
  setUserLocale(c.get('user').id, locale);
  return c.json({ ok: true, locale });
});

api.get('/me/security', (c) => {
  const u = c.get('user');
  return c.json({
    methods: sec.methods(u.id),
    passkeys: sec.listPasskeys(u.id),
    required: sec.requires2fa(u),
    trustedIp: sec.isTrustedIp(ipOf(c)),
  });
});
api.post('/me/2fa/totp/start', (c) => {
  fresh(c);
  return c.json(sec.startTotp(c.get('user')));
});
api.post('/me/2fa/totp/confirm', async (c) => {
  const r = sec.confirmTotp(c.get('user'), (await body(c)).code);
  sec.markFresh(getCookie(c, SESSION_COOKIE)!);
  return c.json(r);
});
api.delete('/me/2fa/totp', (c) => {
  fresh(c);
  sec.disableTotp(c.get('user'));
  return c.json({ ok: true });
});
api.post('/me/2fa/recovery', (c) => {
  fresh(c);
  return c.json({ recoveryCodes: sec.regenerateRecovery(c.get('user')) });
});
api.post('/me/passkeys/options', async (c) => {
  fresh(c);
  return c.json(await sec.passkeyRegistrationOptions(c.get('user')));
});
api.post('/me/passkeys/verify', async (c) => {
  const b = await body(c);
  const r = await sec.passkeyRegister(c.get('user'), b.challengeId, b.response, b.name);
  sec.markFresh(getCookie(c, SESSION_COOKIE)!);
  return c.json(r);
});
api.delete('/me/passkeys/:id', (c) => {
  fresh(c);
  sec.deletePasskey(c.get('user'), c.req.param('id'));
  return c.json({ ok: true });
});
api.post('/me/reauth', async (c) => {
  const b = await body(c);
  if (!sec.verifyCode(c.get('user').id, String(b.method ?? ''), b.code, ipOf(c)))
    throw new HttpError(401, 'CODE_INVALID');
  sec.markFresh(getCookie(c, SESSION_COOKIE)!);
  return c.json({ ok: true });
});
api.post('/me/reauth/passkey/options', async (c) => c.json(await sec.passkeyAuthOptions(c.get('user').id)));
api.post('/me/reauth/passkey/verify', async (c) => {
  const b = await body(c);
  await sec.passkeyVerify(b.challengeId, b.response, ipOf(c), { passwordless: false });
  sec.markFresh(getCookie(c, SESSION_COOKIE)!);
  return c.json({ ok: true });
});
api.post('/me/devices/forget', (c) => {
  sec.forgetDevices(c.get('user').id);
  deleteUserSessions(c.get('user').id, getCookie(c, SESSION_COOKIE));
  deleteCookie(c, REMEMBER_COOKIE, { path: '/', secure: config.secureCookies });
  return c.json({ ok: true });
});

// ---- security settings (admin) ----

api.get('/security', adminOnly, (c) => c.json({ ...sec.securitySettings(), yourIp: ipOf(c) }));
api.put('/security', adminOnly, async (c) => {
  fresh(c);
  return c.json(sec.saveSecuritySettings(c.get('user'), await body(c)));
});
api.post('/users/:id/reset-2fa', adminOnly, (c) => {
  fresh(c);
  const id = Number(c.req.param('id'));
  if (id === c.get('user').id) throw new HttpError(400, 'TWO_FACTOR_RESET_SELF');
  const u = db.prepare('SELECT id, email, role FROM users WHERE id = ?').get(id) as User | undefined;
  if (!u) throw new HttpError(404, 'USER_NOT_FOUND');
  sec.resetTwoFactor(c.get('user').id, u);
  return c.json({ ok: true });
});

// ---- users (admin) ----

// Audit log: newest first, paged by id. `kind` is an action prefix such as
// "login" or "app"; `q` searches the action, target, detail and e-mail.
// Rehearsal mode (rehearsal.ts): an admin ends it when this copy takes over.
api.post('/rehearsal/end', adminOnly, async (c) => c.json(await endRehearsal(c.get('user'))));

api.get('/audit', adminOnly, (c) => {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const before = Number(c.req.query('before') ?? 0);
  if (before > 0) {
    where.push('a.id < ?');
    args.push(before);
  }
  const kinds = (c.req.query('kind') ?? '').split(',').filter((k) => /^[a-z0-9_]+$/.test(k));
  if (kinds.length) {
    where.push(`(${kinds.map(() => `(a.action = ? OR a.action LIKE ?)`).join(' OR ')})`);
    for (const k of kinds) args.push(k, `${k}.%`);
  }
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  if (q) {
    where.push(
      `(a.action LIKE ? ESCAPE '\\' OR a.target LIKE ? ESCAPE '\\' OR a.detail LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')`,
    );
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    args.push(like, like, like, like);
  }
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 500);
  const rows = db
    .prepare(
      `SELECT a.id, a.at, a.action, a.target, a.detail, a.user_id AS userId, u.email
       FROM audit a LEFT JOIN users u ON u.id = a.user_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY a.id DESC LIMIT ?`,
    )
    .all(...args, limit + 1) as { id: number }[];
  return c.json({ entries: rows.slice(0, limit), more: rows.length > limit });
});

api.get('/users', adminOnly, async (c) => {
  await quota.freshDisk(5_000);
  const rows = db.prepare('SELECT id, email, role, created_at FROM users ORDER BY id').all() as (Omit<User, 'scope'> & {
    created_at: string;
  })[];
  // Each member's quota and what they use now (admins: unlimited).
  const users = await Promise.all(
    rows.map(async (u) => ({
      ...u,
      ...(u.role === 'member' ? await quota.quotaView(u.id) : { unlimited: true, quota: null, usage: null }),
    })),
  );
  const invites = db
    .prepare('SELECT email, role, expires_at FROM invites WHERE expires_at > ? ORDER BY email')
    .all(Date.now());
  return c.json({
    users,
    invites,
    defaults: quota.quotaDefaults(),
    presets: quota.PRESETS,
    servers: [{ id: 0, name: nodes.mainLabel() }, ...nodes.listServers().map((x) => ({ id: x.id, name: x.name }))],
    domainSuffix: config.domainSuffix || null,
  });
});

// ---- quotas (admin sets, everyone reads their own) ----
api.put('/users/:id/quota', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  return c.json({
    quota: quota.setQuota(c.get('user'), Number(c.req.param('id')), b.quota === undefined ? b : b.quota),
  });
});
api.put('/quota-defaults', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  return c.json({ defaults: quota.setQuotaDefaults(c.get('user'), b.quota === undefined ? b : b.quota) });
});
// Measure every resource's disk use now (it is measured every 10 minutes otherwise).
api.post('/quota/disk/refresh', adminOnly, async (c) => {
  await quota.refreshDisk();
  return c.json({ ok: true });
});
api.get('/me/quota', async (c) => {
  const u = c.get('user');
  if (u.role === 'admin') return c.json({ unlimited: true, quota: null, usage: null, cpuDefault: null });
  await quota.freshDisk(5_000);
  return c.json(await quota.quotaView(u.id));
});

api.post('/users/invite', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  const email = String(b.email ?? '').trim();
  const role = b.role === 'admin' ? 'admin' : 'member';
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'EMAIL_INVALID');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'EMAIL_TAKEN');
  const token = createInvite(email, role, c.get('user').id);
  audit(c.get('user').id, 'invite.create', email, role);
  return c.json({ url: `${config.panelUrl}/invite#token=${token}`, expiresInDays: 7 });
});

api.patch('/users/:id', adminOnly, async (c) => {
  fresh(c);
  const id = Number(c.req.param('id'));
  const b = await body(c);
  if (b.role !== 'admin' && b.role !== 'member') throw new HttpError(400, 'ROLE_INVALID');
  if (id === c.get('user').id) throw new HttpError(400, 'ROLE_CHANGE_SELF');
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(b.role, id);
  // A new member (formerly an admin) gets the default quota unless they have one.
  if (b.role === 'member') quota.applyDefaults(id);
  audit(c.get('user').id, 'user.role', String(id), b.role);
  return c.json({ ok: true });
});

api.delete('/users/:id', adminOnly, (c) => {
  fresh(c);
  const id = Number(c.req.param('id'));
  if (id === c.get('user').id) throw new HttpError(400, 'USER_DELETE_SELF');
  const owned = (db.prepare('SELECT count(*) AS n FROM projects WHERE owner_id = ?').get(id) as { n: number }).n;
  if (owned) throw new HttpError(409, 'USER_HAS_PROJECTS');
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  audit(c.get('user').id, 'user.delete', String(id));
  return c.json({ ok: true });
});

api.delete('/invites/:email', adminOnly, (c) => {
  db.prepare('DELETE FROM invites WHERE email = ?').run(c.req.param('email') ?? '');
  return c.json({ ok: true });
});

// ---- projects ----

function projectView(
  p: ReturnType<typeof projectForUser> & { owner_email?: string | null },
  live?: { memBytes: number; services: Record<string, unknown> },
) {
  return {
    server: p.server_id ?? null,
    serverName: nodes.serverName(p.server_id),
    components: componentsOf(p),
    group: groups.groupRef(p),
    slug: p.slug,
    name: p.name,
    domain: p.domain,
    url: publicUrl(p),
    // Where its gateway listens on its server (proxy mode none: your proxy forwards here).
    localAddress: localAddress(p),
    status: p.status,
    statusMessage: p.status_message,
    statusTone: statusTone(p.status_message),
    primaryDomainChanged: !!p.status_message?.startsWith(PRIMARY_DOMAIN_TEXT),
    busy: isBusy(p.slug),
    ownerEmail: p.owner_email ?? null,
    createdAt: p.created_at,
    memBytes: live?.memBytes ?? null,
    containers: live ? Object.keys(live.services).length : 0,
    studio: studioRunning(p),
    cpus: p.cpus ?? null,
  };
}

api.get('/projects', async (c) => {
  const [live, upgrades] = await Promise.all([liveStatus(), upgradesAvailable()]);
  const last = lastBackups();
  return c.json({
    projects: listProjects(c.get('user')).map((p) => ({
      ...projectView(p, live[p.slug]),
      lastBackupAt: last[p.slug]?.finished_at ?? null,
      upgradeAvailable: upgrades[p.slug] ? !upgrades[p.slug].upToDate && !upgrades[p.slug].blocked : false,
    })),
  });
});

api.post('/projects', async (c) => {
  const p = await createProject(c.get('user'), await body(c));
  return c.json({ project: projectView(p) }, 201);
});

api.get('/projects/:slug', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const [live, st, proxy, upgrades] = await Promise.all([
    liveStatus(),
    agent<{ services: { service: string; state: string; health: string; status: string }[] }>(
      'GET',
      `/projects/${p.slug}`,
    ).catch(() => ({ services: [] })),
    proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>),
    upgradesAvailable(),
  ]);
  const owner = p.owner_id
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(p.owner_id) as { email: string } | undefined)
    : undefined;
  return c.json({
    project: {
      ...projectView({ ...p, owner_email: owner?.email ?? null }, live[p.slug]),
      upgradeAvailable: upgrades[p.slug] ? !upgrades[p.slug].upToDate && !upgrades[p.slug].blocked : false,
    },
    services: st.services.map((s) => ({
      ...s,
      memBytes: (live[p.slug]?.services as any)?.[s.service]?.memBytes ?? null,
    })),
    domainStatus: p.domain ? (proxy[p.domain] ?? null) : null,
  });
});

// ---- Edge Functions ----
api.get('/projects/:slug/functions', async (c) =>
  c.json(await fns.functionsStatus(projectForUser(c.get('user'), c.req.param('slug')))),
);
api.get('/projects/:slug/functions-logs', async (c) =>
  c.json(
    await fns.functionLogs(projectForUser(c.get('user'), c.req.param('slug')), Number(c.req.query('lines') ?? 300)),
  ),
);
api.put('/projects/:slug/functions-secrets', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  return c.json(await fns.setSecrets(c.get('user'), p, await body(c)));
});
api.put('/projects/:slug/functions-verify-jwt', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json(await fns.setVerifyJwt(c.get('user'), p, (await body(c)).verifyJwt === true));
});
api.get('/projects/:slug/functions/:name', async (c) =>
  c.json(await fns.getFunction(projectForUser(c.get('user'), c.req.param('slug')), c.req.param('name'))),
);
api.put('/projects/:slug/functions/:name', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json(await fns.deployFunction(c.get('user'), p, c.req.param('name'), await body(c)));
});
api.delete('/projects/:slug/functions/:name', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  return c.json(await fns.deleteFunction(c.get('user'), p, c.req.param('name')));
});
api.post('/projects/:slug/functions/:name/invoke', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json(await fns.invokeFunction(p, c.req.param('name'), await body(c)));
});

// ---- base images of apps: weekly check ----
api.get('/app-updates', (c) => {
  const st = appUpd.appUpdates();
  const mine = new Set(listApps(c.get('user')).map((a) => a.slug));
  return c.json({
    checkedAt: st.checkedAt,
    apps: Object.fromEntries(Object.entries(st.apps).filter(([slug]) => mine.has(slug))),
  });
});
api.post('/app-updates/check', adminOnly, async (c) => c.json(await appUpd.checkAppUpdates()));

// ---- upload apps: their source on Hangar ----
api.get('/apps/:slug/source', async (c) =>
  c.json(await agent('GET', `/apps/${appOf(c).slug}/source?prefix=${encodeURIComponent(c.req.query('prefix') ?? '')}`)),
);
api.put('/apps/:slug/source', async (c) => {
  const a = appOf(c);
  if (a.repo_url) throw new HttpError(409, 'APP_SOURCE_FROM_GIT');
  const b = await body(c);
  const r = await agent<{ count: number }>(
    'PUT',
    `/apps/${a.slug}/source`,
    { files: b.files, delete: b.delete, replaceAll: b.replaceAll === true },
    10 * 60_000,
  );
  audit(c.get('user').id, 'app.source', a.slug, `${Array.isArray(b.files) ? b.files.length : 0} files`);
  const d = b.deploy === true ? enqueueDeploy(a, 'manual', c.get('user').id) : null;
  return c.json({ ...r, deployment_id: d?.id ?? null });
});
api.get('/apps/:slug/source/archive', async (c) => {
  const a = appOf(c);
  const r = await agent<{ file: string }>('POST', `/apps/${a.slug}/source/archive`, {}, 10 * 60_000);
  const file = path.join(config.dataDir, r.file);
  // On another server the archive was written there.
  const data = !nodes.isHere(a.server_id)
    ? Buffer.from(
        (await nodes.agentOn<{ data: string }>(a.server_id, 'POST', '/files/take', { name: r.file }, 10 * 60_000)).data,
        'base64',
      )
    : fs.readFileSync(file);
  fs.rmSync(file, { force: true });
  return new Response(data, {
    headers: {
      'content-type': 'application/gzip',
      'content-disposition': `attachment; filename="${a.slug}-source.tar.gz"`,
    },
  });
});

// ---- app jobs: cron and workers ----
const appOf = (c: Context<Env>) => appForUser(c.get('user'), c.req.param('slug') ?? '');
api.get('/apps/:slug/jobs', async (c) => {
  const a = appOf(c);
  const list = jobs
    .listJobs(a)
    .map((j) => ({ ...j, next: j.kind === 'cron' && j.enabled ? jobs.nextRuns(j.schedule, j.tz, 3) : [] }));
  const workers = list.some((j) => j.kind === 'worker')
    ? (await jobs.workerStatus(a).catch(() => ({ workers: [] }))).workers
    : [];
  return c.json({ jobs: list, workers });
});
api.post('/apps/:slug/jobs', async (c) =>
  c.json({ job: await jobs.createJob(c.get('user'), appOf(c), await body(c)) }, 201),
);
api.patch('/apps/:slug/jobs/:id', async (c) =>
  c.json({ job: await jobs.updateJob(c.get('user'), appOf(c), Number(c.req.param('id')), await body(c)) }),
);
api.delete('/apps/:slug/jobs/:id', async (c) => {
  await jobs.deleteJob(c.get('user'), appOf(c), Number(c.req.param('id')));
  return c.json({ ok: true });
});
api.post('/apps/:slug/jobs/:id/run', async (c) =>
  c.json(await jobs.runJobNow(c.get('user'), appOf(c), Number(c.req.param('id')))),
);
api.get('/apps/:slug/workers/:name/logs', async (c) =>
  c.json(await jobs.workerLogs(appOf(c), c.req.param('name') ?? '', Number(c.req.query('lines') ?? 300))),
);
api.get('/cron/preview', (c) => {
  const expr = c.req.query('expr') ?? '';
  const tz = c.req.query('tz') ?? 'UTC';
  return c.json({ valid: !!jobs.parseCron(expr), next: jobs.parseCron(expr) ? jobs.nextRuns(expr, tz, 3) : [] });
});

api.get('/apps/:slug/stats', (c) =>
  c.json(stats.appStats(appForUser(c.get('user'), c.req.param('slug') ?? '').slug, c.req.query('range') ?? '24h')),
);
api.get('/projects/:slug/stats', (c) =>
  c.json(stats.projectStats(projectForUser(c.get('user'), c.req.param('slug') ?? ''), c.req.query('range') ?? '24h')),
);

// Resource limits: everyone with access sees them, admins change them.
api.get('/projects/:slug/limits', async (c) =>
  c.json(await agent('GET', `/projects/${projectForUser(c.get('user'), c.req.param('slug')).slug}/limits`)),
);
api.put('/projects/:slug/limits', adminOnly, async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  if (p.status !== 'running') throw new HttpError(409, 'PROJECT_NOT_RUNNING');
  const b = await body(c);
  return c.json(await setLimits(c.get('user'), p, { memory: b.memory, cpus: b.cpus }));
});
api.get('/projects/:slug/pitr', async (c) =>
  c.json(await pitr.pitrStatus(projectForUser(c.get('user'), c.req.param('slug')))),
);
api.put('/projects/:slug/pitr', async (c) => {
  fresh(c);
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json(await pitr.setPitr(c.get('user'), p, (await body(c)).enabled === true));
});
api.post('/projects/:slug/pitr/restore', async (c) => {
  fresh(c);
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json({ project: projectView(await pitr.pitrRestore(c.get('user'), p, await body(c))) }, 202);
});

// Staging -> live schema changes (pg-delta). The target is backed up first.
api.post('/projects/:slug/schema-diff', async (c) => {
  const target = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  const b = await body(c);
  const source = projectForUser(c.get('user'), typeof b.source === 'string' ? b.source : '');
  if ((source.server_id ?? null) !== (target.server_id ?? null)) throw new HttpError(400, 'PROJECTS_DIFFERENT_SERVERS');
  const plan = await agent<{ id: string }>(
    'POST',
    `/projects/${target.slug}/schema-diff`,
    { source: source.slug },
    15 * 60_000,
  );
  nodes.rememberPlan(plan.id, target.server_id);
  return c.json(plan);
});
api.post('/projects/:slug/schema-diff/:id/apply', async (c) => {
  fresh(c);
  const user = c.get('user');
  const target = projectForUser(user, c.req.param('slug') ?? '');
  const b = await body(c);
  if (b.confirm !== target.slug) throw new HttpError(400, 'CONFIRM_SLUG_MISMATCH');
  let backup = null;
  if ((await agent<{ configured: boolean }>('GET', '/backup/status')).configured) {
    const r = await backupProject(target.slug, 'manual', user.id);
    if (r.status !== 'ok') throw new HttpError(500, 'PRE_CHANGE_BACKUP_FAILED', { detail: String(r.message ?? '') });
    backup = r.prefix;
  }
  const r = await agent(
    'POST',
    `/schema-diff/${encodeURIComponent(c.req.param('id') ?? '')}/apply`,
    { allowDataLoss: b.allowDataLoss === true },
    60 * 60_000,
  );
  audit(
    user.id,
    'project.schema_apply',
    target.slug,
    `${String(b.source ?? '')}${backup ? ` (backup ${backup})` : ''}`,
  );
  return c.json({ ...(r as object), backup });
});

api.post('/projects/:slug/clone', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json({ project: projectView(await cloneProject(c.get('user'), p, await body(c))) }, 202);
});

api.get('/projects/:slug/upgrade', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const { backupStatus } = await import('./backups.ts');
  const [plan, backups] = await Promise.all([upgradePlan(p), backupStatus()]);
  return c.json({ ...plan, backupConfigured: backups.configured });
});

api.post('/projects/:slug/upgrade', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const b = await body(c);
  return c.json(
    { project: projectView(await startUpgrade(c.get('user'), p, { skipBackup: b.skipBackup === true })) },
    202,
  );
});

api.post('/projects/:slug/actions/:act', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  await projectAction(c.get('user'), p, c.req.param('act'));
  return c.json({ ok: true });
});

// ---- optional parts of a project (Realtime) ----
api.get('/projects/:slug/features', async (c) =>
  c.json(await agent('GET', `/projects/${projectForUser(c.get('user'), c.req.param('slug') ?? '').slug}/features`)),
);
api.put('/projects/:slug/features', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  return c.json(await setComponents(c.get('user'), p, await body(c)));
});

// ---- where the Storage files are: the server's disk or a bucket (admin) ----
api.get('/projects/:slug/files', adminOnly, async (c) =>
  c.json(
    await (await import('./project-files.ts')).filesView(projectForUser(c.get('user'), c.req.param('slug') ?? '')),
  ),
);
api.post('/projects/:slug/files/move', adminOnly, async (c) => {
  fresh(c);
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  return c.json(await (await import('./project-files.ts')).moveFiles(c.get('user'), p, await body(c)), 202);
});
api.delete('/projects/:slug/files/disk', adminOnly, async (c) => {
  fresh(c);
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  return c.json(await (await import('./project-files.ts')).dropLocalFiles(c.get('user'), p));
});

// ---- savings suggestions (unused components; never applied by themselves) ----
api.get('/projects/:slug/savings', async (c) =>
  c.json({
    savings: (await import('./savings.ts')).savingsFor(projectForUser(c.get('user'), c.req.param('slug') ?? '')),
  }),
);
api.post('/projects/:slug/savings/dismiss', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  (await import('./savings.ts')).dismissSaving(c.get('user'), p.slug, (await body(c)).component);
  return c.json({ ok: true });
});
api.get('/savings', adminOnly, async (c) => c.json((await import('./savings.ts')).allSavings()));

// ---- moving to another server (admin) ----
api.post('/projects/:slug/move', adminOnly, async (c) => {
  fresh(c);
  return c.json(
    await (
      await import('./move.ts')
    ).moveProject(c.get('user'), projectForUser(c.get('user'), c.req.param('slug') ?? ''), await body(c)),
    202,
  );
});
api.post('/apps/:slug/move', adminOnly, async (c) => {
  fresh(c);
  return c.json(
    await (
      await import('./move.ts')
    ).moveApp(c.get('user'), appForUser(c.get('user'), c.req.param('slug') ?? ''), await body(c)),
    202,
  );
});
api.post('/services/:slug/move', adminOnly, async (c) => {
  fresh(c);
  const s = svc.getService(c.req.param('slug') ?? '');
  if (!s) throw new HttpError(404, 'SERVICE_NOT_FOUND');
  return c.json(await (await import('./move.ts')).moveService(c.get('user'), s, await body(c)), 202);
});
// What moves keep: the original on the old server (stopped) until an admin
// removes it, or the moved copy after "start the original again".
api.get('/moves/kept', adminOnly, async (c) => {
  const kind = c.req.query('kind');
  return c.json({
    kept: (await import('./move.ts')).keptCopies({
      kind: kind === 'app' || kind === 'service' || kind === 'project' ? kind : undefined,
      slug: c.req.query('slug') || undefined,
    }),
  });
});
api.delete('/moves/:id/kept', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  // role + server: the copy the admin confirmed (keptCopies' role and serverId).
  return c.json(
    await (
      await import('./move.ts')
    ).removeKept(c.get('user'), c.req.param('id') ?? '', b.confirm, { role: b.role, server: b.server }),
  );
});
api.post('/moves/:id/start-original', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  return c.json(await (await import('./move.ts')).startOriginal(c.get('user'), c.req.param('id') ?? '', b.confirm));
});

api.delete('/projects/:slug', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  await deleteProject(c.get('user'), p, (await body(c)).confirm);
  return c.json({ ok: true });
});

api.get('/projects/:slug/keys', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const k = await projectKeys(p, false);
  return c.json({ url: publicUrl(p), publishable: k.SUPABASE_PUBLISHABLE_KEY, anon: k.ANON_KEY });
});

api.post('/projects/:slug/keys/reveal', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const k = await projectKeys(p, true);
  audit(c.get('user').id, 'keys.reveal', p.slug);
  return c.json({ secret: k.SUPABASE_SECRET_KEY, serviceRole: k.SERVICE_ROLE_KEY });
});

api.get('/projects/:slug/settings', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json({ settings: await readSettings(p), callbackUrl: `${publicUrl(p)}/auth/v1/callback` });
});

api.patch('/projects/:slug/settings', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json({ settings: await writeSettings(c.get('user'), p, await body(c)) });
});

api.get('/projects/:slug/mail-templates', async (c) =>
  c.json(await readMailTemplates(projectForUser(c.get('user'), c.req.param('slug')))),
);

api.put('/projects/:slug/mail-templates', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json(await writeMailTemplates(c.get('user'), p, (await body(c)).templates));
});

api.get('/projects/:slug/logs/:service', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const r = await agent<{ text: string }>(
    'GET',
    `/projects/${p.slug}/logs/${encodeURIComponent(c.req.param('service'))}?lines=${Number(c.req.query('lines') ?? 300)}`,
  );
  return c.json(r);
});

api.post('/projects/:slug/studio', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  if (!p.domain) throw new HttpError(400, 'STUDIO_DOMAIN_REQUIRED');
  if (p.status !== 'running') throw new HttpError(409, 'PROJECT_NOT_RUNNING');
  await ensureStudio(p);
  audit(c.get('user').id, 'studio.open', p.slug);
  return c.json({ url: issueTicket(c.get('user'), p) });
});

api.patch('/projects/:slug/owner', adminOnly, async (c) => {
  fresh(c);
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  const b = await body(c);
  const target = db.prepare('SELECT id FROM users WHERE email = ?').get(String(b.email ?? '')) as
    { id: number } | undefined;
  if (!target) throw new HttpError(404, 'USER_NOT_FOUND');
  // The new owner's quota: one more project, its memory, server and domain.
  if (target.id !== p.owner_id)
    await quota.enforce(c.get('user'), target.id, {
      kind: 'project',
      slug: p.slug,
      isNew: true,
      server: p.server_id ?? null,
      memMb: p.status === 'stopped' ? 0 : await quota.projectEstimateMb(p.components),
      cpus: p.cpus ?? undefined,
      domains: [p.domain, ...extraDomains(p)],
    });
  db.prepare('UPDATE projects SET owner_id = ? WHERE id = ?').run(target.id, p.id);
  audit(c.get('user').id, 'project.owner', p.slug, String(b.email));
  return c.json({ ok: true });
});

// ---- apps ----

function appView(a: App & { owner_email?: string | null }, live?: { memBytes: number }) {
  const q = queueState();
  const site = liveSite(a);
  const local = appLocalAddresses(a);
  const move = runningMove(db, 'app', a.slug);
  return {
    server: a.server_id ?? null,
    serverName: nodes.serverName(a.server_id),
    group: groups.groupRef(a),
    slug: a.slug,
    name: a.name,
    repoUrl: a.repo_url,
    branch: a.branch,
    rootDir: a.root_dir,
    outputDir: a.output_dir,
    buildType: a.build_type,
    containerPort: a.container_port,
    memory: a.memory,
    healthPath: a.health_path,
    domain: a.domain,
    url: appUrl(a),
    // Where it listens on its server (proxy mode none: your proxy forwards here). Deploys
    // alternate between the two localAddresses; localAddress is the live one.
    localAddress: local.live,
    localAddresses: local.both,
    status: a.status,
    liveDeploymentId: a.live_deployment_id,
    supabaseProject: a.supabase_project,
    supabaseSecret: a.supabase_secret === 1,
    autoDeploy: a.auto_deploy === 1,
    githubRepo: a.github_repo,
    services: linkedServices(a),
    framework: liveFramework(a),
    ownerEmail: a.owner_email ?? null,
    createdAt: a.created_at,
    // A static site served by the proxy: nothing runs, no memory.
    memBytes: site.static ? 0 : (live?.memBytes ?? null),
    building: q.current?.appId === a.id,
    static: site.static,
    site: site.site,
    cleanUrls: a.clean_urls === 1,
    spa: a.spa,
    redirectDomains: redirectDomains(a),
    watchPaths: watchPathsOf(a),
    effectiveWatchPaths: effectiveWatchPaths(a),
    proxyTimeout: a.proxy_timeout_s ?? null,
    deployStrategy: a.deploy_strategy,
    releaseCommand: a.release_command,
    folders: appFolders.foldersOf(a),
    // A move to another server under way (`stopped`: down meanwhile, for its persistent folders).
    moving: move ? { to: move.toName, stopped: move.sourceStopped } : null,
    deployAfterChecks: a.deploy_after_checks === 1,
    requiredChecks: requiredChecksOf(a),
    secretFilesPending: secretFiles.secretFilesPending(a),
    catchAll: a.catch_all === 1,
    cpus: a.cpus ?? null,
  };
}

api.get('/apps', async (c) => {
  const live = await liveStatus();
  return c.json({ apps: listApps(c.get('user')).map((a) => appView(a, live[`app:${a.slug}`])) });
});

api.post('/apps', async (c) => {
  const a = await createApp(c.get('user'), await body(c));
  return c.json({ app: appView(a) }, 201);
});

api.get('/apps/:slug', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const [live, proxy] = await Promise.all([
    liveStatus(),
    proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>),
  ]);
  const redirectStatus = Object.fromEntries(redirectDomains(a).map((d) => [d, proxy[d] ?? null]));
  // A push waiting for (or skipped by) its GitHub checks carries their state.
  const list = deployments(a).map((d) => ({ ...d, checks: checksOf(d) }));
  // The catch-all as the proxy applied it (e.g. refused: the host nginx has its own default_server).
  const catchAllStatus = a.catch_all === 1 ? (proxy[`@catch-all:${a.slug}`] ?? null) : null;
  return c.json({
    app: appView(a, live[`app:${a.slug}`]),
    deployments: list,
    domainStatus: a.domain ? (proxy[a.domain] ?? null) : null,
    redirectStatus,
    catchAllStatus,
    queue: queueState(),
  });
});

api.patch('/apps/:slug', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  return c.json({ app: appView(await updateApp(c.get('user'), a, await body(c))) });
});

api.delete('/apps/:slug', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const b = await body(c);
  await deleteApp(c.get('user'), a, b.confirm, { skipBackup: b.skipBackup === true });
  return c.json({ ok: true });
});

api.post('/apps/:slug/deploy', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  return c.json({ deployment: enqueueDeploy(a, 'manual', c.get('user').id) }, 202);
});

api.post('/apps/:slug/rollback/:id', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const id = Number(c.req.param('id'));
  const d = deployments(a, 200).find((x) => x.id === id);
  if (!d?.image || !['live', 'superseded'].includes(d.status)) throw new HttpError(400, 'DEPLOYMENT_NOT_ROLLBACKABLE');
  return c.json({ deployment: enqueueDeploy(a, 'rollback', c.get('user').id, id) }, 202);
});

api.get('/apps/:slug/deployments/:id/log', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const id = Number(c.req.param('id'));
  if (!deployments(a, 500).some((d) => d.id === id)) throw new HttpError(404, 'DEPLOYMENT_NOT_FOUND');
  return c.json(await agent('GET', `/apps/${a.slug}/builds/${id}/log?offset=${Number(c.req.query('offset') ?? 0)}`));
});

api.get('/apps/:slug/logs', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const container = await liveContainer(a);
  if (!container) return c.json({ text: '' });
  return c.json(
    await agent('GET', `/apps/${a.slug}/containers/${container}/logs?lines=${Number(c.req.query('lines') ?? 300)}`),
  );
});

api.get('/apps/:slug/env', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  // Names only (never values) of what the links add, per link.
  const p = a.supabase_project ? getProject(a.supabase_project) : undefined;
  const sources = [
    ...(a.supabase_project
      ? [
          {
            kind: 'supabase' as const,
            slug: a.supabase_project,
            name: p?.name ?? a.supabase_project,
            names: supabaseEnvNames(a.supabase_secret === 1),
          },
        ]
      : []),
    ...(await svc.serviceEnvSources(linkedServices(a))).map((x) => ({ kind: 'service' as const, ...x })),
  ];
  return c.json({ values: await readEnv(a), generated: [...new Set(sources.flatMap((x) => x.names))], sources });
});

api.put('/apps/:slug/env', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const b = await body(c);
  await writeEnv(c.get('user'), a, b.values);
  if (b.redeploy === true) enqueueDeploy(a, 'env', c.get('user').id);
  return c.json({ ok: true });
});

// ---- persistent folders: their data and its backups ----
api.get('/apps/:slug/folders', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const [folders, status] = await Promise.all([appFolders.listFolders(a), backupStatus()]);
  return c.json({
    folders,
    configured: status.configured,
    history: appFolders.folderBackupHistory(a),
    restore: appFolders.lastRestore(a.slug),
  });
});
api.delete('/apps/:slug/folders', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const b = await body(c);
  await appFolders.deleteFolder(c.get('user'), a, b.path, b.confirm);
  return c.json({ ok: true });
});
api.post('/apps/:slug/folders/backups', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  if (!(await appFolders.foldersWithData(a)).some((f) => f.used)) throw new HttpError(409, 'APP_FOLDERS_NONE');
  const done = await appFolders.soon(appFolders.backupFolders(a, 'manual', c.get('user').id));
  // Still running: its row says so.
  return c.json({ backup: done ?? appFolders.folderBackupHistory(a, 1)[0] ?? null }, done ? 200 : 202);
});
api.post('/apps/:slug/folders/restore', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const done = await appFolders.soon(appFolders.restoreFolders(c.get('user'), a, await body(c)));
  return c.json(done ?? { running: true }, done ? 200 : 202);
});

// ---- secret files (write-only: never the content) ----
api.get('/apps/:slug/files', (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  return c.json({
    files: secretFiles.listSecretFiles(a),
    pending: secretFiles.secretFilesPending(a),
    max: secretFiles.MAX_SECRET_FILES,
    maxBytes: secretFiles.MAX_SECRET_FILE_BYTES,
  });
});
api.put('/apps/:slug/files', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const b = await body(c);
  return c.json(
    secretFiles.setSecretFile(c.get('user'), a, { path: b.path, content: b.content, encoding: b.encoding }),
  );
});
api.delete('/apps/:slug/files', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  return c.json(secretFiles.deleteSecretFile(c.get('user'), a, c.req.query('path') ?? (await body(c)).path));
});

// ---- path routes: this app serves prefixes of other apps' domains ----
api.get('/apps/:slug/routes', (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  return c.json({ routes: appRoutes.routesView(a), incoming: appRoutes.incomingRoutes(a), max: appRoutes.MAX_ROUTES });
});
api.put('/apps/:slug/routes', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const routes = await appRoutes.setRoutes(c.get('user'), a, (await body(c)).routes);
  return c.json({ routes, incoming: appRoutes.incomingRoutes(appForUser(c.get('user'), a.slug)) });
});

api.post('/apps/:slug/actions/:act', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const act = c.req.param('act');
  if (act !== 'stop' && act !== 'start' && act !== 'restart') throw new HttpError(400, 'UNKNOWN_ACTION');
  await appAction(c.get('user'), a, act);
  return c.json({ ok: true });
});

// ---- groups (several resources that make up one product) ----

api.get('/groups', async (c) => {
  const user = c.get('user');
  return c.json({
    groups: await Promise.all(
      groups.listGroups(user).map(async (g) => ({ ...g, members: await withKinds(g.members) })),
    ),
    suggestions: await Promise.all(
      groups.suggestions(user).map(async (s) => ({ ...s, members: await withKinds(s.members) })),
    ),
  });
});
api.post('/groups', async (c) => c.json({ group: groups.createGroup(c.get('user'), await body(c)) }, 201));
api.post('/groups/suggestions/dismiss', async (c) => {
  groups.dismissSuggestion(c.get('user'), (await body(c)).key);
  return c.json({ ok: true });
});
// One group with its members' live containers (the Overview's side panel).
api.get('/groups/:slug', async (c) => {
  const g = groups.getGroupView(c.get('user'), c.req.param('slug'));
  const live = await liveStatus().catch(() => ({}) as Awaited<ReturnType<typeof liveStatus>>);
  const key = (m: groups.Member) =>
    m.type === 'project' ? m.slug : m.type === 'app' ? `app:${m.slug}` : `svc:${m.slug}`;
  return c.json({
    group: g,
    members: (await withKinds(g.members)).map((m) => {
      const l = live[key(m)];
      return {
        ...m,
        serverName: nodes.serverName(m.server),
        memBytes: l?.memBytes ?? null,
        cpu: l?.cpu ?? null,
        containers: Object.entries(l?.services ?? {})
          .map(([name, x]) => ({ name, memBytes: x.memBytes ?? null, cpu: (x as { cpu?: number }).cpu ?? null }))
          .sort((a, b) => (b.memBytes ?? 0) - (a.memBytes ?? 0)),
      };
    }),
  });
});
// The group as a canvas: nodes (members, their workers and cron jobs), edges
// (links, Supabase project, path routes, jobs) and the saved card positions.
api.get('/groups/:slug/graph', async (c) => c.json(await groupGraph(c.get('user'), c.req.param('slug'))));
// {positions: {"app:web": [x, y]}} merges; {positions: null} resets.
api.put('/groups/:slug/layout', async (c) =>
  c.json({ layout: await saveLayout(c.get('user'), c.req.param('slug'), await body(c)) }),
);
api.post('/groups/:slug/members', async (c) =>
  c.json({ group: groups.addMembers(c.get('user'), c.req.param('slug'), await body(c)) }),
);
api.patch('/groups/:slug', async (c) =>
  c.json({ group: groups.renameGroup(c.get('user'), c.req.param('slug'), await body(c)) }),
);
api.delete('/groups/:slug', (c) => {
  groups.deleteGroup(c.get('user'), c.req.param('slug'));
  return c.json({ ok: true });
});
// A resource's group: {group: slug | null} or {newGroup: name}.
for (const [path, type] of [
  ['apps', 'app'],
  ['services', 'service'],
  ['projects', 'project'],
] as const)
  api.put(`/${path}/:slug/group`, async (c) =>
    c.json(groups.setResourceGroup(c.get('user'), type, c.req.param('slug'), await body(c))),
  );

// ---- one-click services ----

async function serviceView(s: svc.Service & { owner_email?: string | null }, live?: { memBytes: number }) {
  const t = (await svc.templates()).find((x) => x.id === s.template);
  return {
    server: s.server_id ?? null,
    serverName: nodes.serverName(s.server_id),
    group: groups.groupRef(s),
    slug: s.slug,
    name: s.name,
    template: s.template,
    templateName: t?.name ?? s.template,
    category: t?.category ?? 'app',
    domain: s.domain,
    url: svc.serviceUrl(s, t),
    port: s.port,
    public: s.public === 1,
    status: s.status,
    statusMessage: s.status_message,
    statusTone: statusTone(s.status_message),
    busy: svc.serviceBusy(s.slug),
    ownerEmail: s.owner_email ?? null,
    createdAt: s.created_at,
    memBytes: live?.memBytes ?? null,
    env: t?.connection?.env ?? [],
    firstRun: t?.firstRun ?? null,
    cpus: s.cpus ?? null,
  };
}

// Template and category of every service. Category "app" is a ready-made web
// app (Umami, Plausible, Uptime Kuma…: the panel lists it with the apps); any
// other category (database, queue, cache, storage…) is infrastructure the
// apps use, listed under Servisler.
async function serviceKinds() {
  const tpls = await svc.templates().catch(() => [] as svc.Template[]);
  const rows = db.prepare('SELECT slug, template FROM services').all() as { slug: string; template: string }[];
  return new Map(
    rows.map((r) => [
      r.slug,
      { template: r.template, category: tpls.find((t) => t.id === r.template)?.category ?? 'app' },
    ]),
  );
}
// Group members that are services, with their template and category.
async function withKinds<T extends { type: string; slug: string }>(
  members: T[],
): Promise<(T & { template?: string; category?: string })[]> {
  if (!members.some((m) => m.type === 'service')) return members;
  const kinds = await serviceKinds();
  return members.map((m) => (m.type === 'service' && kinds.has(m.slug) ? { ...m, ...kinds.get(m.slug)! } : m));
}

api.get('/service-templates', async (c) => c.json({ templates: await svc.templates() }));

api.get('/services', async (c) => {
  const live = await liveStatus();
  const last = lastBackups();
  const list = svc.listServices(c.get('user'));
  return c.json({
    services: await Promise.all(
      list.map(async (s) => ({
        ...(await serviceView(s, live[`svc:${s.slug}`])),
        lastBackupAt: last[`svc:${s.slug}`]?.finished_at ?? null,
      })),
    ),
  });
});

api.post('/services', async (c) => {
  const s = await svc.createService(c.get('user'), await body(c));
  return c.json({ service: await serviceView(s) }, 201);
});

// A joined server is reached on its own address (the panel's name points at the main one).
const publicIpOf = (id: number) => {
  const ip = nodes.serverIps(id);
  return ip.v4 ?? (ip.v6 ? `[${ip.v6}]` : 'SUNUCU-IP');
};

api.get('/services/:slug', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  const [live, st, proxy] = await Promise.all([
    liveStatus(),
    agent<{
      containers: { service: string; state: string; health: string; status: string }[];
      size?: string | null;
      mode?: string | null;
      memory?: string | null;
    }>('GET', `/services/${s.slug}`).catch(
      () => ({ containers: [] }) as { containers: []; size?: null; mode?: null; memory?: null },
    ),
    proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>),
  ]);
  const services = (live[`svc:${s.slug}`]?.services ?? {}) as Record<string, { memBytes: number }>;
  return c.json({
    service: await serviceView(s, live[`svc:${s.slug}`]),
    containers: st.containers.map((x) => ({ ...x, memBytes: services[x.service]?.memBytes ?? null })),
    // Size preset (null: made before sizes, its own settings) and the main container's limit.
    size: { size: st.size ?? null, mode: st.mode ?? null, memory: st.memory ?? null },
    domainStatus: s.domain ? (proxy[s.domain] ?? null) : null,
    linkedApps: svc.linkedApps(s.slug),
    publicHost: s.server_id ? publicIpOf(s.server_id) : config.panelHost,
    // The server's name for the texts; null = there is only the main one.
    serverLabel: s.server_id ? nodes.serverName(s.server_id) : nodes.listServers().length ? nodes.mainLabel() : null,
  });
});

api.patch('/services/:slug', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  return c.json({ service: await serviceView(await svc.updateService(c.get('user'), s, await body(c))) });
});

api.post('/services/:slug/actions/:act', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  await svc.serviceAction(c.get('user'), s, c.req.param('act'));
  return c.json({ ok: true });
});

api.delete('/services/:slug', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const b = await body(c);
  // skipBackup: delete without a last backup (the panel offers it after a delete stopped on a failed backup).
  await svc.deleteService(c.get('user'), s, b.confirm, { skipBackup: b.skipBackup === true });
  return c.json({ ok: true });
});

// Passwords and connection strings.
api.get('/services/:slug/connection', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  audit(c.get('user').id, 'service.reveal', s.slug);
  return c.json(await svc.connection(s));
});

api.put('/services/:slug/size', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  return c.json({ service: await serviceView(await svc.setSize(c.get('user'), s, await body(c))) }, 202);
});

api.put('/services/:slug/public', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  return c.json({ service: await serviceView(await svc.setPublic(c.get('user'), s, (await body(c)).public === true)) });
});

api.get('/services/:slug/logs/:container', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  return c.json(
    await agent(
      'GET',
      `/services/${s.slug}/logs/${encodeURIComponent(c.req.param('container'))}?lines=${Number(c.req.query('lines') ?? 300)}`,
    ),
  );
});

api.get('/services/:slug/backups', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  const status = await backupStatus();
  return c.json({ configured: status.configured, history: svc.serviceBackupHistory(s.slug) });
});

api.post('/services/:slug/backups', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  if (s.status !== 'running') throw new HttpError(409, 'SERVICE_BACKUP_NOT_RUNNING');
  return c.json({ backup: await svc.backupService(s.slug, 'manual', c.get('user').id) });
});

api.post('/services/:slug/restore', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  await svc.restoreService(c.get('user'), s, await body(c));
  return c.json({ ok: true }, 202);
});

// ---- Hangar itself: version, updates, disk clean-up (admin) ----

// ---- servers (optional: more servers joined to this panel) ----
// Where a new app or service can go (any signed-in user): names only.
// A member with a quota sees only the servers it allows.
api.get('/servers/choices', (c) => {
  const allowed = quota.allowedServers(c.get('user').id);
  return c.json({
    main: nodes.mainLabel(),
    mainNamed: !!nodes.mainName(),
    mainAllowed: !allowed || allowed.includes(0),
    servers: nodes
      .listServers()
      .filter((s) => !allowed || allowed.includes(s.id))
      .map((s) => ({ name: s.name, online: s.online, arch: s.info.arch ?? null })),
  });
});
api.patch('/servers/:id', adminOnly, async (c) => {
  const r = nodes.renameServer(c.get('user'), Number(c.req.param('id')), await body(c));
  // Joined servers sign their alerts with their name and name the main one.
  (await import('./watch.ts')).pushAlertSettings().catch(() => {});
  return c.json(r);
});
/** Like the main server; while that is lost and cannot be asked, like this core. */
const sameCommit = (commit: string | null | undefined, main: { commit?: string | null } | null) =>
  !!commit && commit === (main ? main.commit : runningCommit());
api.get('/servers', adminOnly, async (c) => {
  const host = (id: number | null) => nodes.agentOn(id, 'GET', '/system/host', undefined, 8_000).catch(() => null);
  const [mainHost, mainVersion] = await Promise.all([host(null), maint.version().catch(() => null)]);
  const list = nodes.listServers();
  const hosts = await Promise.all(list.map((s) => (s.online ? host(s.id) : Promise.resolve(null))));
  return c.json({
    main: {
      name: nodes.mainLabel(),
      named: !!nodes.mainName(),
      host: mainHost,
      commit: mainVersion?.commit ?? null,
      version: runningVersion(),
      proxyMode: config.proxyMode,
    },
    servers: list.map((s, i) => ({
      ...s,
      host: hosts[i],
      upToDate: sameCommit(s.info.commit, mainVersion),
    })),
  });
});
api.post('/servers', adminOnly, async (c) => {
  nodes.notAway(); // it gets its code from the main server
  fresh(c);
  return c.json(nodes.addServer(c.get('user'), await body(c)));
});
api.delete('/servers/:id', adminOnly, async (c) => {
  fresh(c);
  nodes.removeServer(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});
// A lost joined server: a new join command for the same server, then
// everything that lived there back from the backups (key pasted, not kept).
api.post('/servers/:id/rejoin', adminOnly, async (c) => {
  fresh(c);
  return c.json(nodes.rejoinServer(c.get('user'), Number(c.req.param('id'))));
});
api.post('/servers/:id/rebuild', adminOnly, async (c) => {
  fresh(c);
  const { startRebuild } = await import('./dr.ts');
  return c.json(await startRebuild(c.get('user'), Number(c.req.param('id')), (await body(c)).identity), 202);
});
api.get('/servers/:id/rebuild', adminOnly, async (c) => {
  const { rebuildView } = await import('./dr.ts');
  return c.json({ rebuild: rebuildView(Number(c.req.param('id'))) });
});
// ---- failover (optional): two servers that stand in for each other (failover.ts) ----
api.get('/failover', adminOnly, (c) => c.json(failover.overview()));
api.post('/failover/pairs', adminOnly, async (c) => {
  fresh(c);
  return c.json(await failover.pair(c.get('user'), await body(c)));
});
api.delete('/failover/pairs/:id', adminOnly, async (c) => {
  fresh(c);
  await failover.unpair(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});
api.get('/failover/panel', adminOnly, async (c) => c.json(await failover.failoverCard(failover.panel())));
api.put('/failover/panel', adminOnly, async (c) =>
  c.json(await failover.protect(c.get('user'), failover.panel(), await body(c))),
);
api.delete('/failover/panel', adminOnly, async (c) => {
  await failover.unprotect(c.get('user'), failover.panel());
  return c.json({ ok: true });
});
api.post('/failover/panel/switch', adminOnly, async (c) =>
  c.json(await failover.switchOver(c.get('user'), failover.panel())),
);
const protectedApp = (c: Context<Env>): failover.Protectable => ({ kind: 'app', x: appOf(c) });
const protectedService = (c: Context<Env>): failover.Protectable => ({
  kind: 'service',
  x: svc.serviceForUser(c.get('user'), c.req.param('slug') ?? ''),
});
const protectedProject = (c: Context<Env>): failover.Protectable => ({
  kind: 'project',
  x: projectForUser(c.get('user'), c.req.param('slug') ?? ''),
});
api.get('/apps/:slug/failover', async (c) => c.json(await failover.failoverCard(protectedApp(c))));
api.put('/apps/:slug/failover', adminOnly, async (c) =>
  c.json(await failover.protect(c.get('user'), protectedApp(c), await body(c))),
);
api.delete('/apps/:slug/failover', adminOnly, async (c) => {
  await failover.unprotect(c.get('user'), protectedApp(c));
  return c.json({ ok: true });
});
api.post('/apps/:slug/failover/switch', adminOnly, async (c) =>
  c.json(await failover.switchOver(c.get('user'), protectedApp(c))),
);
api.get('/services/:slug/failover', async (c) => c.json(await failover.failoverCard(protectedService(c))));
api.put('/services/:slug/failover', adminOnly, async (c) =>
  c.json(await failover.protect(c.get('user'), protectedService(c), await body(c))),
);
api.delete('/services/:slug/failover', adminOnly, async (c) => {
  await failover.unprotect(c.get('user'), protectedService(c));
  return c.json({ ok: true });
});
api.post('/services/:slug/failover/switch', adminOnly, async (c) =>
  c.json(await failover.switchOver(c.get('user'), protectedService(c))),
);
api.get('/projects/:slug/failover', async (c) => c.json(await failover.failoverCard(protectedProject(c))));
api.put('/projects/:slug/failover', adminOnly, async (c) =>
  c.json(await failover.protect(c.get('user'), protectedProject(c), await body(c))),
);
api.delete('/projects/:slug/failover', adminOnly, async (c) => {
  await failover.unprotect(c.get('user'), protectedProject(c));
  return c.json({ ok: true });
});
api.post('/projects/:slug/failover/switch', adminOnly, async (c) =>
  c.json(await failover.switchOver(c.get('user'), protectedProject(c))),
);
api.post('/servers/:id/update', adminOnly, async (c) => {
  const id = Number(c.req.param('id'));
  if (!nodes.serverExists(id)) throw new HttpError(404, 'SERVER_NOT_FOUND');
  const r = await nodes.agentOn(id, 'POST', '/hangar/node-update', {}, 120_000);
  audit(c.get('user').id, 'server.update', String(id));
  return c.json(r);
});

api.get('/system', adminOnly, async (c) => {
  const [version, disk] = await Promise.all([maint.version().catch(() => null), maint.diskUsage().catch(() => null)]);
  // Every joined server: its version (it follows the main one), disk and last clean-up.
  const servers = await Promise.all(
    nodes.listServers().map(async (s) => ({
      id: s.id,
      name: s.name,
      online: s.online,
      commit: s.info.commit ?? null,
      version: s.info.version ?? null,
      upToDate: sameCommit(s.info.commit, version),
      disk: s.online ? await maint.diskUsage(s.id).catch(() => null) : null,
      cleanup: maint.lastCleanup(s.id),
      logs: maint.lastLogCleanup(s.id),
    })),
  );
  return c.json({
    version,
    hangar: maint.hangarInfo(),
    update: maint.lastCheck(),
    disk,
    cleanup: maint.lastCleanup(),
    logDays: maint.logDays(),
    logs: maint.lastLogCleanup(),
    mainName: nodes.mainName() || null, // null: not named (the panel says "Main server")
    servers,
  });
});
api.post('/system/update-check', adminOnly, async (c) => c.json(await maint.checkForUpdates()));
api.put('/system/update-channel', adminOnly, async (c) =>
  c.json(maint.setUpdateChannel(c.get('user'), (await body(c)).channel)),
);
api.put('/system/log-retention', adminOnly, async (c) =>
  c.json(await maint.setLogDays(c.get('user'), (await body(c)).days)),
);
// CHANGELOG.md of the running version (the panel renders it).
api.get('/system/changelog', adminOnly, (c) => c.json({ version: runningVersion(), text: runningChangelog() }));
api.post('/system/update', adminOnly, async (c) => {
  fresh(c);
  return c.json(await maint.startUpdate(c.get('user')), 202);
});
api.get('/system/update-log', adminOnly, async (c) =>
  c.json(await maint.updateLog(Number(c.req.query('server') ?? 0) || null)),
);
// One server (?server=<id>, 0 = main) or all of them.
api.post('/system/cleanup', adminOnly, async (c) => {
  const q = c.req.query('server');
  return c.json(await maint.runCleanup(c.get('user').id, q === undefined ? undefined : Number(q) || null));
});

// ---- overview + notifications (admin) ----

api.get('/overview', adminOnly, async (c) => {
  const hours = Math.min(Math.max(Number(c.req.query('hours') ?? 24), 1), 168);
  const sys = await agent<{
    host: Host;
    groups: { type: string; name: string; memBytes: number; cpu: number; containers: number }[];
  }>('GET', '/system', undefined, 60_000);
  const projectNames = Object.fromEntries(
    (db.prepare('SELECT slug, name FROM projects').all() as { slug: string; name: string }[]).map((p) => [
      p.slug,
      p.name,
    ]),
  );
  const appNames = Object.fromEntries(
    (db.prepare('SELECT slug, name FROM apps').all() as { slug: string; name: string }[]).map((a) => [a.slug, a.name]),
  );
  const serviceNames = Object.fromEntries(
    (db.prepare('SELECT slug, name FROM services').all() as { slug: string; name: string }[]).map((a) => [
      a.slug,
      a.name,
    ]),
  );
  const kinds = await serviceKinds();
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const lastNightly = db
    .prepare(`SELECT status, finished_at, message FROM backups WHERE trigger = 'nightly' ORDER BY id DESC LIMIT 1`)
    .get() as { status: string; finished_at: string; message: string } | undefined;
  // Joined servers (optional): the same picture per server.
  const label = (g: { type: string; name: string }) =>
    g.type === 'supabase'
      ? (projectNames[g.name] ?? g.name)
      : g.type === 'app'
        ? (appNames[g.name] ?? g.name)
        : g.type === 'service'
          ? (serviceNames[g.name] ?? g.name)
          : g.name;
  // A service's group also carries its template category ("app": a ready-made web app).
  const extra = (g: { type: string; name: string }) =>
    g.type === 'service' && kinds.has(g.name) ? { category: kinds.get(g.name)!.category } : {};
  const servers = await Promise.all(
    nodes.listServers().map(async (s) => {
      const r = s.online
        ? await nodes.agentOn<typeof sys>(s.id, 'GET', '/system', undefined, 30_000).catch(() => null)
        : null;
      return {
        id: s.id,
        name: s.name,
        online: s.online,
        arch: s.info.arch ?? null,
        lastSeen: s.lastSeen,
        host: r?.host ?? null,
        groups: (r?.groups ?? []).map((g) => ({ ...g, label: label(g), ...extra(g) })),
        history: history(hours, 144, s.id),
      };
    }),
  );
  return c.json({
    mainName: nodes.mainName() || null, // null: not named (the panel says "Main server")
    servers,
    host: sys.host,
    groups: sys.groups.map((g) => ({ ...g, label: label(g), ...extra(g) })),
    history: history(hours, 144),
    counts: {
      projects: count('SELECT count(*) AS n FROM projects'),
      projectsRunning: count(`SELECT count(*) AS n FROM projects WHERE status = 'running'`),
      apps: count('SELECT count(*) AS n FROM apps'),
      appsLive: count(`SELECT count(*) AS n FROM apps WHERE status = 'live'`),
      services: count('SELECT count(*) AS n FROM services'),
      servicesRunning: count(`SELECT count(*) AS n FROM services WHERE status = 'running'`),
      users: count('SELECT count(*) AS n FROM users'),
    },
    lastNightlyBackup: lastNightly ?? null,
    deploys: queueState(),
    problems: currentProblems(),
  });
});

api.get('/notifications', adminOnly, (c) =>
  c.json({
    ...notifier.publicSettings(),
    weeklyReport: report.reportSchedule(),
    locale: notifyLocale(),
    locales: SUPPORTED_LOCALES,
  }),
);
// The language of channel notifications and instance-wide mail.
api.put('/notifications/locale', adminOnly, async (c) => {
  const b = await body(c);
  const locale = normalizeLocale(b.locale);
  if (!locale)
    throw new HttpError(400, 'LOCALE_UNSUPPORTED', {
      locale: String(b.locale ?? '').slice(0, 20),
      supported: SUPPORTED_LOCALES.join(', '),
    });
  setNotifyLocale(locale);
  audit(c.get('user').id, 'notify.locale', locale);
  return c.json({ ok: true, locale });
});
// Channels: changing where alerts go (or their secrets) needs a fresh
// login; the on/off switch and the events do not.
api.post('/notifications/channels', adminOnly, async (c) => {
  fresh(c);
  return c.json({ channel: await notifier.createChannel(c.get('user'), await body(c)) });
});
api.put('/notifications/channels/:id', adminOnly, async (c) => {
  const b = await body(c);
  if (Object.keys(b).some((k) => k !== 'enabled' && k !== 'events')) fresh(c);
  return c.json({ channel: await notifier.updateChannel(c.get('user'), Number(c.req.param('id')), b) });
});
api.delete('/notifications/channels/:id', adminOnly, (c) => {
  fresh(c);
  notifier.deleteChannel(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});
api.post('/notifications/channels/:id/test', adminOnly, async (c) =>
  c.json({ channel: await notifier.testChannel(c.get('user'), Number(c.req.param('id'))) }),
);
// "Send test" in the form, before saving.
api.post('/notifications/test', adminOnly, async (c) => c.json(await notifier.testDraft(c.get('user'), await body(c))));
api.post('/notifications/telegram/bot', adminOnly, async (c) =>
  c.json(await notifier.telegramBot((await body(c)).token)),
);
api.post('/notifications/telegram/link', adminOnly, async (c) =>
  c.json(await notifier.telegramLink(c.get('user'), await body(c))),
);
api.post('/notifications/weekly-report', adminOnly, async (c) => c.json(await report.sendWeeklyReport()));

// ---- GitHub ----

api.get('/github/status', async (c) => c.json(await github.status()));

api.post('/github/manifest', adminOnly, async (c) => {
  fresh(c);
  return c.json(github.manifestFor(c.get('user'), String((await body(c)).org ?? '').trim()));
});

api.get('/github/manifest/callback', adminOnly, async (c) => {
  try {
    const app = await github.manifestCallback(c.get('user'), c.req.query('code'), c.req.query('state'));
    return c.redirect(`${app.html_url}/installations/new`, 302);
  } catch (e) {
    return c.redirect(`/apps?github_error=${encodeURIComponent((e as Error).message)}`, 302);
  }
});

// Members see (and list branches of) only the repos their own apps already use (apps.ts memberRepos).
api.get('/github/repos', async (c) => {
  const u = c.get('user');
  const all = await github.repos();
  if (u.role === 'admin') return c.json({ repos: all });
  const mine = memberRepos(u);
  return c.json({ repos: all.filter((r) => mine.has(r.fullName.toLowerCase())) });
});

api.get('/github/branches', async (c) => {
  const u = c.get('user');
  const repo = String(c.req.query('repo') ?? '');
  if (u.role !== 'admin' && !memberRepos(u).has(repo.toLowerCase())) return fail(c, 403, 'GITHUB_REPO_ADMIN_REQUIRED');
  return c.json({ branches: await github.branches(Number(c.req.query('installation')), repo) });
});

api.delete('/github', adminOnly, (c) => {
  fresh(c);
  github.disconnect(c.get('user'));
  return c.json({ ok: true });
});

// ---- domains ----

api.get('/projects/:slug/domains', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const st = await proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>);
  const all = [p.domain, ...extraDomains(p)].filter((d): d is string => !!d);
  return c.json({
    primary: p.domain,
    domains: all.map((d) => ({ domain: d, primary: d === p.domain, status: st[d] ?? null, dns: dns.dnsStatus(d) })),
  });
});

api.post('/projects/:slug/domains', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  await addDomain(c.get('user'), p, (await body(c)).domain);
  return c.json({ ok: true }, 201);
});

api.delete('/projects/:slug/domains/:domain', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  await removeDomain(c.get('user'), p, c.req.param('domain') ?? '');
  return c.json({ ok: true });
});

api.put('/projects/:slug/domains/primary', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const b = await body(c);
  await setPrimaryDomain(c.get('user'), p, b.domain, b.keepOld !== false);
  return c.json({ ok: true });
});

// ---- addresses: every domain and path in one list (domains.ts) ----

api.get('/domains', async (c) => {
  const user = c.get('user');
  const proxy = await proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>);
  const resource = c.req.query('resource') || undefined;
  const hosts = await addresses.listAddresses(user, { resource, proxy, dnsCheck: !resource });
  if (resource) return c.json({ hosts });
  const servers = [
    { id: 0, name: nodes.mainLabel(), dns: '' },
    ...nodes.listServers().map((s) => ({ id: s.id, name: s.name, dns: s.name })),
  ];
  return c.json({
    hosts,
    catchAll: await addresses.catchAllList(user),
    targets: await addresses.targets(user),
    servers,
    proxyMode: config.proxyMode,
    cloudflare: dns.cloudflareView().configured,
  });
});
api.post('/domains', async (c) => c.json(await addresses.addAddress(c.get('user'), await body(c)), 201));
api.patch('/domains', async (c) => c.json(await addresses.updateAddress(c.get('user'), await body(c))));
api.delete('/domains', async (c) =>
  c.json(await addresses.removeAddress(c.get('user'), c.req.query('address') ?? (await body(c)).address)),
);

// ---- backups ----

api.get('/backups/status', async (c) => c.json(await backupStatus()));

api.get('/backups/sources', async (c) => c.json({ sources: await backupSources(c.get('user')) }));

api.get('/backups/source/:slug', async (c) => {
  const slug = c.req.param('slug') ?? '';
  const src = (await backupSources(c.get('user'))).find((s) => s.slug === slug);
  if (!src) throw new HttpError(404, 'BACKUP_NOT_FOUND');
  // Only in the bucket (admins): its backups as the bucket lists them.
  if (src.bucket) return c.json({ backups: await bucketBackups(slug) });
  return c.json({ backups: backupHistory(slug).filter((b) => b.status === 'ok') });
});

api.get('/projects/:slug/backups', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json({ status: await backupStatus(), backups: backupHistory(p.slug) });
});

api.post('/projects/:slug/backups', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  // Refused here, not only in the background: a move runs on it.
  refuseDuringMove(p.slug);
  if (!(await backupStatus()).configured) throw new HttpError(400, 'BACKUPS_NOT_CONFIGURED');
  backupProject(p.slug, 'manual', c.get('user').id).catch((e) => log.error('core', `backup ${p.slug}: ${e.message}`));
  return c.json({ ok: true }, 202);
});

api.post('/restore', async (c) => {
  fresh(c);
  const p = await restoreFromBackup(c.get('user'), await body(c));
  return c.json({ project: projectView(p) }, 202);
});

// ---- uptime monitors (admin) ----
api.get('/uptime', adminOnly, (c) =>
  c.json({ monitors: uptime.monitorsView(), suggestions: uptime.suggestions(), auto: uptime.autoWatchOn() }),
);
api.put('/uptime/auto', adminOnly, async (c) => {
  uptime.setAutoWatch(c.get('user'), (await body(c)).enabled === true);
  return c.json({ auto: uptime.autoWatchOn() });
});
api.post('/uptime', adminOnly, async (c) =>
  c.json({ monitor: uptime.createMonitor(c.get('user'), await body(c)) }, 201),
);
api.patch('/uptime/:id', adminOnly, async (c) =>
  c.json({ monitor: uptime.updateMonitor(c.get('user'), Number(c.req.param('id')), await body(c)) }),
);
api.delete('/uptime/:id', adminOnly, (c) => {
  uptime.deleteMonitor(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});

// ---- backup verification (admin) ----
api.get('/backup-verify', adminOnly, (c) => c.json(verify.verifyView()));
api.post('/backup-verify/run', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  return c.json(
    await verify.startVerification(c.get('user'), b.identity, typeof b.only === 'string' ? b.only : undefined),
    202,
  );
});
api.put('/backup-verify/settings', adminOnly, async (c) => {
  fresh(c);
  return c.json(verify.setVerifySettings(c.get('user'), await body(c)));
});

// ---- restore drill (admin): throwaway restores of every newest backup ----
api.get('/restore-drill', adminOnly, (c) => c.json(drill.drillView()));
api.get('/restore-drill/reports/:id', adminOnly, (c) => {
  const r = drill.drillReport(c.req.param('id') ?? '');
  if (!r) throw new HttpError(404, 'REPORT_NOT_FOUND');
  return c.json({ report: r });
});
api.post('/restore-drill/run', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  return c.json(await drill.startDrill(c.get('user'), { identity: b.identity }), 202);
});
api.post('/restore-drill/cancel', adminOnly, async (c) => c.json(await drill.cancelDrill(c.get('user'))));
api.put('/restore-drill/settings', adminOnly, async (c) => {
  fresh(c);
  return c.json(drill.setDrillSettings(c.get('user'), await body(c)));
});

// ---- DNS: checks for everyone, Cloudflare settings for admins ----
api.get('/dns/check', async (c) =>
  c.json(await dns.checkDns(c.req.query('domain'), c.req.query('server') || undefined)),
);
api.get('/dns', adminOnly, async (c) => c.json(await dns.dnsOverview()));
api.put('/dns/cloudflare', adminOnly, async (c) => {
  fresh(c);
  const r = await dns.saveCloudflare(c.get('user'), await body(c));
  syncProxy().catch((e) => log.error('core', `proxy sync failed: ${e.message}`));
  return c.json(r);
});
api.delete('/dns/cloudflare', adminOnly, (c) => {
  fresh(c);
  dns.removeCloudflare(c.get('user'));
  return c.json({ ok: true });
});

// ---- moving projects between supabase.com and Hangar (admin) ----
api.get('/migrate', adminOnly, async (c) => {
  let projects: mig.CloudProject[] = [];
  let error: string | null = null;
  if (mig.hasToken()) projects = await mig.cloudProjects().catch((e) => ((error = (e as Error).message), []));
  return c.json({ hasToken: mig.hasToken(), projects, error, jobs: mig.listJobs() });
});
api.put('/migrate/token', adminOnly, async (c) => {
  fresh(c);
  return c.json(await mig.saveToken(c.get('user'), (await body(c)).token));
});
api.delete('/migrate/token', adminOnly, (c) => {
  fresh(c);
  mig.removeToken(c.get('user'));
  return c.json({ ok: true });
});
api.post('/migrate/import', adminOnly, async (c) => {
  fresh(c);
  return c.json({ job: await mig.startImport(c.get('user'), await body(c)) }, 202);
});
api.post('/migrate/export', adminOnly, async (c) => {
  fresh(c);
  return c.json({ job: await mig.startExport(c.get('user'), await body(c)) }, 202);
});
api.get('/migrate/jobs/:id', adminOnly, (c) => c.json({ job: mig.getJob(c.req.param('id') ?? '') }));

// ---- shared SMTP (admin) ----
api.get('/smtp', adminOnly, (c) => c.json(smtp.smtpView()));
api.put('/smtp', adminOnly, async (c) => {
  fresh(c);
  return c.json(smtp.saveSmtp(c.get('user'), await body(c)));
});
api.delete('/smtp', adminOnly, (c) => {
  fresh(c);
  smtp.removeSmtp(c.get('user'));
  return c.json({ ok: true });
});
api.post('/smtp/test', adminOnly, async (c) => {
  const b = await body(c);
  return c.json(await smtp.testSmtp(c.get('user'), b, String(b.to ?? '')));
});
api.post('/smtp/apply', adminOnly, async (c) => {
  const b = await body(c);
  const slugs = Array.isArray(b.slugs) ? b.slugs.filter((x: unknown): x is string => typeof x === 'string') : [];
  return c.json(await smtp.applyToProjects(c.get('user'), slugs));
});
api.post('/projects/:slug/smtp/apply', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  await smtp.applyToProject(c.get('user'), p);
  return c.json({ ok: true });
});

// Backup settings (admin): where to, when, and what.
api.get('/backup-settings', adminOnly, async (c) => {
  const s = backupSettings();
  const target = await agent('GET', '/backup/target').catch(() => null);
  const last = lastBackups();
  const lastAny = (key: string) =>
    db
      .prepare(
        'SELECT status, started_at, finished_at, message FROM backups WHERE project_slug = ? ORDER BY id DESC LIMIT 1',
      )
      .get(key) as { status: string; started_at: string; finished_at: string | null; message: string } | undefined;
  const projects = (
    db.prepare('SELECT slug, name, status FROM projects ORDER BY name').all() as {
      slug: string;
      name: string;
      status: string;
    }[]
  ).map((p) => ({
    key: `project:${p.slug}`,
    kind: 'project',
    slug: p.slug,
    name: p.name,
    status: p.status,
    override: s.items[`project:${p.slug}`] ?? null,
    frequency: freqOf(s, `project:${p.slug}`),
    lastOk: last[p.slug]?.finished_at ?? null,
    last: lastAny(p.slug) ?? null,
  }));
  const tpls = await svc.templates().catch(() => [] as svc.Template[]);
  const services = (
    db.prepare('SELECT slug, name, status, template FROM services ORDER BY name').all() as {
      slug: string;
      name: string;
      status: string;
      template: string;
    }[]
  ).map((x) => ({
    key: `service:${x.slug}`,
    kind: 'service',
    slug: x.slug,
    name: x.name,
    template: x.template,
    // "app": a ready-made web app (the panel shows it as an app).
    category: tpls.find((t) => t.id === x.template)?.category ?? 'app',
    status: x.status,
    override: s.items[`service:${x.slug}`] ?? null,
    frequency: freqOf(s, `service:${x.slug}`),
    lastOk: last[`svc:${x.slug}`]?.finished_at ?? null,
    last: lastAny(`svc:${x.slug}`) ?? null,
  }));
  const apps = (
    db.prepare(`SELECT slug, name, status FROM apps WHERE folders != '[]' ORDER BY name`).all() as {
      slug: string;
      name: string;
      status: string;
    }[]
  ).map((x) => ({
    key: `app:${x.slug}`,
    kind: 'app',
    slug: x.slug,
    name: x.name,
    status: x.status,
    override: s.items[`app:${x.slug}`] ?? null,
    frequency: freqOf(s, `app:${x.slug}`),
    lastOk: last[`app:${x.slug}`]?.finished_at ?? null,
    last: lastAny(`app:${x.slug}`) ?? null,
  }));
  const next = (['daily', '12h', '6h'] as const).map((f) => {
    const l = lastSlot(s.time, f)!;
    const every = f === 'daily' ? 24 : f === '12h' ? 12 : 6;
    return [f, new Date(l.getTime() + every * 3600_000).toISOString()];
  });
  return c.json({
    settings: s,
    target,
    items: [...projects, ...services, ...apps],
    hangar: lastAny('_hangar') ?? null,
    next: Object.fromEntries(next),
    running: scheduleRunning(),
  });
});
api.put('/backup-settings', adminOnly, async (c) =>
  c.json({ settings: setBackupSettings(c.get('user'), await body(c)) }),
);
api.put('/backup-target', adminOnly, async (c) => {
  fresh(c);
  nodes.notAway();
  const r = await agent('PUT', '/backup/target', await body(c), 120_000);
  audit(c.get('user').id, 'backup.target', '', String((r as { bucket?: string }).bucket ?? ''));
  pushBackupTarget().catch((e) => log.error('core', `backup settings to servers: ${e.message}`));
  return c.json(r);
});
// Every server sends its own backups, so each one must reach the storage: the
// main server's answer decides (as before), joined ones are listed per server.
api.post('/backup-target/test', adminOnly, async (c) => {
  const b = await body(c);
  const main = await nodes.agentOn<{ ok: boolean; entries: number }>(null, 'POST', '/backup/target/test', b, 120_000);
  const others = await Promise.all(
    nodes.listServers().map(async (s) => {
      if (!s.online) return { name: s.name, ok: false, error: 'not connected' };
      return nodes.agentOn<{ entries: number }>(s.id, 'POST', '/backup/target/test', b, 120_000).then(
        (r) => ({ name: s.name, ok: true, entries: r.entries }),
        (e: Error) => ({ name: s.name, ok: false, error: e.message }),
      );
    }),
  );
  return c.json({ ...main, servers: [{ name: nodes.mainLabel(), ok: true, entries: main.entries }, ...others] });
});

api.post('/backups/run-nightly', adminOnly, async (c) => {
  // Without storage every item would fail on its own; say it once instead.
  if (!(await backupsConfigured())) throw new HttpError(409, 'BACKUPS_NOT_CONFIGURED');
  runNightly().catch((e) => log.error('nightly', `${e.message}`));
  return c.json({ ok: true }, 202);
});

// ---- MCP tokens ----

api.get('/mcp/tokens', (c) =>
  c.json({
    url: `${config.panelUrl}/mcp`,
    tokens: listTokens(c.get('user')).map((t) => ({
      id: t.id,
      name: t.name,
      // null: everything the user reaches. Empty: all it was made for is deleted.
      scope: t.limited === 1 ? scopeView(scopeOf(t.id), nodes.mainLabel()) : null,
      readOnly: t.read_only === 1,
      createdAt: t.created_at,
      lastUsedAt: t.last_used_at,
      expiresAt: t.expires_at,
      expired: !!t.expires_at && new Date(t.expires_at.replace(' ', 'T') + 'Z').getTime() < Date.now(),
      noDestructive: t.no_destructive === 1,
    })),
  }),
);

api.post('/mcp/tokens', async (c) => {
  fresh(c);
  const token = createToken(c.get('user'), await body(c));
  return c.json({ token, url: `${config.panelUrl}/mcp` }, 201);
});

api.patch('/mcp/tokens/:id', async (c) => {
  fresh(c);
  setTokenScope(c.get('user'), Number(c.req.param('id')), (await body(c)).scope);
  return c.json({ ok: true });
});

// What a token can be limited to besides single projects, apps and services.
api.get('/mcp/scope-options', (c) => {
  const u = c.get('user');
  const servers = nodes.listServers();
  return c.json({
    groups: groups.listGroups(u).map((g) => ({ ref: `group:${g.slug}`, name: g.name, members: g.members.length })),
    // With one server it would be the same as everything.
    servers:
      u.role === 'admin' && servers.length
        ? [{ id: 0, name: nodes.mainLabel() }, ...servers].map((s) => ({ ref: `server:${s.id}`, name: s.name }))
        : [],
  });
});

api.delete('/mcp/tokens/:id', (c) => {
  revokeToken(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});

// Unknown API paths answer 404 in JSON (not the panel page).
api.all('*', (c) => fail(c, 404, 'NOT_FOUND'));
app.route('/api', api);

// ---------------- panel UI (static SPA) ----------------

if (fs.existsSync(config.staticDir)) {
  app.use('/assets/*', serveStatic({ root: path.relative(process.cwd(), config.staticDir) }));
  const index = fs.readFileSync(path.join(config.staticDir, 'index.html'), 'utf8');
  const csp = panelCsp(index, config.secureCookies);
  app.get('*', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Content-Security-Policy', csp);
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'same-origin');
    return c.html(index);
  });
} else {
  app.get('*', (c) => c.text('Panel build not found. Run: pnpm --filter panel build', 503));
}

// ---------------- start ----------------

ensureSetupToken();
const httpServer = serve({ fetch: app.fetch, hostname: config.listenHost, port: config.listenPort }, () => {
  log.info(
    'core',
    `hangar core on http://${config.listenHost}:${config.listenPort} (panel ${config.panelUrl}, proxy ${config.proxyMode})`,
  );
});
nodes.attachNodes(httpServer as import('node:http').Server);
// Joined servers follow the panel's version: a server that connects with an
// older one is updated (at most once an hour per version, so a failing build
// does not loop).
const nodeUpdates = new Map<string, number>();
// Joined servers back up their services with the main server's backup settings.
async function pushBackupTarget(id?: number) {
  if (config.coreOn) return; // they are the main server's to change
  const { content } = await agent<{ content: string | null }>('GET', '/backup/target/file');
  if (!content) return;
  for (const s of nodes.listServers())
    if (s.online && (id === undefined || s.id === id))
      await nodes.agentOn(s.id, 'PUT', '/backup/target/file', { content }, 30_000);
}
nodes.onNodeHello(async (id, info) => {
  pushBackupTarget(id).catch((e) => log.error('core', `server ${id} backup settings: ${e.message}`));
  // Its sites (it may have restarted with a newer template, or missed a change).
  syncProxy().catch((e) => log.error('core', `proxy sync for server ${id}: ${e.message}`));
  if (config.coreOn) return; // its code comes from the main server
  const v = await maint.version().catch(() => null);
  if (!v?.commit || !info.commit || info.commit === v.commit) return;
  const key = `${id}:${v.commit}`;
  if (Date.now() - (nodeUpdates.get(key) ?? 0) < 3600_000) return;
  nodeUpdates.set(key, Date.now());
  nodes
    .agentOn(id, 'POST', '/hangar/node-update', {}, 120_000)
    .catch((e) => log.error('core', `server ${id} update: ${e.message}`));
});
nodes.onMainHello(() => {
  syncProxy().catch((e) => log.error('core', `proxy sync for the main server: ${e.message}`));
});
// Work a restart left half-done (before the schedulers look at it).
const recovered = reconcileOnBoot(db);
if (recovered.projects.length + recovered.services.length + recovered.backups + recovered.moves.length)
  log.warn(
    'core',
    `interrupted by the restart: projects [${recovered.projects.join(', ')}], services [${recovered.services.join(', ')}], ${recovered.backups} backups, moves [${recovered.moves.join(', ')}]; marked as errors`,
  );
if (recovered.restoreAll?.state === 'waiting')
  log.info(
    'core',
    `restore-all: projects [${recovered.restoreAll.projects.join(', ')}], services [${recovered.restoreAll.services.join(', ')}] wait for dr apply`,
  );
mig
  .recoverMigrations()
  .then((ids) => ids.length && log.warn('core', `interrupted by the restart: migrations [${ids.join(', ')}]`))
  .catch((e) => log.error('core', `migration recovery: ${e.message}`));
startStudioReaper().catch((e) => log.error('core', `studio reaper: ${e.message}`));
startBackupScheduler();
verify.startVerifyScheduler();
drill.startDrillScheduler();
uptime.startUptime();
stats.startStats();
jobs.startJobScheduler();
appUpd.startAppUpdates();
recoverDeployments();
startChecks();
failover.startFailover();
startMonitor();
startServerWatch();
maint.startMaintenance();
startAlerts();
report.startWeeklyReport();
quota.startDiskWatch();
syncProxy().catch((e) => log.error('core', `proxy sync failed: ${e.message}`));
// Retry domains that are not ready yet (DNS not set, certificate failed).
every('proxy-retry', 3 * 60_000, async () => {
  const st = await proxyStatus();
  // Errors (e.g. a failed certificate) are retried at most every 20 minutes:
  // Let's Encrypt allows only a few failed validations per hour.
  const due = Object.values(st).some(
    (s) => s.state === 'pending' || (s.state === 'error' && Date.now() - Date.parse(s.at) > 20 * 60_000),
  );
  if (due) await syncProxy();
  // Originals a move kept until its address followed (move.ts).
  await (await import('./move.ts')).settleMoves();
});

// A promise nobody awaited must not take the core down with it (Node's
// default is to exit): log it and keep serving.
process.on('unhandledRejection', (reason) => log.error('core', 'unhandled rejection:', reason));

// docker stop / compose down: stop taking requests, let the ones in flight
// finish (at most 10 s), then exit.
let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    log.info('core', `${sig}: shutting down`);
    setTimeout(() => process.exit(0), 10_000).unref();
    httpServer.close(() => process.exit(0));
    (httpServer as import('node:http').Server).closeIdleConnections?.();
  });
