// Which .env keys the core may read or change, and which services must be
// recreated after a change.

export const OAUTH_PROVIDERS = ['GOOGLE', 'GITHUB', 'APPLE', 'AZURE', 'DISCORD', 'GITLAB'] as const;

const oauthKeys = OAUTH_PROVIDERS.flatMap((p) => [`${p}_ENABLED`, `${p}_CLIENT_ID`, `${p}_SECRET`]);

// Settings the panel form may change.
export const WRITABLE_KEYS = new Set<string>([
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
  'PGRST_DB_SCHEMAS',
  'PGRST_DB_MAX_ROWS',
  ...oauthKeys,
]);

// Values the core may read: the settings above plus the client-facing keys
// (shown in the panel and used by the MCP). Never the JWT secret, the
// Postgres password or the other internal secrets.
export const READABLE_KEYS = new Set<string>([
  ...WRITABLE_KEYS,
  'ANON_KEY',
  'SERVICE_ROLE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_SECRET_KEY',
  'DASHBOARD_USERNAME',
  'DASHBOARD_PASSWORD',
  'SUPABASE_PUBLIC_URL',
  'API_EXTERNAL_URL',
  'HANGAR_GW_PORT',
  'HANGAR_SLUG',
]);

export function validateSetting(key: string, value: string): string | null {
  if (/[\r\n']/.test(value)) return `${key}: must be one line without single quotes`;
  if (value.length > 4000) return `${key}: too long`;
  if (
    /_ENABLED$|^DISABLE_SIGNUP$|^ENABLE_|^EXTERNAL_SKIP_NONCE_CHECK$|^AUDIT_LOG_DISABLE_/.test(key) &&
    !/^(true|false)$/.test(value)
  )
    return `${key}: must be true or false`;
  if (/^(JWT_EXPIRY|SMTP_PORT|PGRST_DB_MAX_ROWS|MAILER_OTP_EXP)$/.test(key) && value !== '' && !/^\d{1,9}$/.test(value))
    return `${key}: must be a number`;
  // 0 would block everyone; empty is Auth's default.
  if (key.startsWith('RATE_LIMIT_') && value !== '' && !/^[1-9]\d{0,6}$/.test(value))
    return `${key}: must be a number from 1 to 9999999`;
  if (key === 'HANGAR_AUTH_LOG_DAYS' && value !== '' && !(/^[1-9]\d{0,3}$/.test(value) && Number(value) <= 3650))
    return `${key}: must be a number of days from 1 to 3650`;
  // Auth would quietly use 6 for anything else.
  if (key === 'MAILER_OTP_LENGTH' && value !== '' && !/^([6-9]|10)$/.test(value)) return `${key}: must be 6 to 10`;
  if (key === 'SITE_URL' && value && !/^https?:\/\/\S+$/.test(value)) return 'SITE_URL: must be an http(s) URL';
  return null;
}
