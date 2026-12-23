// Live DNS check under every address field: does the name point at this
// server, and if not, exactly what to add (or let Cloudflare do it).

import { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api } from '../lib/api.ts';
import { useAppState } from '../lib/app-state.ts';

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
  const { t } = useTranslation('common');
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="rounded-code border border-line bg-code px-2 py-0.5 font-mono text-xs hover:border-[var(--line-strong)]"
      title={t('actions.copy')}
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      {done ? t('actions.copied') : value}
    </button>
  );
}

// The server's explanation (r.message) is shown as it is sent.
export function DomainCheck({ domain, server = '' }: { domain: string; server?: string }) {
  const { t } = useTranslation(['components', 'common']);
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
    const timer = setTimeout(async () => {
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
      clearTimeout(timer);
    };
  }, [domain, server, valid, tick]);

  if (!valid) return null;
  if (loading && !r) return <div className="text-xs text-muted">{t('domainCheck.checking')}</div>;
  if (!r) return null;

  if (r.state === 'ok')
    return <div className="text-xs text-[var(--accent-text)]">✓ {t('domainCheck.ready', { message: r.message })}</div>;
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
            <Trans t={t} i18nKey="domainCheck.addRecord" values={{ zone: r.zone }} components={{ b: <b /> }} />
          </div>
          <table className="w-full">
            <thead className="text-muted">
              <tr>
                <th className="py-1 text-left font-normal">{t('common:fields.type')}</th>
                <th className="py-1 text-left font-normal">{t('common:fields.name')}</th>
                <th className="py-1 text-left font-normal">{t('fields.value')}</th>
              </tr>
            </thead>
            <tbody>
              {r.ips.v4 && (
                <tr>
                  {/* i18n-ignore-next-line */}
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
                  {/* i18n-ignore-next-line */}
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
            <div className="text-muted">{t('domainCheck.replace', { found: r.found.join(', ') })}</div>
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
          {t('domainCheck.openCloudflare')}
        </a>
        {isAdmin && !r.managed && (
          <Link
            to="/domains/dns"
            className="rounded-control-sm border border-line px-3 py-1 hover:border-[var(--line-strong)]"
          >
            {t('domainCheck.automate')}
          </Link>
        )}
        <button type="button" onClick={() => setTick((n) => n + 1)} className="text-muted underline">
          {loading ? t('domainCheck.rechecking') : t('domainCheck.recheck')}
        </button>
      </div>
    </div>
  );
}
