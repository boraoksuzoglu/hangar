// The addresses of one resource, on its own page.

import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api } from '../../lib/api.ts';
import { useAppState } from '../../lib/app-state.ts';
import { CopyField, EmptyState, SettingsSection, usePoll } from '../../components/ui/index.ts';
import { type Kind, type HostGroup, domainsLink } from './model.ts';
import { RowSentence } from './AddressRow.tsx';

// ---------------- on resource pages ----------------

/**
 * A resource's addresses on its main page: each address (a link), what it
 * does when it is not the main one, and its certificate state. Managed on
 * the Domains page.
 */
export function AddressesSection({
  kind,
  slug,
  id,
  hideEmpty = false,
  localAddress = null,
  localAddresses = null,
  serverName = null,
}: {
  kind: Kind;
  slug: string;
  id?: string;
  hideEmpty?: boolean;
  /** Proxy mode none: where the resource listens (127.0.0.1:<port>), shown for the user's own proxy. */
  localAddress?: string | null;
  /** An app: the two addresses its deploys alternate between. */
  localAddresses?: string[] | null;
  /** The joined server it runs on (null: the main one). */
  serverName?: string | null;
}) {
  const { t } = useTranslation('domains');
  const { state } = useAppState();
  // Proxy mode none: Hangar writes no proxy config and gets no certificates; the user's proxy does both.
  const own = state.proxyMode === 'none';
  const local = own && (localAddress || localAddresses) ? { live: localAddress, both: localAddresses } : null;
  const { data } = usePoll(
    () => api<{ hosts: HostGroup[] }>(`/domains?resource=${kind}:${encodeURIComponent(slug)}`),
    15000,
    [kind, slug],
  );
  if (!data) return null;
  const rows = data.hosts.flatMap((g) => g.rows.map((r) => ({ ...r, tls: g.tls })));
  if (!rows.length && hideEmpty && !local) return null;
  return (
    <SettingsSection
      id={id}
      title={t('section.title')}
      desc={t(own ? `section.descOwn.${kind}` : `section.desc.${kind}`)}
      aside={
        <Link
          to={domainsLink(kind, slug)}
          className="text-sm text-muted underline-offset-2 hover:text-strong hover:underline"
        >
          {t('section.manage')}
        </Link>
      }
    >
      {local && (
        <div className={`space-y-1.5 ${rows.length ? 'mb-3 border-b border-line pb-4' : 'mb-4'}`}>
          <div className="eyebrow">{t('section.local')}</div>
          {local.live ? (
            <CopyField value={local.live} />
          ) : (
            <p className="text-sm text-muted">{t('section.localNotLive')}</p>
          )}
          <p className="text-xs text-muted">
            {local.both
              ? t(serverName ? 'section.localBothOn' : 'section.localBoth', {
                  a: local.both[0],
                  b: local.both[1],
                  server: serverName,
                })
              : t(serverName ? 'section.localHintOn' : 'section.localHint', { server: serverName })}
          </p>
        </div>
      )}
      {rows.length === 0 ? (
        <EmptyState size="compact" icon="globe" title={t('section.emptyTitle')} description={t('section.emptyDesc')} />
      ) : (
        <ul className="-my-1 divide-y divide-[var(--line)]">
          {rows.map((r) => {
            const tone =
              r.type === 'path' && r.state !== 'ok'
                ? 'var(--warn)'
                : r.tls?.state === 'ok'
                  ? 'var(--ok)'
                  : r.tls?.state === 'error'
                    ? 'var(--bad)'
                    : 'var(--idle)';
            const tlsText = own
              ? t('section.tlsByProxy')
              : r.tls?.state === 'ok'
                ? t('section.certOk')
                : r.tls?.state === 'error'
                  ? t('section.certFailed')
                  : t('section.certPending');
            return (
              <li
                key={`${r.address}:${r.type}`}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm"
                title={r.note ?? r.tls?.message ?? ''}
              >
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: tone }} />
                <a
                  href={`https://${r.address}`}
                  target="_blank"
                  rel="noreferrer"
                  className="min-w-0 truncate font-mono text-[13px] hover:underline"
                >
                  {r.address}
                </a>
                {r.type !== 'main' && r.type !== 'service' && (
                  <span className="min-w-0 truncate text-[13px]">
                    <RowSentence r={r} inResource />
                  </span>
                )}
                <span
                  className={`ml-auto shrink-0 text-xs ${!own && r.tls?.state === 'error' ? 'text-[var(--bad-text)]' : 'text-muted'}`}
                >
                  {tlsText}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </SettingsSection>
  );
}
