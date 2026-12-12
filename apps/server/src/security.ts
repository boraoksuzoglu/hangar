// Two-step login: TOTP, passkeys (WebAuthn), recovery codes,
// trusted IPs, "remember this device", and fresh verification for sensitive
// actions.
//
// - TOTP secrets are stored encrypted (AES-256-GCM) with a key in
//   $HANGAR_DATA/secret.key, which is not part of the registry backup.
// - Recovery codes are stored as SHA-256 hashes, single use.
// - Passkeys: SimpleWebAuthn (MIT) verifies registrations and assertions.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { config } from './config.ts';
import { audit, db, kvGet, kvSet, type User } from './db.ts';
import { newToken, sha256 } from './auth.ts';
import { HttpError } from './projects.ts';
import { esc, notify } from './notify.ts';

const FRESH_MS = 10 * 60_000;
export const REMEMBER_DAYS = 30;
const RP_ID = config.panelHost.replace(/:\d+$/, '');

// ---------------- settings ----------------

export type SecuritySettings = { require: 'admins' | 'all' | 'none'; trustedIps: string[] };

export function securitySettings(): SecuritySettings {
  const s = JSON.parse(kvGet('security') ?? '{}') as Partial<SecuritySettings>;
  return { require: s.require ?? 'admins', trustedIps: s.trustedIps ?? [] };
}

function parseCidr(v: string): { ip: string; prefix: number; type: 'ipv4' | 'ipv6' } | null {
  const [ip, p] = v.trim().split('/');
  const type = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
  if (!type) return null;
  const max = type === 'ipv4' ? 32 : 128;
  const prefix = p === undefined ? max : Number(p);
  if (!Number.isInteger(prefix) || prefix < (type === 'ipv4' ? 16 : 48) || prefix > max) return null;
  return { ip, prefix, type };
}

export function saveSecuritySettings(user: User, input: { require?: unknown; trustedIps?: unknown }) {
  const cur = securitySettings();
  const next = { ...cur };
  if (input.require !== undefined) {
    if (!['admins', 'all', 'none'].includes(String(input.require))) throw new HttpError(400, 'Geçersiz seçim.');
    next.require = input.require as SecuritySettings['require'];
  }
  if (input.trustedIps !== undefined) {
    if (!Array.isArray(input.trustedIps)) throw new HttpError(400, 'Geçersiz liste.');
    const list = input.trustedIps.map((x) => String(x).trim()).filter(Boolean);
    for (const x of list)
      if (!parseCidr(x))
        throw new HttpError(400, `Geçersiz IP ya da aralık: ${x}. En geniş /16, IPv6 için /48 olabilir.`);
    if (list.length > 20) throw new HttpError(400, 'En fazla 20 adres.');
    next.trustedIps = list;
  }
  kvSet('security', JSON.stringify(next));
  audit(user.id, 'security.settings', next.require, next.trustedIps.join(','));
  if (JSON.stringify(cur.trustedIps) !== JSON.stringify(next.trustedIps))
    notify(
      'security',
      `🔐 Güvenilir IP listesi değişti (${esc(user.email)}): ${esc(next.trustedIps.join(', ') || 'boş')}`,
      { everyMs: 0 },
    );
  return next;
}

export function isTrustedIp(ip: string): boolean {
  const list = securitySettings().trustedIps;
  if (!list.length || !net.isIP(ip)) return false;
  const bl = new net.BlockList();
  for (const x of list) {
    const c = parseCidr(x);
    if (c) bl.addSubnet(c.ip, c.prefix, c.type);
  }
  return bl.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
}

// ---------------- encryption of TOTP secrets ----------------

let key: Buffer | null = null;
function secretKey(): Buffer {
  if (key) return key;
  const file = path.join(config.dataDir, 'secret.key');
  if (!fs.existsSync(file))
    fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
  key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
  return key;
}
export function encrypt(plain: string) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1.${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${enc.toString('base64')}`;
}
export function decrypt(v: string) {
  const [, iv, tag, data] = v.split('.');
  const d = crypto.createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

// ---------------- TOTP (RFC 6238) ----------------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf: Buffer) {
  let bits = 0;
  let val = 0;
  let out = '';
  for (const b of buf) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function unbase32(s: string) {
  let bits = 0;
  let val = 0;
  const out: number[] = [];
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    val = (val << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
export function hotp(secretB32: string, counter: number) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', unbase32(secretB32)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
export const totpStep = (ms = Date.now()) => Math.floor(ms / 30_000);

// ---------------- per-user state ----------------

type Row = { user_id: number; totp_secret_enc: string | null; totp_last_step: number; recovery_hashes: string };

function row(userId: number): Row | undefined {
  return db.prepare('SELECT * FROM user_2fa WHERE user_id = ?').get(userId) as Row | undefined;
}
function upsert(userId: number, fields: Partial<Row>) {
  db.prepare('INSERT INTO user_2fa (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING').run(userId);
  const cols = Object.keys(fields);
  if (cols.length)
    db.prepare(
      `UPDATE user_2fa SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE user_id = ?`,
    ).run(...cols.map((c) => (fields as any)[c]), userId);
}

export function methods(userId: number) {
  const r = row(userId);
  const passkeys = (db.prepare('SELECT count(*) AS n FROM passkeys WHERE user_id = ?').get(userId) as { n: number }).n;
  const recovery = r ? (JSON.parse(r.recovery_hashes) as string[]).length : 0;
  return { totp: !!r?.totp_secret_enc, passkey: passkeys > 0, passkeys, recovery };
}

export function hasSecondFactor(userId: number) {
  const m = methods(userId);
  return m.totp || m.passkey;
}

export function requires2fa(user: User) {
  const p = securitySettings().require;
  return p === 'all' || (p === 'admins' && user.role === 'admin');
}

function makeRecoveryCodes(userId: number) {
  const codes = Array.from({ length: 10 }, () => {
    const s = base32(crypto.randomBytes(5)).toLowerCase();
    return `${s.slice(0, 4)}-${s.slice(4, 8)}`;
  });
  upsert(userId, { recovery_hashes: JSON.stringify(codes.map((c) => sha256(c))) });
  return codes;
}
function ensureRecovery(userId: number): string[] | null {
  return methods(userId).recovery ? null : makeRecoveryCodes(userId);
}

export function regenerateRecovery(user: User) {
  if (!hasSecondFactor(user.id)) throw new HttpError(400, 'Önce bir doğrulama yöntemi ekle.');
  audit(user.id, '2fa.recovery.regenerate');
  return makeRecoveryCodes(user.id);
}

// ---------------- verification of codes ----------------

type Attempt = { count: number; until: number };
const attempts = new Map<number, Attempt>();
function guardAttempts(userId: number) {
  const a = attempts.get(userId);
  if (a && a.count >= 5 && a.until > Date.now())
    throw new HttpError(429, 'Çok fazla hatalı kod. 15 dakika sonra tekrar dene.');
}
function failed(userId: number, ip: string) {
  const a = attempts.get(userId);
  const next = { count: (a && a.until > Date.now() ? a.count : 0) + 1, until: Date.now() + 15 * 60_000 };
  attempts.set(userId, next);
  audit(userId, '2fa.failed', '', ip);
  if (next.count === 5)
    notify(
      'security',
      {
        title: '2 adımlı doğrulamada 5 hatalı kod',
        text: 'Hesap 15 dakika kilitlendi.',
        severity: 'warn',
        icon: '🔐',
        fields: [{ name: 'IP', value: ip }],
      },
      { key: `2fa:${userId}`, everyMs: 3600_000 },
    );
}

export function verifyCode(userId: number, method: string, code: unknown, ip: string): boolean {
  guardAttempts(userId);
  const c = typeof code === 'string' ? code.trim().toLowerCase().replace(/\s/g, '') : '';
  let ok = false;
  const r = row(userId);
  if (method === 'totp' && r?.totp_secret_enc && /^\d{6}$/.test(c)) {
    const secret = decrypt(r.totp_secret_enc);
    const now = totpStep();
    for (const step of [now - 1, now, now + 1]) {
      if (step > r.totp_last_step && hotp(secret, step) === c) {
        upsert(userId, { totp_last_step: step }); // a code works once
        ok = true;
        break;
      }
    }
  } else if (method === 'recovery' && r && /^[a-z2-7]{4}-?[a-z2-7]{4}$/.test(c)) {
    const norm = c.includes('-') ? c : `${c.slice(0, 4)}-${c.slice(4)}`;
    const list = JSON.parse(r.recovery_hashes) as string[];
    const i = list.indexOf(sha256(norm));
    if (i >= 0) {
      list.splice(i, 1);
      upsert(userId, { recovery_hashes: JSON.stringify(list) });
      audit(userId, '2fa.recovery.used', String(list.length));
      ok = true;
    }
  }
  if (ok) attempts.delete(userId);
  else failed(userId, ip);
  return ok;
}

// ---------------- TOTP enrolment ----------------

const pendingTotp = new Map<number, { secret: string; exp: number }>();

export function startTotp(user: User) {
  const secret = base32(crypto.randomBytes(20));
  pendingTotp.set(user.id, { secret, exp: Date.now() + 10 * 60_000 });
  const label = encodeURIComponent(`Hangar:${user.email}`);
  return {
    secret,
    otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=Hangar&algorithm=SHA1&digits=6&period=30`,
  };
}

export function confirmTotp(user: User, code: unknown) {
  const p = pendingTotp.get(user.id);
  if (!p || p.exp < Date.now()) throw new HttpError(400, 'Kurulumun süresi doldu. Baştan başla.');
  const c = typeof code === 'string' ? code.trim() : '';
  const now = totpStep();
  const step = [now - 1, now, now + 1].find((s) => hotp(p.secret, s) === c);
  if (step === undefined) throw new HttpError(400, 'Kod hatalı. Telefonunun saatinin doğru olduğundan emin ol.');
  pendingTotp.delete(user.id);
  upsert(user.id, { totp_secret_enc: encrypt(p.secret), totp_last_step: step });
  audit(user.id, '2fa.totp.enabled');
  return { recoveryCodes: ensureRecovery(user.id) };
}

function assertNotLast(user: User, removing: 'totp' | 'passkey') {
  const m = methods(user.id);
  const remaining = (m.totp && removing !== 'totp' ? 1 : 0) + (removing === 'passkey' ? m.passkeys - 1 : m.passkeys);
  if (remaining <= 0 && requires2fa(user))
    throw new HttpError(400, 'Hesabın için iki adımlı doğrulama zorunlu. Önce başka bir yöntem ekle.');
}

export function disableTotp(user: User) {
  assertNotLast(user, 'totp');
  upsert(user.id, { totp_secret_enc: null, totp_last_step: 0 });
  audit(user.id, '2fa.totp.disabled');
}

// ---------------- passkeys ----------------

const challenges = new Map<string, { challenge: string; userId: number | null; exp: number }>();
function keepChallenge(challenge: string, userId: number | null) {
  const id = newToken(16);
  challenges.set(id, { challenge, userId, exp: Date.now() + 5 * 60_000 });
  for (const [k, v] of challenges) if (v.exp < Date.now()) challenges.delete(k);
  return id;
}
function takeChallenge(id: unknown) {
  const c = typeof id === 'string' ? challenges.get(id) : undefined;
  if (typeof id === 'string') challenges.delete(id);
  if (!c || c.exp < Date.now()) throw new HttpError(400, 'Süre doldu. Tekrar dene.');
  return c;
}

type PasskeyRow = {
  id: string;
  user_id: number;
  public_key: Uint8Array;
  counter: number;
  transports: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
};

export function listPasskeys(userId: number) {
  return (
    db
      .prepare('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at')
      .all(userId) as PasskeyRow[]
  ).map((p) => ({
    id: p.id,
    name: p.name,
    createdAt: p.created_at,
    lastUsedAt: p.last_used_at,
  }));
}

export async function passkeyRegistrationOptions(user: User) {
  const existing = db.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?').all(user.id) as {
    id: string;
    transports: string;
  }[];
  const options = await generateRegistrationOptions({
    rpName: config.orgName,
    rpID: RP_ID,
    userName: user.email,
    userID: new TextEncoder().encode(`hangar-user-${user.id}`),
    attestationType: 'none',
    excludeCredentials: existing.map((c) => ({ id: c.id, transports: JSON.parse(c.transports) })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  });
  return { options, challengeId: keepChallenge(options.challenge, user.id) };
}

export async function passkeyRegister(user: User, challengeId: unknown, response: any, name: unknown) {
  const c = takeChallenge(challengeId);
  if (c.userId !== user.id) throw new HttpError(400, 'Geçersiz istek.');
  const v = await verifyRegistrationResponse({
    response,
    expectedChallenge: c.challenge,
    expectedOrigin: config.panelUrl,
    expectedRPID: RP_ID,
  }).catch((e) => {
    throw new HttpError(400, `Passkey doğrulanamadı: ${(e as Error).message}`);
  });
  if (!v.verified) throw new HttpError(400, 'Passkey doğrulanamadı.');
  const cred = v.registrationInfo.credential;
  const label = (typeof name === 'string' && name.trim() ? name.trim() : 'Passkey').slice(0, 60);
  db.prepare('INSERT INTO passkeys (id, user_id, public_key, counter, transports, name) VALUES (?, ?, ?, ?, ?, ?)').run(
    cred.id,
    user.id,
    Buffer.from(cred.publicKey),
    cred.counter,
    JSON.stringify(cred.transports ?? response?.response?.transports ?? []),
    label,
  );
  audit(user.id, '2fa.passkey.added', label);
  return { recoveryCodes: ensureRecovery(user.id) };
}

export function deletePasskey(user: User, id: string) {
  assertNotLast(user, 'passkey');
  const r = db.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').run(id, user.id);
  if (!r.changes) throw new HttpError(404, 'Passkey bulunamadı.');
  audit(user.id, '2fa.passkey.removed');
}

// userId: known user (second step / re-auth) or null (passwordless login).
export async function passkeyAuthOptions(userId: number | null) {
  const allow = userId
    ? (
        db.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?').all(userId) as {
          id: string;
          transports: string;
        }[]
      ).map((c) => ({
        id: c.id,
        transports: JSON.parse(c.transports),
      }))
    : undefined;
  if (userId && !allow?.length) throw new HttpError(400, 'Kayıtlı passkey yok.');
  const options = await generateAuthenticationOptions({
    rpID: RP_ID,
    userVerification: 'preferred',
    allowCredentials: allow,
  });
  return { options, challengeId: keepChallenge(options.challenge, userId) };
}

// Returns the user id the passkey belongs to.
export async function passkeyVerify(challengeId: unknown, response: any, ip: string, opts: { passwordless: boolean }) {
  const c = takeChallenge(challengeId);
  const id = typeof response?.id === 'string' ? response.id : '';
  const p = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(id) as PasskeyRow | undefined;
  if (!p || (c.userId !== null && p.user_id !== c.userId)) {
    if (c.userId) failed(c.userId, ip);
    throw new HttpError(400, 'Bu passkey bu hesaba ait değil.');
  }
  guardAttempts(p.user_id);
  const v = await verifyAuthenticationResponse({
    response,
    expectedChallenge: c.challenge,
    expectedOrigin: config.panelUrl,
    expectedRPID: RP_ID,
    credential: {
      id: p.id,
      publicKey: new Uint8Array(p.public_key),
      counter: p.counter,
      transports: JSON.parse(p.transports),
    },
    // Without a password the authenticator must verify the person (Touch ID, PIN).
    requireUserVerification: opts.passwordless,
  }).catch((e) => {
    failed(p.user_id, ip);
    throw new HttpError(400, `Passkey doğrulanamadı: ${(e as Error).message}`);
  });
  if (!v.verified) {
    failed(p.user_id, ip);
    throw new HttpError(400, 'Passkey doğrulanamadı.');
  }
  db.prepare(`UPDATE passkeys SET counter = ?, last_used_at = datetime('now') WHERE id = ?`).run(
    v.authenticationInfo.newCounter,
    p.id,
  );
  attempts.delete(p.user_id);
  return p.user_id;
}

// ---------------- pending logins, remembered devices, freshness ----------------

const pending = new Map<string, { userId: number; exp: number; remember: boolean }>();

export function createPending(userId: number, remember: boolean) {
  const t = newToken();
  pending.set(sha256(t), { userId, exp: Date.now() + 5 * 60_000, remember });
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  return t;
}
export function getPending(token: string | undefined) {
  const p = token ? pending.get(sha256(token)) : undefined;
  return p && p.exp > Date.now() ? p : null;
}
export function dropPending(token: string | undefined) {
  if (token) pending.delete(sha256(token));
}

export function rememberDevice(userId: number) {
  const t = newToken();
  db.prepare('INSERT INTO remembered_devices (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
    sha256(t),
    userId,
    Date.now() + REMEMBER_DAYS * 86400_000,
  );
  return t;
}
export function isRemembered(userId: number, token: string | undefined) {
  if (!token) return false;
  db.prepare('DELETE FROM remembered_devices WHERE expires_at < ?').run(Date.now());
  return !!db
    .prepare('SELECT 1 FROM remembered_devices WHERE token_hash = ? AND user_id = ?')
    .get(sha256(token), userId);
}
export function forgetDevices(userId: number) {
  db.prepare('DELETE FROM remembered_devices WHERE user_id = ?').run(userId);
}

export function markFresh(sessionToken: string) {
  db.prepare('UPDATE sessions SET mfa_at = ? WHERE token_hash = ?').run(Date.now(), sha256(sessionToken));
}
export function sessionMfaAt(sessionToken: string | undefined): number {
  if (!sessionToken) return 0;
  return (
    (
      db.prepare('SELECT mfa_at FROM sessions WHERE token_hash = ?').get(sha256(sessionToken)) as
        { mfa_at: number } | undefined
    )?.mfa_at ?? 0
  );
}

// Sensitive actions need a verification in the last 10 minutes (or a trusted
// IP). Users without any second factor are not asked (nothing to ask for).
export function requireFresh(user: User, sessionToken: string | undefined, ip: string) {
  if (isTrustedIp(ip) || !hasSecondFactor(user.id)) return;
  if (Date.now() - sessionMfaAt(sessionToken) < FRESH_MS) return;
  throw Object.assign(new HttpError(403, 'Bu işlem için kimliğini yeniden doğrula.'), { code: 'reauth' });
}

export function resetTwoFactor(byUserId: number | null, target: User) {
  db.prepare('DELETE FROM user_2fa WHERE user_id = ?').run(target.id);
  db.prepare('DELETE FROM passkeys WHERE user_id = ?').run(target.id);
  forgetDevices(target.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
  audit(byUserId, '2fa.reset', target.email);
}
