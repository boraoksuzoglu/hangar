// Reads what someone typed as an address.

// The same reading of an address as the server's (parseAddress).
const HOST_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const PATH_RE = /^\/(?:[A-Za-z0-9._~-]+\/)+$/;

type AddressError = 'queryInAddress' | 'badHost' | 'badPath';

export function readAddress(
  raw: string,
  suffix: string,
): { host: string; path: string | null; error: AddressError | null } {
  const s = raw.trim().replace(/^https?:\/\//i, '');
  const i = s.indexOf('/');
  let host = (i < 0 ? s : s.slice(0, i)).toLowerCase().replace(/\.$/, '');
  if (host && !host.includes('.') && suffix) host = `${host}.${suffix}`;
  let path: string | null = (i < 0 ? '' : s.slice(i)).replace(/\/+$/, '') || null;
  if (path) path = `${path}/`;
  if (!host) return { host, path, error: null };
  if (/[?#]/.test(s)) return { host, path, error: 'queryInAddress' };
  if (!HOST_RE.test(host)) return { host, path, error: 'badHost' };
  if (path && !PATH_RE.test(path)) return { host, path, error: 'badPath' };
  return { host, path, error: null };
}

// A redirect target as the server will store it (redirects.ts parseUrl).
const URL_RE =
  /^https?:\/\/(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?(?:[/?][A-Za-z0-9._~!*()+,=:@%&?/-]*)?$/;

type UrlError = 'urlChars' | 'urlScheme' | 'badUrl' | 'queryWithKeepPath';

export function readUrl(raw: string, keepPath: boolean): { url: string; error: UrlError | null } {
  let s = raw.trim();
  if (!s) return { url: '', error: null };
  if (/[\s"'`<>{}\\;$#^|]/.test(s)) return { url: s, error: 'urlChars' };
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s)) return { url: s, error: 'urlScheme' };
    s = `https://${s}`;
  }
  const m = /^(https?:\/\/)([^/?]*)(.*)$/i.exec(s)!;
  s = `${m[1].toLowerCase()}${m[2].toLowerCase()}${m[3]}`;
  if (!URL_RE.test(s)) return { url: s, error: 'badUrl' };
  if (keepPath && s.includes('?')) return { url: s, error: 'queryWithKeepPath' };
  return { url: s, error: null };
}
