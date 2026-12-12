export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Sensitive actions answer 403 {code: 'reauth'}: the shell shows the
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
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? 'GET',
    headers: { 'content-type': 'application/json', 'x-hangar': '1' },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    credentials: 'same-origin',
  });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (!res.ok) {
    if (res.status === 403 && data?.code === 'reauth' && reauthHandler && !retried) {
      if (await reauthHandler()) return api<T>(path, opts, true);
    }
    if (res.status === 403 && data?.code === '2fa_setup') window.dispatchEvent(new Event('hangar:unauthorized'));
    if (
      res.status === 401 &&
      !path.startsWith('/login') &&
      !path.startsWith('/setup') &&
      !path.startsWith('/invites')
    ) {
      window.dispatchEvent(new Event('hangar:unauthorized'));
    }
    throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`);
  }
  return data as T;
}

export type User = { id: number; email: string; role: 'admin' | 'member' };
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
};
export type Project = {
  server?: number | null;
  serverName?: string | null;
  slug: string;
  name: string;
  domain: string | null;
  url: string;
  status: string;
  statusMessage: string;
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

// File sizes: small backups would round to "0 MB".
export const fmtBytes = (b: number | null | undefined) =>
  b == null
    ? '—'
    : b < 1024 ** 2
      ? `${Math.max(1, Math.round(b / 1024))} KB`
      : b < 1024 ** 3
        ? `${(b / 1024 ** 2).toFixed(1)} MB`
        : `${(b / 1024 ** 3).toFixed(2)} GB`;

export const fmtMem = (b: number | null | undefined) =>
  b == null ? '—' : b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(2)} GB` : `${Math.round(b / 1024 ** 2)} MB`;
