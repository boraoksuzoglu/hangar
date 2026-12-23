// One's own account: password, language, 2-step login, passkeys, devices.

import { Hono } from 'hono';
import { getCookie, deleteCookie } from 'hono/cookie';
import { config } from '../lib/config.ts';
import { audit, db } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { SUPPORTED_LOCALES, normalizeLocale } from '../lib/i18n.ts';
import { setUserLocale } from '../lib/locale.ts';
import * as quota from '../users/quotas.ts';
import { deleteSession, deleteUserSessions, hashPassword, passwordProblem, verifyPassword } from '../users/auth.ts';
import * as sec from '../users/security.ts';
import { SESSION_COOKIE, body, ipOf, fresh, REMEMBER_COOKIE, type Env } from './shared.ts';

export const accountRoutes = new Hono<Env>();

accountRoutes.post('/logout', (c) => {
  deleteSession(getCookie(c, SESSION_COOKIE));
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: config.secureCookies });
  return c.json({ ok: true });
});

accountRoutes.post('/me/password', async (c) => {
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
accountRoutes.patch('/account', async (c) => {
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

accountRoutes.get('/me/security', (c) => {
  const u = c.get('user');
  return c.json({
    methods: sec.methods(u.id),
    passkeys: sec.listPasskeys(u.id),
    required: sec.requires2fa(u),
    trustedIp: sec.isTrustedIp(ipOf(c)),
  });
});

accountRoutes.post('/me/2fa/totp/start', (c) => {
  fresh(c);
  return c.json(sec.startTotp(c.get('user')));
});

accountRoutes.post('/me/2fa/totp/confirm', async (c) => {
  const r = sec.confirmTotp(c.get('user'), (await body(c)).code);
  sec.markFresh(getCookie(c, SESSION_COOKIE)!);
  return c.json(r);
});

accountRoutes.delete('/me/2fa/totp', (c) => {
  fresh(c);
  sec.disableTotp(c.get('user'));
  return c.json({ ok: true });
});

accountRoutes.post('/me/2fa/recovery', (c) => {
  fresh(c);
  return c.json({ recoveryCodes: sec.regenerateRecovery(c.get('user')) });
});

accountRoutes.post('/me/passkeys/options', async (c) => {
  fresh(c);
  return c.json(await sec.passkeyRegistrationOptions(c.get('user')));
});

accountRoutes.post('/me/passkeys/verify', async (c) => {
  const b = await body(c);
  const r = await sec.passkeyRegister(c.get('user'), b.challengeId, b.response, b.name);
  sec.markFresh(getCookie(c, SESSION_COOKIE)!);
  return c.json(r);
});

accountRoutes.delete('/me/passkeys/:id', (c) => {
  fresh(c);
  sec.deletePasskey(c.get('user'), c.req.param('id'));
  return c.json({ ok: true });
});

accountRoutes.post('/me/reauth', async (c) => {
  const b = await body(c);
  if (!sec.verifyCode(c.get('user').id, String(b.method ?? ''), b.code, ipOf(c)))
    throw new HttpError(401, 'CODE_INVALID');
  sec.markFresh(getCookie(c, SESSION_COOKIE)!);
  return c.json({ ok: true });
});

accountRoutes.post('/me/reauth/passkey/options', async (c) => c.json(await sec.passkeyAuthOptions(c.get('user').id)));

accountRoutes.post('/me/reauth/passkey/verify', async (c) => {
  const b = await body(c);
  await sec.passkeyVerify(b.challengeId, b.response, ipOf(c), { passwordless: false });
  sec.markFresh(getCookie(c, SESSION_COOKIE)!);
  return c.json({ ok: true });
});

accountRoutes.post('/me/devices/forget', (c) => {
  sec.forgetDevices(c.get('user').id);
  deleteUserSessions(c.get('user').id, getCookie(c, SESSION_COOKIE));
  deleteCookie(c, REMEMBER_COOKIE, { path: '/', secure: config.secureCookies });
  return c.json({ ok: true });
});

accountRoutes.get('/me/quota', async (c) => {
  const u = c.get('user');
  if (u.role === 'admin') return c.json({ unlimited: true, quota: null, usage: null, cpuDefault: null });
  await quota.freshDisk(5_000);
  return c.json(await quota.quotaView(u.id));
});
