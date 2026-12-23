// Shared SMTP: one mail server for every Supabase project's Auth e-mails
// (sign-up confirmations, password resets, magic links) and, if wanted,
// for Hangar's own notifications (e-mail channels). The password is kept encrypted.

import nodemailer from 'nodemailer';
import { audit, db, kvGet, kvSet, type Project, type User } from '../lib/db.ts';
import { decrypt, encrypt } from '../users/security.ts';
import { getProject, writeSettings } from './projects.ts';
import { HttpError } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { localeForEmail } from '../lib/locale.ts';
import { log } from '../../../agent/src/lib/log.ts';

type Stored = {
  host: string;
  port: number;
  user: string;
  passEnc: string;
  from: string;
  senderName: string;
  notify: boolean;
  autoApply: boolean;
};
export type SmtpView = Omit<Stored, 'passEnc'> & { configured: boolean; hasPass: boolean };

function load(): Stored | null {
  const raw = kvGet('smtp');
  return raw ? (JSON.parse(raw) as Stored) : null;
}

export function smtpView(): SmtpView {
  const s = load();
  return {
    configured: !!s?.host,
    host: s?.host ?? '',
    port: s?.port ?? 587,
    user: s?.user ?? '',
    from: s?.from ?? '',
    senderName: s?.senderName ?? 'Hangar',
    notify: s?.notify ?? false,
    autoApply: s?.autoApply ?? true,
    hasPass: !!s?.passEnc,
  };
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

function validated(input: Record<string, unknown>): Stored {
  const cur = load();
  const host = str(input.host);
  const port = Number(input.port ?? 587);
  const user = str(input.user);
  const pass = typeof input.pass === 'string' ? input.pass : '';
  const from = str(input.from);
  const senderName = str(input.senderName) || 'Hangar';
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) throw new HttpError(400, 'SMTP_HOST_INVALID');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'SMTP_PORT_INVALID');
  if (!/^[^\s@'"]+@[^\s@'"]+\.[^\s@'"]+$/.test(from)) throw new HttpError(400, 'SMTP_FROM_INVALID');
  for (const [k, v] of [
    ['SMTP_USER_BAD_CHARS', user],
    ['SMTP_PASSWORD_BAD_CHARS', pass],
    ['SMTP_SENDER_NAME_BAD_CHARS', senderName],
  ] as const)
    if (/['\r\n]/.test(v)) throw new HttpError(400, k);
  // The stored password stays only while it goes to the same server and
  // account: a new host, port or user needs the password typed again.
  const sameAccount = !!cur && cur.host.toLowerCase() === host.toLowerCase() && cur.port === port && cur.user === user;
  const passEnc = pass ? encrypt(pass) : sameAccount ? (cur?.passEnc ?? '') : '';
  // notify: the old e-mail switch, kept until notify.ts has made it a channel.
  return {
    host,
    port,
    user,
    passEnc,
    from,
    senderName,
    notify: typeof input.notify === 'boolean' ? input.notify : (cur?.notify ?? false),
    autoApply: input.autoApply !== false,
  };
}

function transport(s: Stored) {
  return nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.port === 465,
    auth: s.user ? { user: s.user, pass: s.passEnc ? decrypt(s.passEnc) : '' } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
  });
}

export async function testSmtp(user: User, input: Record<string, unknown>, to: string) {
  const s = validated(input);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new HttpError(400, 'SMTP_TO_INVALID');
  try {
    await transport(s).sendMail({
      from: { name: s.senderName, address: s.from },
      to,
      subject: t(localeForEmail(to), 'email:smtpTest.subject'),
      text: t(localeForEmail(to), 'email:smtpTest.text'),
    });
  } catch (e) {
    throw new HttpError(400, 'SEND_FAILED', { detail: (e as Error).message });
  }
  audit(user.id, 'smtp.test', s.host, to);
  return { ok: true };
}

export function saveSmtp(user: User, input: Record<string, unknown>) {
  const s = validated(input);
  kvSet('smtp', JSON.stringify(s));
  audit(user.id, 'smtp.settings', s.host, s.from);
  return smtpView();
}

export function removeSmtp(user: User) {
  db.prepare(`DELETE FROM kv WHERE key = 'smtp'`).run();
  audit(user.id, 'smtp.settings', '', 'removed');
}

// The project's Auth (GoTrue) gets these SMTP settings; confirmations by
// e-mail can then be switched on.
export function projectValues(): Record<string, string> {
  const s = load();
  if (!s) throw new HttpError(400, 'SMTP_NOT_CONFIGURED');
  return {
    SMTP_HOST: s.host,
    SMTP_PORT: String(s.port),
    SMTP_USER: s.user,
    SMTP_PASS: s.passEnc ? decrypt(s.passEnc) : '',
    SMTP_ADMIN_EMAIL: s.from,
    SMTP_SENDER_NAME: s.senderName,
  };
}

export async function applyToProject(user: User, p: Project) {
  if (p.status !== 'running') throw new HttpError(409, 'PROJECT_NAMED_NOT_RUNNING', { name: p.name });
  await writeSettings(user, p, projectValues());
  audit(user.id, 'smtp.apply', p.slug);
}

export async function applyToProjects(user: User, slugs: string[]) {
  const done: string[] = [];
  const failed: { slug: string; error: string }[] = [];
  for (const slug of slugs) {
    const p = getProject(slug);
    if (!p) continue;
    try {
      await applyToProject(user, p);
      done.push(slug);
    } catch (e) {
      failed.push({ slug, error: (e as Error).message });
    }
  }
  return { done, failed };
}

// New projects get the shared SMTP when "autoApply" is on.
export async function applyToNewProject(user: User, p: Project) {
  const s = load();
  if (!s?.autoApply) return;
  await applyToProject(user, p).catch((e) => log.error('smtp', `smtp for ${p.slug}: ${(e as Error).message}`));
}

// Hangar's notifications by e-mail (notify.ts: e-mail channels).
export function smtpConfigured() {
  return !!load()?.host;
}

/** The old "send notifications by e-mail too" switch (to every admin): notify.ts turns it into an e-mail channel once. */
export function legacyNotifyOn() {
  return load()?.notify === true;
}

export function adminEmails() {
  return (db.prepare(`SELECT email FROM users WHERE role = 'admin'`).all() as { email: string }[]).map((u) => u.email);
}

export async function sendMail(to: string[], mail: { subject: string; text: string; html?: string }) {
  const s = load();
  if (!s?.host) throw new HttpError(400, 'SMTP_NOT_CONFIGURED_HINT');
  if (!to.length) throw new HttpError(400, 'SMTP_NO_RECIPIENT');
  await transport(s).sendMail({
    from: { name: s.senderName, address: s.from },
    to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
}
