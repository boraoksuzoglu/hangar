// Uptime probes from this server. The panel checks every address from every
// server it has (main + joined) and calls an address down only when none of
// them reaches it; a joined server keeps checking on its own while the main
// server is unreachable (apps/agent/src/watch.ts). The core's own checks use
// this function too (server/uptime.ts).
//
// Monitors are typed in by admins: the address must be public (net-guard.ts:
// checked, pinned, redirects re-checked) unless HANGAR_UPTIME_ALLOW_PRIVATE
// names its host ("true" for any).

import { BlockedUrlError, guardedFetch, parseAllow } from './net-guard.ts';

export type ProbeResult = { ok: boolean; ms: number; code: number | null; error: string };

export const uptimeAllow = () => parseAllow(process.env.HANGAR_UPTIME_ALLOW_PRIVATE);

export function blockedReason(e: BlockedUrlError): string {
  if (e.reason === 'dns') return 'Adres çözümlenemedi (DNS).';
  if (e.reason === 'port') return 'Bu port izlenemez (80, 443 ya da 1024 ve üstü).';
  if (e.reason === 'credentials') return 'Adreste kullanıcı adı ya da şifre olmamalı.';
  if (e.reason === 'invalid' || e.reason === 'scheme') return 'Sadece http(s) adresleri izlenebilir.';
  return 'Yerel ya da özel ağdaki adresler izlenmez (HANGAR_UPTIME_ALLOW_PRIVATE ile izin verilebilir).';
}

export async function probe(input: { url?: unknown; keyword?: unknown }): Promise<ProbeResult> {
  const url = typeof input.url === 'string' ? input.url : '';
  const keyword = typeof input.keyword === 'string' ? input.keyword.slice(0, 100) : '';
  if (!/^https?:\/\/\S+$/.test(url)) return { ok: false, ms: 0, code: null, error: 'invalid url' };
  const t = Date.now();
  try {
    const { res } = await guardedFetch(
      url,
      { headers: { 'user-agent': 'Hangar-Uptime/1' }, timeoutMs: 15_000, maxRedirects: 5, maxBytes: 2_000_000 },
      { allow: uptimeAllow() },
    );
    const ms = Date.now() - t;
    // Supabase health endpoints answer 401 without a key: that is "up".
    const okCode = res.status < 400 || (res.status === 401 && /\/(auth|rest)\/v1\//.test(url));
    let error = okCode ? '' : `HTTP ${res.status}`;
    if (okCode && keyword) {
      const body = await res.text();
      if (!body.includes(keyword)) error = `"${keyword}" sayfada yok`;
    } else await res.body?.cancel().catch(() => {});
    return { ok: !error, ms, code: res.status, error };
  } catch (e) {
    if (e instanceof BlockedUrlError) return { ok: false, ms: Date.now() - t, code: null, error: blockedReason(e) };
    const err = e as Error & { cause?: { code?: string; message?: string } };
    return {
      ok: false,
      ms: Date.now() - t,
      code: null,
      error:
        err.name === 'TimeoutError'
          ? '15 sn içinde cevap yok'
          : (err.cause?.code ?? err.cause?.message ?? err.message).slice(0, 200),
    };
  }
}
