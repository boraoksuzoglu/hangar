// Project .env handling: generate a new one from the upstream .env.example,
// read selected values, and patch allowed keys.
//
// Key formats follow upstream docker/utils/generate-keys.sh and
// docker/utils/add-new-auth-keys.sh (supabase/supabase, Apache-2.0).

import crypto from 'node:crypto';
import { SLUG_RE } from '../lib/patterns.ts';

export type EnvOptions = {
  slug: string;
  gwPort: number;
  publicUrl: string;
  siteUrl?: string;
};

export { SLUG_RE };

const hex = (n: number) => crypto.randomBytes(n).toString('hex');
const b64 = (n: number) => crypto.randomBytes(n).toString('base64');
const b64url = (s: string) => Buffer.from(s).toString('base64url');

export function generateSecrets(): Record<string, string> {
  const jwtSecret = b64(30);
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 5 * 365 * 24 * 3600;

  const signHS256 = (payload: object) => {
    const data = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(JSON.stringify(payload))}`;
    return `${data}.${crypto.createHmac('sha256', jwtSecret).update(data).digest('base64url')}`;
  };

  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  const kid = crypto.randomUUID();
  const octKey = { kty: 'oct', k: Buffer.from(jwtSecret).toString('base64url'), alg: 'HS256' };
  const ecPublic = { kty: 'EC', kid, use: 'sig', alg: 'ES256', ext: true, crv: jwk.crv, x: jwk.x, y: jwk.y };
  const jwtKeys = [{ ...ecPublic, key_ops: ['sign', 'verify'], d: jwk.d }, octKey];
  const jwtJwks = { keys: [{ ...ecPublic, key_ops: ['verify'] }, octKey] };

  const signES256 = (payload: object) => {
    const data = `${b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid }))}.${b64url(JSON.stringify(payload))}`;
    const sig = crypto.sign('SHA256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return `${data}.${sig.toString('base64url')}`;
  };

  const opaqueKey = (prefix: string) => {
    const intermediate = prefix + crypto.randomBytes(17).toString('base64url').slice(0, 22);
    const checksum = crypto
      .createHash('sha256')
      .update(`supabase-self-hosted|${intermediate}`)
      .digest('base64url')
      .slice(0, 8);
    return `${intermediate}_${checksum}`;
  };

  return {
    POSTGRES_PASSWORD: hex(16),
    JWT_SECRET: jwtSecret,
    ANON_KEY: signHS256({ role: 'anon', iss: 'supabase', iat, exp }),
    SERVICE_ROLE_KEY: signHS256({ role: 'service_role', iss: 'supabase', iat, exp }),
    SUPABASE_PUBLISHABLE_KEY: opaqueKey('sb_publishable_'),
    SUPABASE_SECRET_KEY: opaqueKey('sb_secret_'),
    JWT_KEYS: JSON.stringify(jwtKeys),
    JWT_JWKS: JSON.stringify(jwtJwks),
    ANON_KEY_ASYMMETRIC: signES256({ role: 'anon', iss: 'supabase', iat, exp }),
    SERVICE_ROLE_KEY_ASYMMETRIC: signES256({ role: 'service_role', iss: 'supabase', iat, exp }),
    DASHBOARD_USERNAME: 'hangar',
    DASHBOARD_PASSWORD: hex(16),
    SECRET_KEY_BASE: b64(48),
    REALTIME_DB_ENC_KEY: hex(8),
    VAULT_ENC_KEY: hex(16),
    PG_META_CRYPTO_KEY: b64(24),
    LOGFLARE_PUBLIC_ACCESS_TOKEN: hex(24),
    LOGFLARE_PRIVATE_ACCESS_TOKEN: hex(24),
    S3_PROTOCOL_ACCESS_KEY_ID: hex(16),
    S3_PROTOCOL_ACCESS_KEY_SECRET: hex(32),
    MINIO_ROOT_PASSWORD: hex(16),
  };
}

export function urlValues(publicUrl: string, siteUrl?: string): Record<string, string> {
  const u = publicUrl.replace(/\/+$/, '');
  return {
    SUPABASE_PUBLIC_URL: u,
    API_EXTERNAL_URL: `${u}/auth/v1`,
    ...(siteUrl !== undefined ? { SITE_URL: siteUrl || u } : {}),
  };
}

/** What an ordinary project is made of; failover adds a file of its own (failover-projects.ts). */
export const COMPOSE_FILES = 'docker-compose.yml:hangar.override.yml';

export function newProjectValues(opts: EnvOptions): Record<string, string> {
  return {
    COMPOSE_FILE: COMPOSE_FILES,
    ...generateSecrets(),
    ...urlValues(opts.publicUrl, opts.siteUrl ?? ''),
    POOLER_TENANT_ID: opts.slug,
    STUDIO_DEFAULT_ORGANIZATION: 'Hangar',
    STUDIO_DEFAULT_PROJECT: opts.slug,
    OPENAI_API_KEY: '',
    // No SMTP yet: confirm e-mail sign-ups automatically. Saving SMTP
    // settings in the panel turns this off.
    ENABLE_EMAIL_AUTOCONFIRM: 'true',
    ENABLE_PHONE_SIGNUP: 'false',
    ENABLE_PHONE_AUTOCONFIRM: 'false',
    FUNCTIONS_MEMORY_LIMIT: '1g',
    API_GW_HTTP_PORT: String(opts.gwPort),
    KONG_HTTP_PORT: String(opts.gwPort),
    HANGAR_SLUG: opts.slug,
    HANGAR_GW_PORT: String(opts.gwPort),
    HANGAR_IMGPROXY_ENABLED: 'false',
    COMPOSE_PROJECT_NAME: `hangar-${opts.slug}`,
  };
}

// Compose's dotenv parser keeps unquoted values as-is (the upstream scripts
// rely on this for the JSON values). Anything with whitespace, '#', '$', a
// backslash or a leading quote goes in single quotes, which are literal.
export function formatValue(v: string): string {
  if (/[\r\n]/.test(v)) throw new Error('values must be single-line');
  if (!/[\s#'$\\]/.test(v) && !v.startsWith('"')) return v;
  if (v.includes("'")) throw new Error("values must not contain a single quote (')");
  return `'${v}'`;
}

export function parseEnv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && ((v[0] === "'" && v.at(-1) === "'") || (v[0] === '"' && v.at(-1) === '"'))) v = v.slice(1, -1);
    out.set(m[1], v);
  }
  return out;
}

// Replace KEY= lines in place; append keys that are not there yet.
export function patchEnv(text: string, values: Record<string, string>): string {
  const lines = text.split('\n');
  const seen = new Set<string>();
  const out = lines.map((line) => {
    const m = /^([A-Z0-9_]+)=/.exec(line);
    if (!m || !(m[1] in values)) return line;
    seen.add(m[1]);
    return `${m[1]}=${formatValue(values[m[1]])}`;
  });
  const extra = Object.keys(values).filter((k) => !seen.has(k));
  if (extra.length) {
    while (out.length && out.at(-1) === '') out.pop();
    for (const k of extra) out.push(`${k}=${formatValue(values[k])}`);
    out.push('');
  }
  return out.join('\n');
}

export function generateEnv(template: string, opts: EnvOptions): string {
  if (!SLUG_RE.test(opts.slug)) throw new Error('invalid slug');
  return patchEnv(template, newProjectValues(opts));
}
