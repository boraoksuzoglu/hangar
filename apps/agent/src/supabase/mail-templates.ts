// The Auth e-mails of one project: subject, HTML body and, for the security
// notices, whether they are sent. Auth (GoTrue) takes subjects from its
// environment but reads a body only over HTTP, so the project's own
// "mail-templates" container (compose profile "mail", only while a body is
// customized) serves them on the project's network.
//
//   mail-templates/templates.json   what was saved (the source of the rest)
//   mail-templates/auth.env         Auth's environment, made from it
//   mail-templates/html/<type>.html the bodies, made from it
//
// The address in auth.env carries the body's hash: a changed body recreates
// Auth, which would otherwise keep the old one for ten minutes.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { run, withLock } from '../lib/exec.ts';
import { parseEnv, patchEnv } from './project-env.ts';
import { AgentError, applyEnv, projectDir, readEnvFile } from './projects.ts';

const PROFILE = 'mail';
const SERVICE = 'mail-templates';
const DIR = 'mail-templates';
const MAX_SUBJECT = 300;
const MAX_BODY = 256 * 1024;

type Spec = { security?: true; variables: string[]; subject: string; body: string };

const LINK = ['ConfirmationURL', 'Token', 'TokenHash', 'SiteURL', 'RedirectTo', 'Email', 'Data'];

// Auth's own texts (supabase/auth v2.199.0, internal/mailer/templatemailer/
// templatemailer.go, MIT) and the variables it fills in for each e-mail. A
// text equal to the default is not stored: Auth keeps using its own.
export const MAIL_TYPES: Record<string, Spec> = {
  confirmation: {
    variables: LINK,
    subject: 'Confirm your email address',
    body: `<h2>Confirm your email address</h2>

<p>Follow the link below to confirm this email address and finish signing up.</p>
<p><a href="{{ .ConfirmationURL }}">Confirm email address</a></p>
`,
  },
  invite: {
    variables: LINK,
    subject: "You've been invited",
    body: `<h2>You've been invited</h2>

<p>You've been invited to create an account. Follow the link below to accept.</p>
<p><a href="{{ .ConfirmationURL }}">Accept invitation</a></p>`,
  },
  magic_link: {
    variables: LINK,
    subject: 'Your sign-in link',
    body: `<h2>Your sign-in link</h2>

<p>Follow the link below to sign in. This link expires shortly and can only be used once.</p>
<p><a href="{{ .ConfirmationURL }}">Sign in</a></p>`,
  },
  email_change: {
    variables: [...LINK, 'NewEmail', 'SendingTo'],
    subject: 'Confirm your new email address',
    body: `<h2>Confirm your new email address</h2>

<p>Follow the link below to confirm {{ .NewEmail }} as your new email address.</p>
<p><a href="{{ .ConfirmationURL }}">Confirm new email address</a></p>
<p>If you didn't request this change, you can safely ignore this email.</p>`,
  },
  recovery: {
    variables: LINK,
    subject: 'Reset your password',
    body: `<h2>Reset your password</h2>

<p>We received a request to reset your password. Follow the link below to choose a new one.</p>
<p><a href="{{ .ConfirmationURL }}">Reset password</a></p>
<p>If you didn't request this, you can safely ignore this email.</p>`,
  },
  reauthentication: {
    variables: ['Token', 'SiteURL', 'Email', 'Data'],
    subject: '{{ .Token }} is your verification code',
    body: `<h2>Your verification code</h2>

<p>Use the code below to verify your identity. It expires shortly.</p>
<p>{{ .Token }}</p>`,
  },
  password_changed: {
    security: true,
    variables: ['Email', 'SiteURL', 'Data'],
    subject: 'Your password was changed',
    body: `<h2>Your password was changed</h2>

<p>The password for your account was recently changed.</p>
<p>If you didn't make this change, reset your password and contact support immediately.</p>
`,
  },
  email_changed: {
    security: true,
    variables: ['OldEmail', 'Email', 'SiteURL', 'Data'],
    subject: 'Your email address was changed',
    body: `<h2>Your email address was changed</h2>

<p>The email address for your account was changed from {{ .OldEmail }} to {{ .Email }}.</p>
<p>If you didn't make this change, contact support immediately.</p>
`,
  },
  phone_changed: {
    security: true,
    variables: ['OldPhone', 'Phone', 'Email', 'SiteURL', 'Data'],
    subject: 'Your phone number was changed',
    body: `<h2>Your phone number was changed</h2>

<p>The phone number for your account was changed from {{ .OldPhone }} to {{ .Phone }}.</p>
<p>If you didn't make this change, contact support immediately.</p>
`,
  },
  identity_linked: {
    security: true,
    variables: ['Provider', 'Email', 'SiteURL', 'Data'],
    subject: 'A new sign-in method was linked to your account',
    body: `<h2>A new sign-in method was linked</h2>

<p>Your {{ .Provider }} account was linked as a new sign-in method for {{ .Email }}.</p>
<p>If you didn't make this change, contact support immediately.</p>
`,
  },
  identity_unlinked: {
    security: true,
    variables: ['Provider', 'Email', 'SiteURL', 'Data'],
    subject: 'A sign-in method was removed from your account',
    body: `<h2>A sign-in method was removed</h2>

<p>Your {{ .Provider }} account was removed as a sign-in method for {{ .Email }}.</p>
<p>If you didn't make this change, contact support immediately.</p>
`,
  },
  mfa_factor_enrolled: {
    security: true,
    variables: ['FactorType', 'Email', 'SiteURL', 'Data'],
    subject: 'A new verification method was added to your account',
    body: `<h2>A new verification method was added</h2>

<p>Sign-in verification method {{ .FactorType }} was added to your account.</p>
<p>If you didn't make this change, contact support immediately.</p>
`,
  },
  mfa_factor_unenrolled: {
    security: true,
    variables: ['FactorType', 'Email', 'SiteURL', 'Data'],
    subject: 'A verification method was removed from your account',
    body: `<h2>A verification method was removed</h2>

<p>Sign-in verification method {{ .FactorType }} was removed from your account.</p>
<p>If you didn't make this change, contact support immediately.</p>
`,
  },
};

type Saved = { subject?: string; body?: string; enabled?: boolean };
type Store = Record<string, Saved>;

// ---- checking a template ----
// Auth falls back to its own text without telling anyone when a template
// does not parse, and leaves a misspelt variable empty (a link without an
// address). Both are refused when saving instead.

const FUNCTIONS = new Set(
  'and call html index slice js len not or print printf println urlquery eq ne lt le gt ge true false nil'.split(' '),
);
const OPENS = new Set(['if', 'range', 'with']);

export function checkTemplate(type: string, text: string) {
  const allowed = MAIL_TYPES[type].variables;
  const broken = (detail: string) =>
    new AgentError(400, `${type}: ${detail}`, 'MAIL_TEMPLATE_BROKEN', { template: type, detail });
  // Open blocks; inside range and with, "." is another value, so its fields are not checked.
  const blocks: { kind: string; other?: boolean }[] = [];
  const declared = new Set<string>();
  let at = 0;
  for (;;) {
    // A "}}" on its own is plain text (the end of a CSS media query).
    const open = text.indexOf('{{', at);
    if (open === -1) break;
    const comment = /^\{\{(- )?\/\*[\s\S]*?\*\/( -)?\}\}/.exec(text.slice(open));
    if (comment) {
      at = open + comment[0].length;
      continue;
    }
    const m = /^\{\{((?:"(?:[^"\\\n]|\\.)*"|`[^`]*`|(?!\{\{|\}\})[^"`])*)\}\}/.exec(text.slice(open));
    if (!m) throw broken('{{ without }}');
    at = open + m[0].length;
    const inner = m[1]
      .replace(/^-\s/, '')
      .replace(/\s-$/, '')
      .replace(/"(?:[^"\\]|\\.)*"|`[^`]*`/g, '""')
      .trim();
    if (!inner) throw broken('empty {{ }}');
    let words: string[] = inner.match(/\$?[A-Za-z_]\w*(?:\.\w+)*|\$?(?:\.\w+)+|[^\s]/g) ?? [];
    const inOther = blocks.some((b) => b.kind !== 'if');
    if (OPENS.has(words[0])) {
      blocks.push({ kind: words[0] });
      words = words.slice(1);
      if (!words.length) throw broken(`{{ ${inner} }} without a condition`);
    } else if (words[0] === 'end') {
      if (words.length > 1) throw broken(`{{ ${inner} }}`);
      if (!blocks.pop()) throw broken('{{ end }} without a block');
      continue;
    } else if (words[0] === 'else') {
      const block = blocks.at(-1);
      if (!block) throw broken('{{ else }} without a block');
      if (block.other) throw broken('{{ else }} after the last {{ else }}');
      words = words.slice(1);
      if (OPENS.has(words[0])) {
        words = words.slice(1);
        if (!words.length) throw broken(`{{ ${inner} }} without a condition`);
      } else if (words.length) throw broken(`{{ ${inner} }}`);
      else block.other = true;
    }
    if (/:=/.test(inner)) for (const w of words) if (/^\$\w/.test(w)) declared.add(w.split('.')[0]);
    for (const [i, w] of words.entries()) {
      if (words[i - 1] === ')') continue; // a field of a value in brackets
      const field = /^(\$?)\.(\w+)/.exec(w);
      if (field) {
        if ((field[1] || !inOther) && !allowed.includes(field[2]))
          throw new AgentError(400, `${type}: unknown variable .${field[2]}`, 'MAIL_TEMPLATE_UNKNOWN_VARIABLE', {
            template: type,
            variable: `{{ .${field[2]} }}`,
            allowed: allowed.map((v) => `{{ .${v} }}`).join(', '),
          });
      } else if (/^\$\w/.test(w)) {
        if (!declared.has(w.split('.')[0])) throw broken(`${w} is not set`);
      } else if (/^[A-Za-z_]/.test(w) && !FUNCTIONS.has(w))
        // Most often a variable without its dot.
        throw broken(allowed.includes(w) ? `{{ ${w} }} needs a dot: {{ .${w} }}` : `{{ ${inner} }}`);
    }
  }
  if (blocks.length) throw broken(`{{ ${blocks.at(-1)!.kind} }} without {{ end }}`);
}

// ---- what is saved ----

const root = (dir: string) => path.join(dir, DIR);

/** How many of a project's e-mails are customized or switched on. */
export const countMailTemplates = async (dir: string) => Object.keys(await readStore(dir)).length;

async function readStore(dir: string): Promise<Store> {
  let text: string;
  try {
    text = await fs.readFile(path.join(root(dir), 'templates.json'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  return JSON.parse(text) as Store;
}

/** The saved templates with `input` merged in; '' or null puts a text back to the default. */
export function mergeTemplates(cur: Store, input: unknown): Store {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AgentError(400, 'templates: an object');
  const next: Store = structuredClone(cur);
  for (const [type, change] of Object.entries(input as Record<string, unknown>)) {
    const spec = Object.hasOwn(MAIL_TYPES, type) ? MAIL_TYPES[type] : undefined;
    if (!spec) throw new AgentError(400, `unknown template ${type}`, 'MAIL_TEMPLATE_UNKNOWN', { template: type });
    if (!change || typeof change !== 'object') throw new AgentError(400, `${type}: an object`);
    const c = change as Record<string, unknown>;
    const t: Saved = { ...next[type] };
    if (c.subject !== undefined) {
      const v = typeof c.subject === 'string' ? c.subject.trim() : c.subject === null ? '' : null;
      // eslint-disable-next-line no-control-regex
      if (v === null || v.length > MAX_SUBJECT || /[\u0000-\u001f\u007f]/.test(v))
        throw new AgentError(400, `${type}: invalid subject`, 'MAIL_SUBJECT_INVALID', {
          template: type,
          max: MAX_SUBJECT,
        });
      checkTemplate(type, v);
      if (v && v !== spec.subject) t.subject = v;
      else delete t.subject;
    }
    if (c.body !== undefined) {
      const v = typeof c.body === 'string' ? c.body.replace(/\r\n?/g, '\n') : c.body === null ? '' : null;
      if (v === null || Buffer.byteLength(v) > MAX_BODY || v.includes('\0'))
        throw new AgentError(400, `${type}: invalid body`, 'MAIL_BODY_INVALID', {
          template: type,
          maxKb: MAX_BODY / 1024,
        });
      checkTemplate(type, v);
      if (v.trim() && v.trim() !== spec.body.trim()) t.body = v;
      else delete t.body;
    }
    if (c.enabled !== undefined) {
      if (!spec.security || typeof c.enabled !== 'boolean')
        throw new AgentError(
          400,
          `${type}: only security notices can be turned on and off`,
          'MAIL_TEMPLATE_NO_SWITCH',
          {
            template: type,
          },
        );
      if (c.enabled) t.enabled = true;
      else delete t.enabled;
    }
    if (Object.keys(t).length) next[type] = t;
    else delete next[type];
  }
  return next;
}

// ---- what Auth reads ----

// Compose reads the file itself: in double quotes \, " and $ are escaped.
const quoted = (v: string) => `"${v.replace(/[\\"$]/g, '\\$&')}"`;

export function authEnv(store: Store): string {
  const out: string[] = [];
  for (const [type, t] of Object.entries(store)) {
    const spec = MAIL_TYPES[type];
    if (!spec) continue;
    const key = `${type.toUpperCase()}${spec.security ? '_NOTIFICATION' : ''}`;
    if (t.subject) out.push(`GOTRUE_MAILER_SUBJECTS_${key}=${quoted(t.subject)}`);
    if (t.body) {
      const hash = crypto.createHash('sha256').update(t.body).digest('hex').slice(0, 12);
      out.push(`GOTRUE_MAILER_TEMPLATES_${key}=http://${SERVICE}:8080/${type}.html?v=${hash}`);
    }
    if (t.enabled) out.push(`GOTRUE_MAILER_NOTIFICATIONS_${type.toUpperCase()}_ENABLED=true`);
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

export const hasBodies = (store: Store) => Object.values(store).some((t) => t.body);

/** COMPOSE_PROFILES with the file server's profile on or off, the others kept. */
export function mailProfiles(env: Map<string, string>, on: boolean): string {
  const rest = (env.get('COMPOSE_PROFILES') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== PROFILE);
  return [...(on ? [PROFILE] : []), ...rest].join(',');
}

async function install(dir: string, store: Store) {
  const d = root(dir);
  const html = path.join(d, 'html');
  await fs.mkdir(html, { recursive: true });
  // The file server runs as nobody; the project folder above stays 700.
  await fs.chmod(d, 0o755);
  await fs.chmod(html, 0o755);
  const write = async (rel: string, text: string, mode: number) => {
    const file = path.join(d, rel);
    await fs.writeFile(`${file}.tmp`, text, { mode });
    await fs.chmod(`${file}.tmp`, mode);
    await fs.rename(`${file}.tmp`, file);
  };
  await write('html/health.txt', 'ok\n', 0o644);
  for (const type of Object.keys(MAIL_TYPES)) {
    const body = store[type]?.body;
    if (body) await write(`html/${type}.html`, body, 0o644);
    else await fs.rm(path.join(html, `${type}.html`), { force: true });
  }
  await write('auth.env', authEnv(store), 0o600);
  await write('templates.json', `${JSON.stringify(store, null, 2)}\n`, 0o600);
}

/**
 * Makes auth.env, the bodies and the profile again from templates.json: for a
 * project put together from another one's files (copy, restore). Containers
 * are not touched. Returns how many e-mails are customized.
 */
export async function syncMailTemplates(dir: string): Promise<number> {
  const store = await readStore(dir);
  const count = Object.keys(store).length;
  const file = path.join(dir, '.env');
  const text = await fs.readFile(file, 'utf8');
  const env = parseEnv(text);
  if (count) await install(dir, store);
  const on = (env.get('COMPOSE_PROFILES') ?? '').split(',').includes(PROFILE);
  if (on !== hasBodies(store))
    await fs.writeFile(file, patchEnv(text, { COMPOSE_PROFILES: mailProfiles(env, !on) }), { mode: 0o600 });
  return count;
}

/** Copies the source project's templates into a new project's folder. */
export async function copyMailTemplates(src: string, dst: string): Promise<number> {
  const store = await readStore(src);
  if (Object.keys(store).length) await install(dst, store);
  return syncMailTemplates(dst);
}

// ---- for the core ----

export async function mailTemplates(slug: string) {
  await readEnvFile(slug); // 404 if missing
  return mailTemplateViews(await readStore(projectDir(slug)));
}

export function mailTemplateViews(store: Store) {
  return {
    templates: Object.entries(MAIL_TYPES).map(([type, spec]) => {
      const t = store[type] ?? {};
      return {
        type,
        security: !!spec.security,
        ...(spec.security ? { enabled: !!t.enabled } : {}),
        customized: !!(t.subject || t.body),
        subject: t.subject ?? spec.subject,
        body: t.body ?? spec.body,
        default_subject: spec.subject,
        default_body: spec.body,
        variables: spec.variables,
      };
    }),
  };
}

export async function writeMailTemplates(slug: string, input: unknown) {
  const dir = projectDir(slug);
  await readEnvFile(slug);
  return withLock(slug, async () => {
    const before = await readStore(dir);
    const next = mergeTemplates(before, input);
    const env = parseEnv(await readEnvFile(slug));
    try {
      await install(dir, next);
      await applyEnv(slug, { COMPOSE_PROFILES: mailProfiles(env, hasBodies(next)) }, () => install(dir, before));
    } catch (e) {
      // Also when it failed before any container was touched (a full disk).
      await install(dir, before);
      throw e;
    }
    if (!hasBodies(next))
      await run('docker', ['compose', '--profile', PROFILE, 'rm', '-sf', SERVICE], { cwd: dir, timeoutMs: 120_000 });
    return mailTemplates(slug);
  });
}
