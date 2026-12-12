// i18n-pending: components — strings here are not translated yet; translate them, then delete this line.
// Live DNS check under every address field: does the name point at this
// server, and if not, exactly what to add (or let Cloudflare do it).

import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from './api.ts';
import { useAppState } from './App.tsx';

export type DnsCheck = {
  domain: string;
  state: 'ok' | 'proxied' | 'wrong' | 'missing' | 'auto';
  message: string;
  found: string[];
  ips: { v4: string | null; v6: string | null };
  zone: string;
  name: string;
  cloudflare: { zone: string; dashboard: string } | null;
  managed: boolean;
};

const DOMAIN_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// What the field will really be: "app" -> app.<suffix>, empty -> suggestion.
export function fullDomain(input: string, suffix: string, suggested = '') {
  const d = input.trim().toLowerCase().replace(/\.$/, '');
  if (!d) return suggested;
  return d.includes('.') || !suffix ? d : `${d}.${suffix}`;
}

function Copy({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="rounded-code border border-line bg-code px-2 py-0.5 font-mono text-xs hover:border-[var(--line-strong)]"
      title="Kopyala"
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      {done ? 'kopyalandı' : value}
    </button>
  );
}

export function DomainCheck({ domain, server = '' }: { domain: string; server?: string }) {
  const { state } = useAppState();
  const [r, setR] = useState<DnsCheck | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const valid = DOMAIN_RE.test(domain);

  useEffect(() => {
    setR(null);
    if (!valid) return;
    let alive = true;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const x = await api<DnsCheck>(
          `/dns/check?domain=${encodeURIComponent(domain)}${server ? `&server=${encodeURIComponent(server)}` : ''}`,
        );
        if (alive) setR(x);
      } catch {
        if (alive) setR(null);
      } finally {
        if (alive) setLoading(false);
      }
    }, 600);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [domain, server, valid, tick]);

  if (!valid) return null;
  if (loading && !r) return <div className="text-xs text-muted">DNS kontrol ediliyor…</div>;
  if (!r) return null;

  if (r.state === 'ok')
    return <div className="text-xs text-[var(--accent-text)]">✓ DNS hazır: {r.message} Sertifika otomatik alınır.</div>;
  if (r.state === 'auto') return <div className="text-xs text-[var(--accent-text)]">✓ {r.message}</div>;

  const isAdmin = state.user?.role === 'admin';
  const dash = r.cloudflare?.dashboard ?? `https://dash.cloudflare.com/?to=/:account/${r.zone}/dns/records`;
  return (
    <div className="space-y-2 rounded-inner border border-[var(--warn)]/25 bg-[var(--warn)]/[0.07] p-3 text-xs">
      <div className="text-[var(--warn-text)]">
        {r.state === 'proxied' ? '◐' : '⚠'} {r.message}
      </div>
      {r.state !== 'proxied' && (
        <>
          <div className="text-muted">
            <b>{r.zone}</b> için DNS sağlayıcına şu kaydı ekle. Kayıt yayılınca sertifika otomatik alınır; beklemeden
            devam edebilirsin.
          </div>
          <table className="w-full">
            <thead className="text-muted">
              <tr>
                <th className="py-1 text-left font-normal">Tür</th>
                <th className="py-1 text-left font-normal">Ad</th>
                <th className="py-1 text-left font-normal">Değer</th>
              </tr>
            </thead>
            <tbody>
              {r.ips.v4 && (
                <tr>
                  <td className="py-1">A</td>
                  <td className="py-1">
                    <Copy value={r.name} />
                  </td>
                  <td className="py-1">
                    <Copy value={r.ips.v4} />
                  </td>
                </tr>
              )}
              {r.ips.v6 && (
                <tr>
                  <td className="py-1">AAAA</td>
                  <td className="py-1">
                    <Copy value={r.name} />
                  </td>
                  <td className="py-1">
                    <Copy value={r.ips.v6} />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {r.state === 'wrong' && (
            <div className="text-muted">
              Mevcut kaydı ({r.found.join(', ')}) bu değerle değiştir ya da başka bir alan adı seç.
            </div>
          )}
        </>
      )}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <a
          href={dash}
          target="_blank"
          rel="noreferrer"
          className="rounded-control-sm border border-line px-3 py-1 hover:border-[var(--line-strong)]"
        >
          Cloudflare DNS'i aç ↗
        </a>
        {isAdmin && !r.managed && (
          <Link
            to="/domains/dns"
            className="rounded-control-sm border border-line px-3 py-1 hover:border-[var(--line-strong)]"
          >
            DNS kayıtlarını otomatikleştir
          </Link>
        )}
        <button type="button" onClick={() => setTick((t) => t + 1)} className="text-muted underline">
          {loading ? 'kontrol ediliyor…' : 'Tekrar kontrol et'}
        </button>
      </div>
    </div>
  );
}
