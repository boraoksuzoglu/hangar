import i18n from 'i18next';

/**
 * A failed API call. `code` is the server's stable, machine-readable error
 * code (PROJECT_NOT_FOUND, …) and `params` its values; `message` is the
 * server's English text (older servers: their own text). Show it with
 * errorText(), which translates by code.
 */
export class ApiError extends Error {
  status: number;
  code?: string;
  params?: Record<string, unknown>;
  constructor(status: number, message: string, code?: string, params?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.params = params;
  }
}

/**
 * The text to show for an error, in the user's language: the translation of
 * its code (errors:<CODE>, filled with its params) when there is one, else
 * the server's message.
 *   catch (e) { setError(errorText(e)); }
 */
export function errorText(err: unknown): string {
  if (err instanceof ApiError && err.code) {
    const key = `errors:${err.code}`;
    // A dynamic key: not every server code has a translation (yet).
    if (i18n.exists(key)) return i18n.t(key as 'errors:UNKNOWN', { ...err.params, defaultValue: err.message });
  }
  if (err instanceof Error) return err.message || i18n.t('errors:UNKNOWN');
  if (typeof err === 'string' && err) return err;
  return i18n.t('errors:UNKNOWN');
}

// The server's codes for "verify again" and "set up two-step sign-in first".
const REAUTH = 'REAUTH_REQUIRED';
const TWO_FACTOR_SETUP = 'TWO_FACTOR_SETUP_REQUIRED';

// Sensitive actions answer 403 {code: 'REAUTH_REQUIRED'}: the shell shows the
// verification dialog, then the request is sent once more.
let reauthHandler: (() => Promise<boolean>) | null = null;
export function setReauthHandler(fn: (() => Promise<boolean>) | null) {
  reauthHandler = fn;
}

export async function api<T = any>(
  path: string,
  opts: { method?: string; body?: unknown } = {},
  retried = false,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: opts.method ?? 'GET',
      headers: { 'content-type': 'application/json', 'x-hangar': '1' },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      credentials: 'same-origin',
    });
  } catch (e) {
    // Offline, DNS, the core restarting: no response at all.
    throw new ApiError(0, (e as Error).message, 'NETWORK');
  }
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (!res.ok) {
    if (res.status === 403 && data?.code === REAUTH && reauthHandler && !retried) {
      if (await reauthHandler()) return api<T>(path, opts, true);
    }
    if (res.status === 403 && data?.code === TWO_FACTOR_SETUP) window.dispatchEvent(new Event('hangar:unauthorized'));
    if (
      res.status === 401 &&
      !path.startsWith('/login') &&
      !path.startsWith('/setup') &&
      !path.startsWith('/invites')
    ) {
      window.dispatchEvent(new Event('hangar:unauthorized'));
    }
    // { code, message, params?, error }; `error` is the older name of `message`.
    throw new ApiError(
      res.status,
      data?.message ?? data?.error ?? `HTTP ${res.status}`,
      typeof data?.code === 'string' ? data.code : undefined,
      data?.params && typeof data.params === 'object' ? data.params : undefined,
    );
  }
  return data as T;
}

export type User = {
  id: number;
  email: string;
  role: 'admin' | 'member';
  /** The saved panel language; null: never chosen; absent: a server without the setting. */
  locale?: string | null;
};
export type TwoFactorMethods = { totp: boolean; passkey: boolean; passkeys: number; recovery: number };
export type AppState = {
  needsSetup: boolean;
  user: User | null;
  twoFactor: { methods: TwoFactorMethods; required: boolean; setupRequired: boolean; trustedIp: boolean } | null;
  orgName: string;
  domainSuffix: string;
  proxyMode: string;
  /** Hangar's version (signed in only). */
  version?: string;
  /** Rehearsal mode (a restored copy that does not act on the world yet); signed in only. */
  rehearsal?: { since: string | null } | null;
};
export type Project = {
  server?: number | null;
  serverName?: string | null;
  slug: string;
  name: string;
  domain: string | null;
  url: string;
  /** Where its gateway listens on its server (127.0.0.1:<port>). */
  localAddress?: string;
  status: string;
  statusMessage: string;
  /** 'warn': the status text reports a warning or a failed job. */
  statusTone?: 'warn' | 'info';
  /** The status text is the notice after a primary-domain change. */
  primaryDomainChanged?: boolean;
  busy: boolean;
  ownerEmail: string | null;
  createdAt: string;
  memBytes: number | null;
  containers: number;
  studio: 'running' | 'starting' | 'stopped';
  lastBackupAt?: string | null;
  upgradeAvailable?: boolean;
};
export type Service = { service: string; state: string; health: string; status: string; memBytes: number | null };

// Byte sizes moved to src/i18n/format.ts (locale-aware); these names stay for
// the screens that still import them from here.
export { formatBytes as fmtBytes, formatMem as fmtMem } from '../i18n/format.ts';
