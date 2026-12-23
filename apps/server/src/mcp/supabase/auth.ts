// supabase_* tools for Auth: settings, sign-in providers, rate limits, e-mail templates.

import { type Project } from '../../lib/db.ts';
import * as P from '../../supabase/projects.ts';
import * as smtp from '../../supabase/smtp.ts';
import { HttpError } from '../../lib/errors.ts';
import { type Tool, projectArg, str } from '../tool.ts';
import { running } from './common.ts';

// [name, env key, Auth's default, description]
const RATE_LIMITS: [string, string, number, string][] = [
  ['emails_per_hour', 'RATE_LIMIT_EMAIL_SENT', 30, 'E-mails of the whole project per hour (default 30).'],
  ['signups_and_codes', 'RATE_LIMIT_OTP', 30, 'Sign-ups and requested codes or links, per visitor in 5 minutes.'],
  ['verifications', 'RATE_LIMIT_VERIFY', 30, 'Codes and links tried, per visitor in 5 minutes.'],
  ['token_refreshes', 'RATE_LIMIT_TOKEN_REFRESH', 150, 'Sign-ins and session refreshes, per visitor in 5 minutes.'],
  ['anonymous_signins_per_hour', 'RATE_LIMIT_ANONYMOUS_USERS', 30, 'Anonymous sign-ins, per visitor in an hour.'],
];

const PROVIDERS = ['google', 'github', 'apple', 'azure', 'discord', 'gitlab'];
const bool = (v: unknown) => v === true || v === 'true';

async function authConfig(p: Project) {
  const s = await P.readSettings(p);
  return {
    site_url: s.SITE_URL,
    redirect_urls: String(s.ADDITIONAL_REDIRECT_URLS ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
    signup_enabled: !bool(s.DISABLE_SIGNUP),
    email_signup: bool(s.ENABLE_EMAIL_SIGNUP),
    email_confirmation_required: !bool(s.ENABLE_EMAIL_AUTOCONFIRM),
    anonymous_signins: bool(s.ENABLE_ANONYMOUS_USERS),
    manual_linking: bool(s.ENABLE_MANUAL_LINKING),
    google_skip_nonce_check: bool(s.EXTERNAL_SKIP_NONCE_CHECK),
    // Empty in projects that never set them: Auth's defaults.
    email_otp_expiry_seconds: Number(s.MAILER_OTP_EXP) || 86_400,
    email_otp_length: Number(s.MAILER_OTP_LENGTH) || 6,
    audit_log_in_database: !bool(s.AUDIT_LOG_DISABLE_POSTGRES),
    // null: kept without end.
    audit_log_keep_days: Number(s.HANGAR_AUTH_LOG_DAYS) || null,
    rate_limits: Object.fromEntries(RATE_LIMITS.map(([name, env, def]) => [name, Number(s[env]) || def])),
    jwt_expiry_seconds: Number(s.JWT_EXPIRY) || null,
    smtp: {
      host: s.SMTP_HOST,
      port: s.SMTP_PORT,
      user: s.SMTP_USER,
      sender_email: s.SMTP_ADMIN_EMAIL,
      sender_name: s.SMTP_SENDER_NAME,
      password_set: s.SMTP_PASS === true,
    },
    providers: Object.fromEntries(
      PROVIDERS.map((x) => {
        const K = x.toUpperCase();
        return [
          x,
          {
            enabled: bool(s[`${K}_ENABLED`]),
            client_id: s[`${K}_CLIENT_ID`] || '',
            secret_set: s[`${K}_SECRET`] === true,
            callback_url: `${P.publicUrl(p)}/auth/v1/callback`,
          },
        ];
      }),
    ),
  };
}

function mailTemplatesView(r: { templates: P.MailTemplate[] }, type = '') {
  const list = r.templates.filter((t) => !type || t.type === type);
  if (!list.length) throw new HttpError(400, 'MAIL_TEMPLATE_UNKNOWN', { template: type });
  return {
    // Their own text when not customized; the defaults themselves are left out.
    templates: list.map(({ default_subject: _s, default_body: _b, variables, ...t }) => ({
      ...t,
      variables: variables.map((v) => `{{ .${v} }}`),
    })),
  };
}

export const authTools = (): Tool[] => [
  {
    name: 'supabase_get_auth_config',
    title: 'Get Auth settings',
    description:
      "The project's Auth settings: site URL, allowed redirect URLs, sign-up, e-mail confirmation, anonymous sign-ins, account linking, e-mail code length and lifetime, rate limits, JWT expiry, SMTP and OAuth providers (secrets are only reported as set or not). The e-mails' texts: supabase_get_email_templates.",
    input: { type: 'object', properties: { project: projectArg } },
    read: true,
    limited: 'project',
    run: async (a, ctx) => authConfig(running(a, ctx)),
  },
  {
    name: 'supabase_update_auth_config',
    title: 'Update Auth settings',
    description:
      'Changes Auth settings; only the fields given change. For an app at https://app.example.com set site_url to it and add "https://app.example.com/**" to redirect_urls, or e-mail links and OAuth sign-in will not come back to the app. E-mail confirmation needs working SMTP (use_shared_smtp applies Hangar\'s shared SMTP). To let anonymous users keep their account by linking Google or Apple (linkIdentity), turn on manual_linking and the provider. Auth restarts for a few seconds.',
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        site_url: { type: 'string' },
        redirect_urls: {
          type: 'array',
          items: { type: 'string' },
          description: 'Replaces the list. Wildcards like https://app.example.com/** are allowed.',
        },
        signup_enabled: { type: 'boolean' },
        email_signup: { type: 'boolean' },
        email_confirmation_required: { type: 'boolean' },
        anonymous_signins: { type: 'boolean' },
        manual_linking: {
          type: 'boolean',
          description:
            'Signed-in users, anonymous ones too, may link another sign-in method with linkIdentity() and remove one with unlinkIdentity().',
        },
        google_skip_nonce_check: {
          type: 'boolean',
          description: 'For native Google sign-in on iOS, whose SDK puts its own nonce in the ID token.',
        },
        email_otp_expiry_seconds: {
          type: 'integer',
          description: 'How long e-mail links and codes work (default 86400; 3600 on supabase.com).',
        },
        email_otp_length: { type: 'integer', description: 'Digits of an e-mail code, 6 to 10.' },
        audit_log_in_database: {
          type: 'boolean',
          description: 'Whether Auth also writes its events to auth.audit_log_entries (default true).',
        },
        audit_log_keep_days: {
          type: 'integer',
          description:
            'Hangar deletes events older than this from auth.audit_log_entries once a day (1 to 3650; 0: keep all, the default).',
        },
        jwt_expiry_seconds: { type: 'integer' },
        rate_limits: {
          type: 'object',
          description:
            "Only the ones given change. A visitor is an IP address: requests from an app's own server count as one visitor.",
          properties: Object.fromEntries(
            RATE_LIMITS.map(([name, , , description]) => [name, { type: 'integer', description }]),
          ),
        },
        use_shared_smtp: { type: 'boolean', description: "Apply Hangar's shared SMTP (Hangar settings → E-mail)." },
        smtp: {
          type: 'object',
          properties: {
            host: { type: 'string' },
            port: { type: 'integer' },
            user: { type: 'string' },
            password: { type: 'string' },
            sender_email: { type: 'string' },
            sender_name: { type: 'string' },
          },
        },
        providers: {
          type: 'object',
          description:
            'e.g. {"google": {"enabled": true, "client_id": "…", "secret": "…"}}. Providers: google, github, apple, azure, discord, gitlab. client_id takes several IDs separated by commas (web first, then iOS and Android). Apple needs no secret when only native sign-in (ID tokens) is used. Callback URL to register at the provider: <project url>/auth/v1/callback.',
          additionalProperties: {
            type: 'object',
            properties: { enabled: { type: 'boolean' }, client_id: { type: 'string' }, secret: { type: 'string' } },
          },
        },
      },
    },
    limited: 'project',
    run: async (a, ctx) => {
      const p = running(a, ctx);
      const v: Record<string, unknown> = {};
      if (a.site_url !== undefined) v.SITE_URL = str(a.site_url);
      if (Array.isArray(a.redirect_urls)) v.ADDITIONAL_REDIRECT_URLS = a.redirect_urls.map(String).join(',');
      if (a.signup_enabled !== undefined) v.DISABLE_SIGNUP = !a.signup_enabled;
      if (a.email_signup !== undefined) v.ENABLE_EMAIL_SIGNUP = !!a.email_signup;
      if (a.email_confirmation_required !== undefined) v.ENABLE_EMAIL_AUTOCONFIRM = !a.email_confirmation_required;
      if (a.anonymous_signins !== undefined) v.ENABLE_ANONYMOUS_USERS = !!a.anonymous_signins;
      if (a.manual_linking !== undefined) v.ENABLE_MANUAL_LINKING = !!a.manual_linking;
      if (a.google_skip_nonce_check !== undefined) v.EXTERNAL_SKIP_NONCE_CHECK = !!a.google_skip_nonce_check;
      if (a.email_otp_expiry_seconds !== undefined) v.MAILER_OTP_EXP = Number(a.email_otp_expiry_seconds);
      if (a.email_otp_length !== undefined) v.MAILER_OTP_LENGTH = Number(a.email_otp_length);
      if (a.audit_log_in_database !== undefined) v.AUDIT_LOG_DISABLE_POSTGRES = !a.audit_log_in_database;
      if (a.jwt_expiry_seconds !== undefined) v.JWT_EXPIRY = Number(a.jwt_expiry_seconds);
      if (a.audit_log_keep_days !== undefined)
        v.HANGAR_AUTH_LOG_DAYS = Number(a.audit_log_keep_days) === 0 ? '' : Number(a.audit_log_keep_days);
      if (a.rate_limits && typeof a.rate_limits === 'object')
        for (const [name, env] of RATE_LIMITS)
          if (a.rate_limits[name] !== undefined) v[env] = Number(a.rate_limits[name]);
      if (a.smtp && typeof a.smtp === 'object') {
        const m = {
          host: 'SMTP_HOST',
          port: 'SMTP_PORT',
          user: 'SMTP_USER',
          password: 'SMTP_PASS',
          sender_email: 'SMTP_ADMIN_EMAIL',
          sender_name: 'SMTP_SENDER_NAME',
        } as const;
        for (const [k, env] of Object.entries(m)) if (a.smtp[k] !== undefined) v[env] = String(a.smtp[k]);
      }
      if (a.providers && typeof a.providers === 'object')
        for (const [name, cfg] of Object.entries(a.providers as Record<string, any>)) {
          if (!PROVIDERS.includes(name)) throw new HttpError(400, 'AUTH_PROVIDER_UNKNOWN', { provider: name });
          const K = name.toUpperCase();
          if (cfg?.enabled !== undefined) v[`${K}_ENABLED`] = !!cfg.enabled;
          if (cfg?.client_id !== undefined) v[`${K}_CLIENT_ID`] = String(cfg.client_id);
          if (cfg?.secret !== undefined) v[`${K}_SECRET`] = String(cfg.secret);
        }
      if (a.use_shared_smtp === true) await smtp.applyToProject(ctx.user, p);
      if (Object.keys(v).length) await P.writeSettings(ctx.user, p, v);
      return authConfig(p);
    },
  },

  {
    name: 'supabase_get_email_templates',
    title: 'Get Auth e-mail templates',
    description:
      "The e-mails Auth sends: subject, HTML body, the variables each one can use and whether it differs from Auth's own text. Sign-in e-mails: confirmation, invite, magic_link, email_change, recovery, reauthentication. Security notices, sent only while enabled: password_changed, email_changed, phone_changed, identity_linked, identity_unlinked, mfa_factor_enrolled, mfa_factor_unenrolled.",
    input: {
      type: 'object',
      properties: { project: projectArg, type: { type: 'string', description: 'Only this e-mail.' } },
    },
    read: true,
    limited: 'project',
    run: async (a, ctx) => mailTemplatesView(await P.readMailTemplates(running(a, ctx)), str(a.type)),
  },
  {
    name: 'supabase_update_email_templates',
    title: 'Update Auth e-mail templates',
    description:
      'Changes the subject and HTML body of the e-mails Auth sends, and turns security notices on or off; only the fields given change. Go template syntax: {{ .ConfirmationURL }} is the link, {{ .Token }} the code to type in, {{ .Data.name }} a field of the user metadata; supabase_get_email_templates lists the variables of each e-mail. A template that does not parse or uses an unknown variable is refused. An empty string puts back the default. E-mails need working SMTP. Auth restarts for a few seconds.',
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        templates: {
          type: 'object',
          description:
            'e.g. {"confirmation": {"subject": "Welcome", "body": "<h2>Your code: {{ .Token }}</h2>"}, "identity_linked": {"enabled": true}}',
          additionalProperties: {
            type: 'object',
            properties: {
              subject: { type: 'string' },
              body: { type: 'string', description: 'HTML, at most 256 KB.' },
              enabled: { type: 'boolean', description: 'Security notices only.' },
            },
          },
        },
      },
      required: ['templates'],
    },
    limited: 'project',
    run: async (a, ctx) => {
      const r = await P.writeMailTemplates(ctx.user, running(a, ctx), a.templates);
      return {
        templates: mailTemplatesView(r).templates.filter((t) => Object.hasOwn(a.templates, t.type)),
      };
    },
  },
];
