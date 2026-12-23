// Domains: every address Hangar serves in one list (one card per host),
// adding and changing them, and the DNS automation settings. The server
// decides what an address becomes (apps/server/src/domains/domains.ts); redirects to
// any URL live in apps/server/src/domains/redirects.ts. The server's own texts (the
// message after a change, certificate and DNS states, row notes) are shown
// as they are sent.

import { useMemo, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Link, NavLink, Navigate, Route, Routes, useSearchParams } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { useAppState } from '../../lib/app-state.ts';
import {
  ask,
  Button,
  EmptyState,
  ErrorBox,
  LoadGate,
  Modal,
  Notice,
  Tabs,
  tabClass,
  usePoll,
} from '../../components/ui/index.ts';
import { DnsSettingsPage } from './DnsSettings.tsx';
import { type HostGroup, type Issue, type Row, type Overview } from './model.ts';
import { HostCard } from './AddressRow.tsx';
import { AddressDialog } from './AddressDialog.tsx';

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
