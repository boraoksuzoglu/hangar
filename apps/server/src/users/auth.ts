// Panel users, sessions, invites, first-run setup token and login rate limit.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../lib/config.ts';
import { db, kvDelete, kvGet, kvSet, type User } from '../lib/db.ts';
import type { ErrorCode, ErrorParams } from '../lib/errors.ts';
import { log } from '../../../agent/src/lib/log.ts';

const scrypt = promisify(crypto.scrypt) as (
  pw: string,
  salt: Buffer,
  len: number,
  opts: crypto.ScryptOptions,
) => Promise<Buffer>;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const SESSION_DAYS = 14;
export const MIN_PASSWORD = 10;

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const newToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, salt, key] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(key, 'base64');
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), expected.length, { ...SCRYPT, N: Number(n) });
  return crypto.timingSafeEqual(expected, got);
}

/** Why a new password cannot be used (an error code and params), or null. */
export function passwordProblem(pw: unknown): { code: ErrorCode; params?: ErrorParams } | null {
  if (typeof pw !== 'string') return { code: 'PASSWORD_REQUIRED' };
  if (pw.length < MIN_PASSWORD) return { code: 'PASSWORD_TOO_SHORT', params: { min: MIN_PASSWORD } };
  if (pw.length > 200) return { code: 'PASSWORD_TOO_LONG' };
  return null;
}

// ---------- sessions ----------

export function createSession(userId: number): string {
  const token = newToken();
  const now = Date.now();
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
    sha256(token),
    userId,
    now + SESSION_DAYS * 86400_000,
    now,
  );
  return token;
}

export function sessionUser(token: string | undefined): User | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.role, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(sha256(token)) as (User & { expires_at: number }) | undefined;
  if (!row) return null;
  const now = Date.now();
  if (row.expires_at < now) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
    return null;
  }
  // Sliding expiry, at most once an hour.
  if (row.expires_at - now < SESSION_DAYS * 86400_000 - 3600_000)
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(
      now + SESSION_DAYS * 86400_000,
      sha256(token),
    );
  return { id: row.id, email: row.email, role: row.role };
}

export function deleteSession(token: string | undefined) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function deleteUserSessions(userId: number, exceptToken?: string) {
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(
    userId,
    exceptToken ? sha256(exceptToken) : '',
  );
}

// ---------- login rate limit (in memory) ----------

const WINDOW = 15 * 60_000;
const failures = new Map<string, number[]>();
function recent(key: string) {
  const now = Date.now();
  const list = (failures.get(key) ?? []).filter((t) => now - t < WINDOW);
  failures.set(key, list);
  return list;
}
export function loginBlocked(ip: string, email: string): boolean {
  return recent(`ip:${ip}`).length >= 20 || recent(`em:${email.toLowerCase()}`).length >= 5;
}
export function loginFailed(ip: string, email: string) {
  recent(`ip:${ip}`).push(Date.now());
  recent(`em:${email.toLowerCase()}`).push(Date.now());
}
export function loginSucceeded(email: string) {
  failures.delete(`em:${email.toLowerCase()}`);
}

// ---------- first-run setup ----------

export function userCount(): number {
  return (db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n;
}

// When there are no users yet, make a one-time setup token and write the
// setup link to $HANGAR_DATA/setup-url.txt (600). install.sh shows it to the
// person installing; the core never logs it.
export function ensureSetupToken() {
  const file = path.join(config.dataDir, 'setup-url.txt');
  if (userCount() > 0) {
    kvDelete('setup_token_hash');
    fs.rmSync(file, { force: true });
    return;
  }
  if (kvGet('setup_token_hash') && fs.existsSync(file)) return;
  const token = newToken();
  kvSet('setup_token_hash', sha256(token));
  fs.writeFileSync(file, `${config.panelUrl}/setup#token=${token}\n`, { mode: 0o600 });
  log.info('auth', `No users yet. The one-time setup link was written to ${file}`);
}

export function checkSetupToken(token: unknown): boolean {
  const stored = kvGet('setup_token_hash');
  if (!stored || typeof token !== 'string') return false;
  const a = Buffer.from(stored);
  const b = Buffer.from(sha256(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function finishSetup() {
  kvDelete('setup_token_hash');
  fs.rmSync(path.join(config.dataDir, 'setup-url.txt'), { force: true });
}

// ---------- invites ----------

export function createInvite(email: string, role: 'admin' | 'member', createdBy: number): string {
  const token = newToken();
  db.prepare('DELETE FROM invites WHERE email = ?').run(email);
  db.prepare('INSERT INTO invites (token_hash, email, role, created_by, expires_at) VALUES (?, ?, ?, ?, ?)').run(
    sha256(token),
    email,
    role,
    createdBy,
    Date.now() + 7 * 86400_000,
  );
  return token;
}

export function takeInvite(token: string): { email: string; role: 'admin' | 'member' } | null {
  const row = db.prepare('SELECT email, role, expires_at FROM invites WHERE token_hash = ?').get(sha256(token)) as
    { email: string; role: 'admin' | 'member'; expires_at: number } | undefined;
  if (!row || row.expires_at < Date.now()) return null;
  return { email: row.email, role: row.role };
}

export function deleteInvite(token: string) {
  db.prepare('DELETE FROM invites WHERE token_hash = ?').run(sha256(token));
}
