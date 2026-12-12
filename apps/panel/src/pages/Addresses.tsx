// Domains: every address Hangar serves in one list (one card per host),
// adding and changing them, and the DNS automation settings. The server
// decides what an address becomes (apps/server/src/domains.ts); redirects to
// any URL live in apps/server/src/redirects.ts. The server's own texts (the
// message after a change, certificate and DNS states, row notes) are shown
// as they are sent.
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Link, NavLink, Navigate, Route, Routes, useSearchParams } from 'react-router';
import { api, errorText } from '../api.ts';
import { useAppState } from '../App.tsx';
import { DomainCheck } from '../DomainCheck.tsx';
import { formatDuration } from '../i18n/format.ts';
import {
  ask,
  Button,
  CopyField,
  EmptyState,
  ErrorBox,
  Field,
  KIND_COLOR,
  KindIcon,
  LoadGate,
  Menu,
  Modal,
  Notice,
  OptionCards,
  SettingsSection,
  Tabs,
  Toggle,
  tabClass,
  usePoll,
} from '../ui.tsx';
import { DnsSettingsPage } from './DnsSettings.tsx';

type Kind = 'app' | 'project' | 'service';
type AddrType = 'main' | 'redirect' | 'path' | 'supabase' | 'service';
type Target = { kind: Kind; slug: string; name: string; ready?: boolean };
type ProxyState = { state: string; message: string; at: string } | null;
type Row = {
  address: string;
  host: string;
  path: string | null;
  type: AddrType;
  target: Target | null; // null: a redirect to a URL
  primary?: boolean;
  redirectTo?: string | null;
  url?: string;
  permanent?: boolean;
  keepPath?: boolean;
  strip?: boolean;
  timeout?: number;
  state?: string;
  note?: string;
  server: number | null;
};
type HostGroup = {
  host: string;
  server: number | null;
  serverName: string;
  pathOnly: boolean;
  rootOwner: Target | null;
  tls: ProxyState;
  dns: ProxyState;
  check: { state: string; message: string } | null;
  rows: Row[];
};
type TargetItem = {
  slug: string;
  name: string;
  domain: string | null;
  server: number | null;
  serverName: string;
  static?: boolean;
  ready?: boolean;
};
type Overview = {
  hosts: HostGroup[];
  catchAll: { app: string; name: string; domain: string | null; server: number | null; serverName: string }[];
  targets: { apps: TargetItem[]; projects: TargetItem[]; services: TargetItem[] };
  servers: { id: number; name: string; dns: string }[];
  proxyMode: string;
  cloudflare: boolean;
};
type AddResult = {
  address: string;
  host: string;
  action: string;
  message: string;
  server: string | null;
  dnsServer: string;
};

const KIND_ICON: Record<Kind, 'app' | 'supabase' | 'service'> = { app: 'app', project: 'supabase', service: 'service' };
const KIND_HUE: Record<Kind, string> = {
  app: KIND_COLOR.app,
  project: KIND_COLOR.supabase,
  service: KIND_COLOR.service,
};

export const targetPath = (t: Target) =>
  t.kind === 'app'
    ? `/apps/${t.slug}`
    : t.kind === 'project'
      ? `/projects/${t.slug}`
      : t.ready
        ? `/apps/ready/${t.slug}`
        : `/services/${t.slug}`;
export const domainsLink = (kind: Kind, slug: string) => `/domains?resource=${kind}:${encodeURIComponent(slug)}`;

// The same reading of an address as the server's (parseAddress).
const HOST_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const PATH_RE = /^\/(?:[A-Za-z0-9._~-]+\/)+$/;
type AddressError = 'queryInAddress' | 'badHost' | 'badPath';
function readAddress(raw: string, suffix: string): { host: string; path: string | null; error: AddressError | null } {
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
function readUrl(raw: string, keepPath: boolean): { url: string; error: UrlError | null } {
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

export function DomainsPage() {
  const { t } = useTranslation('domains');
  const { state } = useAppState();
  const admin = state.user?.role === 'admin';
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-4xl font-light tracking-tight">{t('page.title')}</h1>
        <p className="text-sm text-muted">{t('page.desc')}</p>
      </div>
      {admin && (
        <Tabs>
          <NavLink end to="/domains" className={tabClass}>
            {t('tabs.addresses')}
          </NavLink>
          <NavLink to="/domains/dns" className={tabClass}>
            {t('tabs.dns')}
          </NavLink>
        </Tabs>
      )}
      <Routes>
        <Route index element={<AddressList />} />
        <Route path="dns" element={admin ? <DnsSettingsPage /> : <Navigate to="/domains" replace />} />
        <Route path="*" element={<Navigate to="/domains" replace />} />
      </Routes>
    </div>
  );
}

// ---------------- status of a host ----------------

// label: an issue.* key. detail: the server's explanation (null: a default text). dns: the DNS check below says it.
type Issue = {
  tone: 'warn' | 'bad';
  label: 'dnsFailed' | 'dnsWrong' | 'certFailed' | 'certPending';
  detail: string | null;
  dns?: boolean;
};

/** One status per host: nothing when all is fine, else the most useful thing to fix. */
function issueOf(g: HostGroup, proxyMode: string): Issue | null {
  const dnsOff = g.check && (g.check.state === 'wrong' || g.check.state === 'missing') ? g.check : null;
  if (g.dns?.state === 'error') return { tone: 'bad', label: 'dnsFailed', detail: g.dns.message };
  if (proxyMode === 'none')
    return dnsOff ? { tone: 'warn', label: 'dnsWrong', detail: dnsOff.message, dns: true } : null;
  if (g.tls?.state === 'ok') return null;
  if (dnsOff)
    return { tone: g.tls?.state === 'error' ? 'bad' : 'warn', label: 'dnsWrong', detail: dnsOff.message, dns: true };
  if (g.tls?.state === 'error') return { tone: 'bad', label: 'certFailed', detail: g.tls.message };
  return { tone: 'warn', label: 'certPending', detail: g.tls?.message || null };
}

const rowProblem = (r: Row) =>
  (r.type === 'path' && !!r.state && r.state !== 'ok') ||
  (r.type === 'redirect' && !r.url && !r.redirectTo) ||
  (!!r.url && !!r.note);
const isRedirect = (r: Row) => r.type === 'redirect';

type Filter = 'all' | 'served' | 'redirects' | 'issues';

// ---------------- the list ----------------

function AddressList() {
  const { t } = useTranslation(['domains', 'common']);
  const { data, error, reload } = usePoll(() => api<Overview>('/domains'), 5000);
  const [params, setParams] = useSearchParams();
  const resource = params.get('resource') ?? '';
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [server, setServer] = useState('');
  const [dialog, setDialog] = useState<{ edit?: Row; prefill?: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const issues = useMemo(() => new Map((data?.hosts ?? []).map((g) => [g.host, issueOf(g, data!.proxyMode)])), [data]);
  const groups = useMemo(() => {
    if (!data) return [];
    const needle = q.trim().toLowerCase();
    const out: HostGroup[] = [];
    for (const g of data.hosts) {
      // A resource filter keeps whole hosts (the root and its paths) where the resource has an address.
      if (resource && !g.rows.some((r) => r.target && `${r.target.kind}:${r.target.slug}` === resource)) continue;
      if (server !== '' && String(g.server ?? 0) !== server) continue;
      const hostHit = !needle || g.host.includes(needle);
      let rows = g.rows.filter(
        (r) =>
          hostHit ||
          r.address.includes(needle) ||
          !!r.target?.name.toLowerCase().includes(needle) ||
          !!r.target?.slug.includes(needle) ||
          !!r.url?.toLowerCase().includes(needle),
      );
      if (filter === 'served') rows = rows.filter((r) => !isRedirect(r));
      if (filter === 'redirects') rows = rows.filter(isRedirect);
      if (filter === 'issues' && !issues.get(g.host)) rows = rows.filter(rowProblem);
      if (rows.length) out.push({ ...g, rows });
    }
    return out;
  }, [data, q, filter, server, resource, issues]);

  if (!data) return <LoadGate error={error} onRetry={reload} variant="rows" card count={4} />;
  const many = data.servers.length > 1;
  const resourceName = resource
    ? (data.hosts.flatMap((g) => g.rows).find((r) => r.target && `${r.target.kind}:${r.target.slug}` === resource)
        ?.target?.name ?? resource.split(':')[1])
    : '';
  const total = data.hosts.reduce((n, g) => n + g.rows.length, 0);
  const issueCount = data.hosts.filter((g) => issues.get(g.host) || g.rows.some(rowProblem)).length;

  const act = async (key: string, fn: () => Promise<{ message: string }>) => {
    setBusy(key);
    setErr(null);
    setNote(null);
    try {
      setNote((await fn()).message);
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const remove = async (r: Row) =>
    (await ask({
      title: t('common:confirm.remove', { name: r.address }),
      body: r.type === 'main' ? t('list.removeMainBody') : undefined,
      confirm: t('common:actions.remove'),
    })) && act(`rm:${r.address}`, () => api(`/domains?address=${encodeURIComponent(r.address)}`, { method: 'DELETE' }));
  const makeMain = async (r: Row) =>
    (await ask({
      title: t('list.makeMainTitle', { address: r.address }),
      body: r.type === 'supabase' ? t('list.makeMainProject') : t('list.makeMainOther'),
      confirm: t('list.makeMain'),
      danger: false,
    })) &&
    act(`main:${r.address}`, () => api('/domains', { method: 'PATCH', body: { address: r.address, makeMain: true } }));
  const filters: { id: Filter; label: ReactNode }[] = [
    { id: 'all', label: t('filters.all') },
    { id: 'served', label: t('filters.served') },
    { id: 'redirects', label: t('filters.redirects') },
    {
      id: 'issues',
      label: (
        <>
          {t('filters.issues')}
          {issueCount > 0 && (
            <span className="ml-1.5 rounded-pill bg-[var(--warn)]/20 px-1.5 text-[11px] text-[var(--warn)]">
              {issueCount}
            </span>
          )}
        </>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="min-w-0 flex-1 sm:max-w-xs"
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t('list.search')}
          aria-label={t('list.searchLabel')}
        />
        <Button variant="primary" className="shrink-0 sm:order-last sm:ml-auto" onClick={() => setDialog({})}>
          {t('list.add')}
        </Button>
        <div className="w-full sm:w-auto">
          <Tabs>
            {filters.map((f) => (
              <button
                key={f.id}
                type="button"
                aria-current={filter === f.id ? 'page' : undefined}
                className={tabClass({ isActive: filter === f.id })}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </Tabs>
        </div>
        {many && (
          <select
            className="w-auto"
            value={server}
            onChange={(e) => setServer(e.target.value)}
            aria-label={t('common:fields.server')}
          >
            <option value="">{t('list.allServers')}</option>
            {data.servers.map((s) => (
              <option key={s.id} value={String(s.id)}>
                {s.name}
              </option>
            ))}
          </select>
        )}
      </div>
      {resource && (
        <div className="flex items-center gap-2 text-sm">
          <span className="text-muted">{t('list.only')}</span>
          <span className="inline-flex items-center gap-1.5 rounded-pill border border-line bg-surface-2 px-3 py-1">
            {resourceName}
            <button
              className="text-muted hover:text-strong"
              aria-label={t('list.clearResource')}
              onClick={() => setParams({}, { replace: true })}
            >
              ✕
            </button>
          </span>
        </div>
      )}
      {data.catchAll.map((c) => (
        <p key={c.app} className="text-xs text-muted">
          <Trans
            t={t}
            i18nKey={many ? 'list.catchAllOn' : 'list.catchAll'}
            values={{ name: c.name, server: c.serverName }}
            components={{
              link: <Link className="text-[var(--text)] underline-offset-2 hover:underline" to={`/apps/${c.app}`} />,
            }}
          />
        </p>
      ))}
      {data.proxyMode === 'none' && <Notice>{t('list.ownProxy')}</Notice>}
      <ErrorBox error={err} />
      {note && <Notice tone="ok">{note}</Notice>}
      {total === 0 ? (
        <EmptyState
          icon="globe"
          title={t('list.emptyTitle')}
          description={t('list.emptyDesc')}
          action={{ label: t('list.add'), onClick: () => setDialog({}) }}
        />
      ) : groups.length === 0 ? (
        <EmptyState
          icon="search"
          title={t('list.noMatchTitle')}
          description={filter === 'issues' ? t('list.noIssues') : t('list.noMatchDesc')}
          secondary={{
            label: t('list.clearFilter'),
            onClick: () => {
              setQ('');
              setFilter('all');
              setServer('');
            },
          }}
        />
      ) : (
        <div className="space-y-3">
          {groups.map((g) => (
            <HostCard
              key={g.host}
              g={g}
              issue={issues.get(g.host) ?? null}
              o={data}
              many={many}
              busy={busy}
              onAddPath={() => setDialog({ prefill: `${g.host}/` })}
              onEdit={(r) => setDialog({ edit: r })}
              onRemove={remove}
              onMain={makeMain}
            />
          ))}
        </div>
      )}
      <Modal
        open={!!dialog}
        onClose={() => (setDialog(null), reload())}
        title={dialog?.edit ? t('list.editTitle') : t('list.addTitle')}
      >
        {dialog && (
          <AddressDialog
            o={data}
            edit={dialog.edit}
            prefill={dialog.prefill}
            onDone={reload}
            onClose={() => (setDialog(null), reload())}
          />
        )}
      </Modal>
    </div>
  );
}

function HostCard({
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
function RowSentence({ r, inResource = false }: { r: Row; inResource?: boolean }) {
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

// ---------------- add / edit ----------------

type Mode = 'show' | 'redirect';
type Pick = { kind: Kind; slug: string } | null;

function AddressDialog({
  o,
  edit,
  prefill,
  onDone,
  onClose,
}: {
  o: Overview;
  edit?: Row;
  prefill?: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(['domains', 'common']);
  const { state } = useAppState();
  const [step, setStep] = useState<1 | 2>(edit ? 2 : 1);
  const [address, setAddress] = useState(edit?.address ?? prefill ?? '');
  const [mode, setMode] = useState<Mode | ''>(edit ? (edit.url ? 'redirect' : 'show') : '');
  const [pick, setPick] = useState<Pick>(edit?.target ? { kind: edit.target.kind, slug: edit.target.slug } : null);
  const [search, setSearch] = useState('');
  const [strip, setStrip] = useState(edit?.strip ?? true);
  const [timeout, setTimeoutS] = useState(String(edit?.timeout ?? 60));
  const [advanced, setAdvanced] = useState(false);
  const [makeMain, setMakeMain] = useState(false);
  const [url, setUrl] = useState(edit?.url ?? '');
  const [permanent, setPermanent] = useState(edit?.permanent ?? true);
  const [keepPath, setKeepPath] = useState<boolean | null>(edit?.url ? !!edit.keepPath : null);
  const [server, setServer] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<(AddResult & { newHost: boolean }) | null>(null);

  const a = readAddress(address, state.domainSuffix);
  const isPath = !!a.path;
  const text = `${a.host}${a.path ? a.path.replace(/\/$/, '') : ''}`;
  const group = o.hosts.find((g) => g.host === a.host);
  const root = group?.rows.find((r) => !r.path);
  const exists = !edit && group?.rows.some((r) => r.address === `${a.host}${a.path ?? ''}`);
  const many = o.servers.length > 1;
  const keep = keepPath ?? !isPath;
  const u = readUrl(url, keep);

  const all = [
    ...o.targets.apps.map((t) => ({ ...t, kind: 'app' as Kind })),
    ...o.targets.services.map((t) => ({ ...t, kind: 'service' as Kind })),
    ...o.targets.projects.map((t) => ({ ...t, kind: 'project' as Kind })),
  ];
  const target = pick ? all.find((x) => x.kind === pick.kind && x.slug === pick.slug) : undefined;
  const unusable = (x: (typeof all)[number]) =>
    isPath ? (x.kind !== 'app' ? t('dialog.wholeOnly') : x.static ? t('dialog.staticNoPath') : null) : null;
  const needle = search.trim().toLowerCase();
  const shown = all.filter(
    (x) =>
      !needle || x.name.toLowerCase().includes(needle) || x.slug.includes(needle) || (x.domain ?? '').includes(needle),
  );

  // What will happen, in one line (the server decides the same way).
  let summary: ReactNode = null;
  let blocked: string | null = null;
  if (a.host && !a.error && mode === 'redirect') {
    if (isPath && root && (root.type === 'supabase' || root.type === 'service'))
      blocked = t(root.type === 'supabase' ? 'blocked.redirectOnProject' : 'blocked.redirectOnService', {
        host: a.host,
      });
    if (u.url && !u.error)
      summary = t(
        permanent
          ? keep
            ? 'summary.permanentKeep'
            : 'summary.permanent'
          : keep
            ? 'summary.temporaryKeep'
            : 'summary.temporary',
        { from: text, to: u.url },
      );
  } else if (a.host && !a.error && mode === 'show' && target) {
    if (isPath) {
      if (target.kind !== 'app') blocked = t('blocked.pathNotApp');
      else if (target.static) blocked = t('blocked.staticPath');
      else if (root && !(root.type === 'main' && root.target?.kind === 'app') && !(edit && edit.type === 'path'))
        blocked = t(root.url || root.type === 'redirect' ? 'blocked.pathOnRedirect' : 'blocked.pathOnResource', {
          host: a.host,
        });
      summary = (
        <>
          {text} → {target.name}
          {strip ? ` (${a.path}users → /users)` : ''}
        </>
      );
    } else if (!target.domain || target.domain === a.host)
      summary = t('summary.becomesMain', { from: text, name: target.name });
    else if (target.kind === 'project')
      summary = makeMain
        ? t('summary.projectMain', { from: text, name: target.name, domain: target.domain })
        : t('summary.projectExtra', { from: text, name: target.name });
    else
      summary = makeMain
        ? t('summary.appMain', { from: text, name: target.name, domain: target.domain })
        : t('summary.redirectsTo', { from: text, domain: target.domain });
  }

  const changed =
    !edit ||
    (mode === 'redirect'
      ? !edit.url || u.url !== edit.url || permanent !== edit.permanent || keep !== edit.keepPath
      : !!edit.url ||
        pick?.slug !== edit.target?.slug ||
        pick?.kind !== edit.target?.kind ||
        (edit.type === 'path' && (strip !== edit.strip || Number(timeout) !== edit.timeout)));
  const ready =
    !!a.host &&
    !a.error &&
    !blocked &&
    changed &&
    (mode === 'redirect' ? !!u.url && !u.error : mode === 'show' ? !!target && !unusable(target) : false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setErr(null);
    try {
      const addr = edit ? edit.address : address;
      const body =
        mode === 'redirect'
          ? {
              address: addr,
              type: 'redirect',
              url: u.url,
              permanent,
              keepPath: keep,
              ...(server ? { server: Number(server) } : {}),
            }
          : {
              address: addr,
              type: pick!.kind,
              slug: pick!.slug,
              ...(isPath ? { stripPrefix: strip, timeoutS: Number(timeout) || 60 } : {}),
              ...(makeMain ? { makeMain: true } : {}),
            };
      if (edit) {
        // In place where it can be: a redirect's target, a path's app and settings.
        const patch =
          mode === 'redirect' && edit.url
            ? { address: edit.address, url: u.url, permanent, keepPath: keep }
            : mode === 'show' && edit.type === 'path'
              ? { address: edit.address, slug: pick!.slug, stripPrefix: strip, timeoutS: Number(timeout) || 60 }
              : body;
        const r = await api<{ message: string }>('/domains', { method: 'PATCH', body: patch });
        setDone({
          address: edit.address,
          host: edit.host,
          action: 'edit',
          message: r.message,
          server: null,
          dnsServer: '',
          newHost: false,
        });
      } else setDone({ ...(await api<AddResult>('/domains', { method: 'POST', body })), newHost: !group });
      onDone();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };

  if (done) return <AddedView r={done} o={o} onClose={onClose} />;

  if (step === 1)
    return (
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (a.host && !a.error && !exists) setStep(2);
        }}
      >
        <StepHead n={1} title={t('common:fields.address')} />
        <Field label={t('common:fields.address')} hint={t('dialog.addressHint')}>
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={t('dialog.addressPlaceholder')}
            autoFocus
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            inputMode="url"
          />
        </Field>
        {address.trim() && (
          <div className="space-y-1 text-[13px]">
            {a.error ? (
              <div className="text-[var(--warn)]">{t(`validate.${a.error}`)}</div>
            ) : (
              a.host && (
                <>
                  <div>
                    <Trans
                      t={t}
                      i18nKey={a.path ? 'dialog.pathOf' : 'dialog.whole'}
                      values={{ host: a.host, path: a.path?.replace(/\/$/, '') }}
                      components={{ mono: <span className="font-mono" /> }}
                    />
                  </div>
                  <div className="text-xs text-muted">
                    {exists
                      ? t('dialog.exists')
                      : group
                        ? root
                          ? root.url || !root.target
                            ? t('dialog.rootRedirect', { host: a.host })
                            : t('dialog.rootTarget', { host: a.host, name: root.target.name })
                          : t('dialog.pathsOnly', { host: a.host })
                        : t('dialog.newHost', { host: a.host })}
                  </div>
                </>
              )
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button variant="primary" type="submit" disabled={!a.host || !!a.error || !!exists}>
            {t('dialog.continue')}
          </Button>
        </div>
      </form>
    );

  return (
    <form className="space-y-4" onSubmit={submit}>
      <div className="flex items-baseline justify-between gap-3">
        <div className="min-w-0">
          {!edit && <StepHead n={2} title={t('dialog.what')} />}
          <div className="mt-1 truncate font-mono text-[13px] text-muted" title={text}>
            {text}
          </div>
        </div>
        {!edit && (
          <button
            type="button"
            className="shrink-0 text-xs text-muted underline-offset-2 hover:text-strong hover:underline"
            onClick={() => setStep(1)}
          >
            {t('dialog.change')}
          </button>
        )}
      </div>
      <OptionCards
        label={t('dialog.what')}
        columns={2}
        value={mode}
        onChange={(v) => {
          setMode(v);
          setErr(null);
        }}
        options={[
          {
            id: 'show',
            label: t('dialog.show'),
            hint: t('dialog.showHint'),
          },
          {
            id: 'redirect',
            label: t('dialog.redirect'),
            hint: t('dialog.redirectHint'),
          },
        ]}
      />

      {mode === 'show' && (
        <div className="space-y-3">
          {all.length > 6 && (
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('dialog.search')}
              aria-label={t('dialog.searchLabel')}
            />
          )}
          <div
            role="radiogroup"
            aria-label={t('dialog.resource')}
            className="max-h-60 space-y-0.5 overflow-y-auto rounded-inner border border-line p-1"
          >
            {shown.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-muted">
                {all.length ? t('dialog.noMatch') : t('dialog.noResources')}
              </div>
            )}
            {shown.map((x) => {
              const why = unusable(x);
              const on = pick?.kind === x.kind && pick.slug === x.slug;
              return (
                <button
                  key={`${x.kind}:${x.slug}`}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={!!why}
                  onClick={() => {
                    setPick({ kind: x.kind, slug: x.slug });
                    setMakeMain(false);
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-row px-2.5 py-2 text-left text-sm transition disabled:cursor-not-allowed disabled:opacity-40 ${on ? 'bg-[var(--accent)]/10 ring-1 ring-[var(--focus-ring)]' : 'hover:bg-surface-2'}`}
                >
                  <span className="shrink-0" style={{ color: KIND_HUE[x.kind] }}>
                    <KindIcon kind={KIND_ICON[x.kind]} size={15} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{x.name}</span>
                    <span className="block truncate text-xs text-muted">
                      {why ?? x.domain ?? t('dialog.noAddress')}
                      {many ? ` · ${x.serverName}` : ''}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          {isPath && <p className="text-xs text-muted">{t('dialog.pathNote')}</p>}
          {!isPath && target?.domain && target.domain !== a.host && !edit && (
            <Toggle
              checked={makeMain}
              onChange={setMakeMain}
              label={t('dialog.makeMain')}
              hint={
                target.kind === 'project'
                  ? t('dialog.makeMainProject', { domain: target.domain })
                  : t('dialog.makeMainOther', { domain: target.domain })
              }
            />
          )}
          {isPath && (
            <div className="space-y-3">
              <Toggle
                checked={strip}
                onChange={setStrip}
                label={t('dialog.strip')}
                hint={t('dialog.stripHint', {
                  from: `${a.host}${a.path}users`,
                  to: strip ? '/users' : `${a.path}users`,
                })}
              />
              <button
                type="button"
                className="text-xs text-muted underline-offset-2 hover:text-strong hover:underline"
                onClick={() => setAdvanced((v) => !v)}
                aria-expanded={advanced}
              >
                {advanced ? '▾' : '▸'} {t('common:fields.advanced')}
              </button>
              {advanced && (
                <Field label={t('dialog.timeout')} hint={t('dialog.timeoutHint')}>
                  <input
                    value={timeout}
                    onChange={(e) => setTimeoutS(e.target.value.replace(/\D/g, ''))}
                    inputMode="numeric"
                    className="w-32"
                  />
                </Field>
              )}
            </div>
          )}
        </div>
      )}

      {mode === 'redirect' && (
        <div className="space-y-3">
          <Field label={t('dialog.target')}>
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              inputMode="url"
              autoFocus={!edit}
            />
          </Field>
          {u.error && url.trim() && (
            <div className="-mt-1.5 text-xs text-[var(--warn)]">{t(`validate.${u.error}`)}</div>
          )}
          <OptionCards
            label={t('dialog.redirectType')}
            columns={2}
            compact
            value={permanent ? '301' : '302'}
            onChange={(v) => setPermanent(v === '301')}
            options={[
              { id: '301', label: t('dialog.permanent'), tag: '301', hint: t('dialog.permanentHint') },
              { id: '302', label: t('dialog.temporary'), tag: '302', hint: t('dialog.temporaryHint') },
            ]}
          />
          <Toggle
            checked={keep}
            onChange={setKeepPath}
            label={t('dialog.keepPath')}
            hint={`${a.host}${a.path ?? '/'}a?x=1 → ${keep ? `${(u.url && !u.error ? u.url : 'https://example.com').replace(/\/+$/, '')}/a?x=1` : u.url && !u.error ? u.url : 'https://example.com'}`}
          />
          {many && !group && !edit && (
            <Field label={t('common:fields.server')} hint={t('dialog.serverHint')}>
              <select value={server} onChange={(e) => setServer(e.target.value)}>
                {o.servers.map((s) => (
                  <option key={s.id} value={s.id ? String(s.id) : ''}>
                    {s.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
      )}

      {blocked && <Notice tone="warn">{blocked}</Notice>}
      {/* Proxy mode none: nothing serves what is saved here until the user's own proxy does. */}
      {o.proxyMode === 'none' && mode && !blocked && (
        <Notice>
          {t(mode === 'redirect' ? 'dialog.ownProxyRedirect' : isPath ? 'dialog.ownProxyPath' : 'dialog.ownProxy')}
        </Notice>
      )}
      {summary && !blocked && (
        <div className="rounded-row border border-line bg-code px-3 py-2 font-mono text-[12.5px] [overflow-wrap:anywhere]">
          {summary}
        </div>
      )}
      <ErrorBox error={err} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={edit ? onClose : () => setStep(1)}>
          {edit ? t('common:actions.cancel') : t('common:actions.back')}
        </Button>
        <Button variant="primary" type="submit" loading={busy} disabled={!ready}>
          {edit ? t('common:actions.save') : t('common:actions.add')}
        </Button>
      </div>
    </form>
  );
}

function StepHead({ n, title }: { n: number; title: string }) {
  return (
    <div className="flex items-center gap-2 text-[13px]">
      <span className="grid h-5 w-5 place-items-center rounded-full bg-surface-3 text-[11px] font-semibold">{n}</span>
      <span className="font-medium">{title}</span>
      <span className="text-xs text-muted">/ 2</span>
    </div>
  );
}

// After saving: what was done, the DNS record for a new host and the certificate, live.
function AddedView({ r, o, onClose }: { r: AddResult & { newHost: boolean }; o: Overview; onClose: () => void }) {
  const { t } = useTranslation(['domains', 'common']);
  const live = usePoll(() => api<{ hosts: HostGroup[]; proxyMode?: string }>('/domains'), 4000);
  const g = (live.data?.hosts ?? o.hosts).find((x) => x.host === r.host);
  const tls = g?.tls ?? null;
  return (
    <div className="space-y-4">
      <Notice tone="ok">{r.message}</Notice>
      {o.proxyMode === 'none' && <Notice>{t('added.ownProxy')}</Notice>}
      {r.action !== 'edit' && (
        <>
          {r.newHost && (
            <div className="space-y-1.5">
              <div className="eyebrow">{t('added.dns')}</div>
              {o.cloudflare && <div className="text-xs text-muted">{t('added.cloudflare')}</div>}
              <DomainCheck domain={r.host} server={r.dnsServer} />
            </div>
          )}
          {o.proxyMode !== 'none' && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="eyebrow">{t('added.certificate')}</span>
              <span
                className="text-[13px]"
                style={{
                  color: tls?.state === 'ok' ? 'var(--ok)' : tls?.state === 'error' ? 'var(--bad)' : 'var(--warn)',
                }}
              >
                {tls?.state === 'ok'
                  ? t('host.httpsReady')
                  : tls?.state === 'error'
                    ? t('added.failed')
                    : t('added.pending')}
              </span>
              {tls?.state && tls.state !== 'ok' && <span className="text-xs text-muted">{tls.message}</span>}
            </div>
          )}
        </>
      )}
      <div className="flex justify-end">
        <Button variant="primary" onClick={onClose}>
          {t('common:actions.ok')}
        </Button>
      </div>
    </div>
  );
}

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
