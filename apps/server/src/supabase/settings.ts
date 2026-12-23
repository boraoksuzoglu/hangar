// Settings and e-mail templates of a project.

import { agent } from '../lib/agent.ts';
import { HttpError } from '../lib/errors.ts';
import { audit, type Project, type User } from '../lib/db.ts';
import { busy, jobs } from './project.ts';

export const SETTINGS_KEYS = [
  'SITE_URL',
  'ADDITIONAL_REDIRECT_URLS',
  'DISABLE_SIGNUP',
  'JWT_EXPIRY',
  'ENABLE_EMAIL_SIGNUP',
  'ENABLE_EMAIL_AUTOCONFIRM',
  'ENABLE_ANONYMOUS_USERS',
  'ENABLE_MANUAL_LINKING',
  'MAILER_OTP_EXP',
  'MAILER_OTP_LENGTH',
  'AUDIT_LOG_DISABLE_POSTGRES',
  'HANGAR_AUTH_LOG_DAYS',
  'RATE_LIMIT_EMAIL_SENT',
  'RATE_LIMIT_OTP',
  'RATE_LIMIT_VERIFY',
  'RATE_LIMIT_TOKEN_REFRESH',
  'RATE_LIMIT_ANONYMOUS_USERS',
  'SMTP_ADMIN_EMAIL',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_SENDER_NAME',
  'EXTERNAL_SKIP_NONCE_CHECK',
  ...['GOOGLE', 'GITHUB', 'APPLE', 'AZURE', 'DISCORD', 'GITLAB'].flatMap((p) => [
    `${p}_ENABLED`,
    `${p}_CLIENT_ID`,
    `${p}_SECRET`,
  ]),
];

// Never sent back to the browser; the form shows "set / not set".
export const WRITE_ONLY = new Set([
  'SMTP_PASS',
  ...['GOOGLE', 'GITHUB', 'APPLE', 'AZURE', 'DISCORD', 'GITLAB'].map((p) => `${p}_SECRET`),
]);

const SMTP_ACCOUNT = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER'];

/** Whether `next` moves the SMTP host, port or user away from `cur` (host case-insensitive). */
export function smtpAccountChanged(cur: Record<string, string>, next: Record<string, string>) {
  return SMTP_ACCOUNT.some(
    (k) =>
      k in next &&
      (k === 'SMTP_HOST' ? next[k].toLowerCase() !== (cur[k] ?? '').toLowerCase() : next[k] !== (cur[k] ?? '')),
  );
}

// A joined server that still runs Hangar 0.1 refuses to read keys it does not
// know, and with them all the others.
const SINCE_0_2 = [
  'ENABLE_MANUAL_LINKING',
  'MAILER_OTP_EXP',
  'MAILER_OTP_LENGTH',
  'AUDIT_LOG_DISABLE_POSTGRES',
  'HANGAR_AUTH_LOG_DAYS',
  'RATE_LIMIT_EMAIL_SENT',
  'RATE_LIMIT_OTP',
  'RATE_LIMIT_VERIFY',
  'RATE_LIMIT_TOKEN_REFRESH',
  'RATE_LIMIT_ANONYMOUS_USERS',
];

export async function settingValues(slug: string, keys: string[]): Promise<Record<string, string>> {
  const read = (k: string[]) => agent<Record<string, string>>('POST', `/projects/${slug}/values`, { keys: k });
  try {
    return await read(keys);
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 403)) throw e;
    return read(keys.filter((k) => !SINCE_0_2.includes(k)));
  }
}

export async function readSettings(p: Project) {
  const values = await settingValues(p.slug, SETTINGS_KEYS);
  const out: Record<string, string | boolean> = {};
  for (const k of SETTINGS_KEYS) {
    const v = values[k] ?? '';
    out[k] = WRITE_ONLY.has(k) ? v !== '' && !/^fake_|^$/.test(v) : v;
  }
  return out;
}

export const splitList = (v: string) =>
  v
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

export async function writeSettings(user: User, p: Project, input: Record<string, unknown>) {
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!SETTINGS_KEYS.includes(k)) throw new HttpError(400, 'PROJECT_SETTING_NOT_EDITABLE', { key: k });
    if (typeof v === 'boolean') values[k] = String(v);
    else if (typeof v === 'string') values[k] = v.trim();
    else if (typeof v === 'number') values[k] = String(v);
    else throw new HttpError(400, 'PROJECT_SETTING_VALUE_INVALID', { key: k });
  }
  // Several client IDs (web, iOS, Android) are separated by commas; Auth takes
  // a space after one as part of the next.
  for (const k of Object.keys(values)) if (k.endsWith('_CLIENT_ID')) values[k] = splitList(values[k]).join(',');
  // Empty write-only fields mean "keep the current value".
  for (const k of WRITE_ONLY) if (k in values && values[k] === '') delete values[k];
  // …except the SMTP password when the server or account it was given for
  // changes: it goes only to that server (the shared SMTP password must not
  // follow a host the project's owner points elsewhere).
  if (SMTP_ACCOUNT.some((k) => k in values) && !('SMTP_PASS' in values)) {
    const cur = await agent<Record<string, string>>('POST', `/projects/${p.slug}/values`, { keys: SMTP_ACCOUNT });
    if (smtpAccountChanged(cur, values)) values.SMTP_PASS = '';
  }
  if (!Object.keys(values).length) return readSettings(p);
  audit(user.id, 'project.settings', p.slug, Object.keys(values).join(','));
  await asJob(p, () => agent('PATCH', `/projects/${p.slug}/settings`, { values }));
  return readSettings(p);
}

/** Runs a change of the project's containers as its job, so nothing else starts meanwhile. */
async function asJob<T>(p: Project, run: () => Promise<T>): Promise<T> {
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  const work = run();
  const job = work.then(
    () => {},
    () => {},
  );
  jobs.set(p.slug, job);
  try {
    return await work;
  } finally {
    jobs.delete(p.slug);
  }
}

// ---------------- Auth e-mail templates ----------------
// The agent holds the texts, the defaults and the checks (mail-templates.ts there).

export type MailTemplate = {
  type: string;
  /** A notice about a change to the account; only sent while `enabled`. */
  security: boolean;
  enabled?: boolean;
  customized: boolean;
  subject: string;
  body: string;
  default_subject: string;
  default_body: string;
  variables: string[];
};

export const readMailTemplates = (p: Project) =>
  agent<{ templates: MailTemplate[] }>('GET', `/projects/${p.slug}/mail-templates`);

/** Changes the given templates; an empty or null subject or body is the default again. */
export async function writeMailTemplates(user: User, p: Project, templates: unknown) {
  if (!templates || typeof templates !== 'object' || Array.isArray(templates) || !Object.keys(templates).length)
    throw new HttpError(400, 'MAIL_TEMPLATES_REQUIRED');
  // Saving starts the containers it changes: not for a stopped project.
  if (p.status !== 'running') throw new HttpError(409, 'PROJECT_NOT_RUNNING');
  audit(user.id, 'project.mail_templates', p.slug, Object.keys(templates).join(',').slice(0, 300));
  return asJob(p, () =>
    agent<{ templates: MailTemplate[] }>('PUT', `/projects/${p.slug}/mail-templates`, { templates }, 600_000),
  );
}
