// Points the addresses of a group at the server that runs it (Cloudflare).
// Done by the guard of that server, so it works without the core. Only
// addresses an admin protected are touched, and only their A/AAAA records.

type Rec = { id: string; type: string; content: string; proxied: boolean; ttl: number };
type Zone = { id: string; name: string };

export type DnsConfig = { api: string; token: string; proxied: boolean };
export type Ips = { v4: string | null; v6: string | null };

// The core knows records it made by this (dns.ts).
export const COMMENT = 'Hangar';

export function dnsClient(c: DnsConfig) {
  let zones: Zone[] | null = null;
  const cf = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${c.api}/client/v4${path}`, {
      method,
      headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await res.json().catch(() => ({}))) as { success?: boolean; result?: T; errors?: { message: string }[] };
    if (!res.ok || j.success === false)
      throw new Error(`Cloudflare: ${j.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`}`);
    return j.result as T;
  };
  const zoneOf = async (domain: string) => {
    if (!zones) {
      const all: Zone[] = [];
      for (let page = 1; page <= 20; page++) {
        const list = await cf<Zone[]>('GET', `/zones?per_page=50&page=${page}`);
        all.push(...list);
        if (list.length < 50) break;
      }
      zones = all;
    }
    return zones
      .filter((z) => domain === z.name || domain.endsWith(`.${z.name}`))
      .sort((a, b) => b.name.length - a.name.length)[0];
  };
  return {
    /**
     * Returns whether something had to be changed. Safe to repeat. `dry`:
     * only finds out whether it could, for the server that stands by.
     */
    async point(domain: string, to: Ips, dry = false): Promise<boolean> {
      if (!to.v4 && !to.v6) throw new Error('the public address of this server is not known');
      const zone = await zoneOf(domain);
      if (!zone) throw new Error(`${domain} is not in a Cloudflare zone this token can change`);
      const base = `/zones/${zone.id}/dns_records`;
      const recs = await cf<Rec[]>('GET', `${base}?name=${encodeURIComponent(domain)}&per_page=100`);
      if (recs.some((r) => r.type === 'CNAME')) throw new Error(`${domain} has a CNAME record`);
      if (dry) return false;
      const proxied = recs.find((r) => r.type === 'A' || r.type === 'AAAA')?.proxied ?? c.proxied;
      let changed = false;
      for (const [type, content] of [
        ['A', to.v4],
        ['AAAA', to.v6],
      ] as const) {
        const [cur, ...more] = recs.filter((r) => r.type === type);
        // Another address left in place would go on sending visitors there.
        for (const r of content ? more : cur ? [cur, ...more] : []) {
          await cf('DELETE', `${base}/${r.id}`);
          changed = true;
        }
        if (!content) continue;
        // 60 s: how long others may remember it. Behind Cloudflare's proxy
        // the lifetime is Cloudflare's own ("1" = automatic).
        const body = { type, name: domain, content, proxied, ttl: proxied ? 1 : 60, comment: COMMENT };
        if (!cur) await cf('POST', base, body);
        else if (cur.content !== content || (!proxied && cur.ttl !== 60)) await cf('PATCH', `${base}/${cur.id}`, body);
        else continue;
        changed = true;
      }
      return changed;
    },
  };
}
