// First set-up, signing in and accepting an invite.

import { Hono } from 'hono';
import { type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { config } from '../lib/config.ts';
import { audit, db } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { notifyT, savedUserLocale } from '../lib/locale.ts';
import { runningVersion } from '../system/releases.ts';
import { onLogin } from '../users/logins.ts';
import * as quota from '../users/quotas.ts';
import {
  checkSetupToken,
  createSession,
  deleteInvite,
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
} from '../users/auth.ts';
import * as notifier from '../monitoring/notify.ts';
import * as sec from '../users/security.ts';
import { rehearsal } from '../backups/rehearsal.ts';
import { SESSION_COOKIE, ipOf, REMEMBER_COOKIE, body, type Env } from './shared.ts';

export const signInRoutes = new Hono<Env>();

const PENDING_COOKIE = config.secureCookies ? '__Host-hangar_2fa' : 'hangar_2fa';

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

signInRoutes.get('/state', (c) => {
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

signInRoutes.post('/setup', async (c) => {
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

signInRoutes.post('/login', async (c) => {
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

signInRoutes.post('/login/2fa', async (c) => {
  const b = await body(c);
  const p = sec.getPending(getCookie(c, PENDING_COOKIE));
  if (!p) throw new HttpError(401, 'LOGIN_EXPIRED');
  const method = String(b.method ?? '');
  if (!sec.verifyCode(p.userId, method, b.code, ipOf(c))) throw new HttpError(401, 'CODE_INVALID');
  finishPending(c, p.userId, p.remember || b.remember === true, `2fa_${method}`);
  return c.json({ ok: true });
});

signInRoutes.post('/login/passkey/options', async (c) => {
  const p = sec.getPending(getCookie(c, PENDING_COOKIE));
  return c.json(await sec.passkeyAuthOptions(p ? p.userId : null));
});

signInRoutes.post('/login/passkey/verify', async (c) => {
  const b = await body(c);
  const p = sec.getPending(getCookie(c, PENDING_COOKIE));
  const userId = await sec.passkeyVerify(b.challengeId, b.response, ipOf(c), { passwordless: !p });
  if (p && p.userId !== userId) throw new HttpError(400, 'PASSKEY_WRONG_ACCOUNT');
  finishPending(c, userId, (p?.remember ?? false) || b.remember === true, p ? '2fa_passkey' : 'passkey');
  return c.json({ ok: true });
});

signInRoutes.post('/invites/accept', async (c) => {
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

signInRoutes.get('/invites/:token', (c) => {
  const inv = takeInvite(c.req.param('token'));
  if (!inv) throw new HttpError(404, 'INVITE_INVALID');
  return c.json({ email: inv.email });
});
