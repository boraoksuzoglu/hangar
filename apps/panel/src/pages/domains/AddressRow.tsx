// One address in the list.

import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { DomainCheck } from '../../components/DomainCheck.tsx';
import { formatDuration } from '../../i18n/format.ts';
import { KindIcon, Menu } from '../../components/ui/index.ts';
import {
  type HostGroup,
  type Issue,
  type Overview,
  type Row,
  type Target,
  targetPath,
  KIND_HUE,
  KIND_ICON,
} from './model.ts';

export function HostCard({
  g,
  issue,
  o,
  many,
  busy,
  onAddPath,
  onEdit,
  onRemove,
  onMain,
}: {
  g: HostGroup;
  issue: Issue | null;
  o: Overview;
  many: boolean;
  busy: string | null;
  onAddPath: () => void;
  onEdit: (r: Row) => void;
  onRemove: (r: Row) => void;
  onMain: (r: Row) => void;
}) {
  const { t } = useTranslation('domains');
  const [open, setOpen] = useState(false);
  const dnsServer = o.servers.find((s) => s.id === (g.server ?? 0))?.dns ?? '';
  const hasRoot = g.rows.some((r) => !r.path);
  const sub = [many ? g.serverName : null, g.pathOnly ? t('host.pathsOnly') : null].filter(Boolean).join(' · ');
  return (
    <div className="glass rounded-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 pt-4 pb-3 sm:px-5">
        <div className="min-w-0 flex-1">
          <a
            href={`https://${g.host}`}
            target="_blank"
            rel="noreferrer"
            className="block truncate font-mono text-[15px] font-medium tracking-tight hover:underline"
            title={g.host}
          >
            {g.host}
          </a>
          {sub && <div className="mt-0.5 text-xs text-muted">{sub}</div>}
        </div>
        <HostStatus g={g} issue={issue} proxyMode={o.proxyMode} open={open} onToggle={() => setOpen((v) => !v)} />
        <Menu
          label={t('host.menu', { name: g.host })}
          items={[
            { label: t('host.open'), href: `https://${g.host}` },
            { label: t('host.addPath'), onClick: onAddPath },
            { label: open ? t('host.hideDns') : t('host.showDns'), onClick: () => setOpen((v) => !v) },
          ]}
        />
      </div>
      {open && (
        <div className="mx-4 mb-3 space-y-2 sm:mx-5">
          {issue && !issue.dns && <p className="text-xs text-muted">{issue.detail ?? t('issue.certSoon')}</p>}
          <DomainCheck domain={g.host} server={dnsServer} />
        </div>
      )}
      <div className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
        {!hasRoot && g.pathOnly && (
          <div className="flex items-baseline gap-x-4 px-4 py-2.5 text-[13px] sm:px-5">
            <span className="w-auto shrink-0 font-mono text-muted sm:w-36">/</span>
            <span className="text-muted">{t('host.emptyRoot')}</span>
          </div>
        )}
        {g.rows.map((r) => (
          <AddressRow
            key={`${r.address}:${r.type}`}
            r={r}
            busy={busy}
            onEdit={() => onEdit(r)}
            onRemove={() => onRemove(r)}
            onMain={() => onMain(r)}
          />
        ))}
      </div>
    </div>
  );
}

function HostStatus({
  g,
  issue,
  proxyMode,
  open,
  onToggle,
}: {
  g: HostGroup;
  issue: Issue | null;
  proxyMode: string;
  open: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation(['domains', 'common']);
  if (!issue) {
    if (proxyMode === 'none' || g.tls?.state !== 'ok') return null;
    return (
      <span
        className="h-2 w-2 shrink-0 rounded-full bg-[var(--ok)] shadow-[0_0_8px_color-mix(in_srgb,var(--ok)_var(--glow-strength),transparent)]"
        title={t('host.httpsReadyTitle', { message: g.tls.message })}
        aria-label={t('host.httpsReady')}
        role="img"
      />
    );
  }
  const color = issue.tone === 'bad' ? 'var(--bad)' : 'var(--warn)';
  return (
    <div className="order-last flex w-full items-center gap-2 sm:order-none sm:w-auto">
      <span
        className="inline-flex items-center gap-1.5 rounded-pill border px-2.5 py-0.5 text-xs"
        style={{ borderColor: `color-mix(in srgb, ${color} 35%, transparent)`, color }}
      >
        <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
        {t(`issue.${issue.label}`)}
      </span>
      <button
        type="button"
        className="text-xs text-muted underline-offset-2 hover:text-strong hover:underline"
        onClick={onToggle}
        aria-expanded={open}
      >
        {open ? t('common:actions.hide') : t('host.howToFix')}
      </button>
    </div>
  );
}

function TargetLink({ t }: { t: Target }) {
  return (
    <Link to={targetPath(t)} className="inline-flex min-w-0 items-center gap-1.5 hover:underline">
      <span className="shrink-0" style={{ color: KIND_HUE[t.kind] }}>
        <KindIcon kind={KIND_ICON[t.kind]} size={14} />
      </span>
      <span className="truncate">{t.name}</span>
    </Link>
  );
}

const Arrow = () => (
  <span aria-hidden className="shrink-0 text-muted">
    ↪
  </span>
);

/** What an address does, as one sentence. */
export function RowSentence({ r, inResource = false }: { r: Row; inResource?: boolean }) {
  const { t } = useTranslation('domains');
  const muted = (s: ReactNode, title?: string) => (
    <span className="text-muted" title={title}>
      {s}
    </span>
  );
  if (r.url)
    return (
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
        <Arrow />
        <a href={r.url} target="_blank" rel="noreferrer" className="min-w-0 truncate hover:underline" title={r.url}>
          {r.url}
        </a>
        {muted(
          [r.permanent ? t('row.permanent') : t('row.temporary'), r.keepPath ? t('row.keepsPath') : null]
            .filter(Boolean)
            .join(' · '),
          r.permanent ? t('row.permanentTitle') : t('row.temporaryTitle'),
        )}
      </span>
    );
  if (r.type === 'redirect')
    return (
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
        <Arrow />
        {r.redirectTo ? (
          <span className="min-w-0 truncate">{t('row.redirectsTo', { host: r.redirectTo })}</span>
        ) : (
          <span className="text-[var(--warn)]">{t('row.noMain')}</span>
        )}
        {!inResource && r.target && muted(<>· {r.target.name}</>)}
      </span>
    );
  const parts: string[] = [];
  if (r.type === 'path' && r.strip) parts.push(t('row.stripped'));
  if (r.type === 'path' && r.timeout && r.timeout !== 60)
    parts.push(t('row.timeout', { duration: formatDuration(r.timeout * 1000) }));
  if (r.type === 'supabase') parts.push(r.primary ? t('row.supabaseMain') : t('row.extra'));
  if (inResource && r.type === 'path' && !parts.length) parts.push(t('row.path'));
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
      {!inResource && r.target && <TargetLink t={r.target} />}
      {parts.length > 0 &&
        muted(
          `${inResource ? '' : '· '}${parts.join(' · ')}`,
          r.type === 'path' && r.strip && r.path
            ? t('row.strippedTitle', { url: `${r.host}${r.path}users` })
            : undefined,
        )}
    </span>
  );
}

function AddressRow({
  r,
  busy,
  onEdit,
  onRemove,
  onMain,
}: {
  r: Row;
  busy: string | null;
  onEdit: () => void;
  onRemove: () => void;
  onMain: () => void;
}) {
  const { t } = useTranslation(['domains', 'common']);
  const problem = r.type === 'path' && r.state && r.state !== 'ok';
  const canMain = (r.type === 'redirect' && !r.url && !!r.redirectTo) || (r.type === 'supabase' && !r.primary);
  const canEdit = r.type === 'path' || r.type === 'redirect' || r.type === 'main';
  const canRemove = r.type !== 'service' && !(r.type === 'supabase' && r.primary);
  const working = busy === `rm:${r.address}` || busy === `main:${r.address}`;
  return (
    <div className={`flex items-start gap-2 px-4 py-2.5 text-sm sm:px-5 ${working ? 'opacity-50' : ''}`}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-4">
        <span className="shrink-0 truncate font-mono text-[13px] text-muted sm:w-36" title={r.address}>
          {r.path ?? '/'}
        </span>
        <div className="min-w-0 flex-1">
          <RowSentence r={r} />
          {(problem || r.note) && (
            <div
              className={`mt-0.5 text-xs ${problem && r.state !== 'app_not_live' ? 'text-[var(--warn)]' : 'text-muted'}`}
            >
              {r.note}
            </div>
          )}
        </div>
      </div>
      {(canEdit || canMain || canRemove) && (
        <Menu
          label={t('host.menu', { name: r.address })}
          disabled={!!busy}
          items={[
            canEdit ? { label: t('common:actions.edit'), onClick: onEdit } : null,
            canMain ? { label: t('list.makeMain'), onClick: onMain } : null,
            { label: t('host.open'), href: `https://${r.address}` },
            canRemove ? { label: t('common:actions.remove'), onClick: onRemove, danger: true } : null,
          ]}
        />
      )}
    </div>
  );
}
