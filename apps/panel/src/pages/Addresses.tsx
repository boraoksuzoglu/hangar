// i18n-pending: domains — strings here are not translated yet; translate them, then delete this line.
// Alan adları: every address Hangar serves in one list (one card per host),
// adding and changing them, and the DNS automation settings. The server
// decides what an address becomes (apps/server/src/domains.ts); redirects to
// any URL live in apps/server/src/redirects.ts.
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useSearchParams } from 'react-router';
import { api } from '../api.ts';
import { useAppState } from '../App.tsx';
import { DomainCheck } from '../DomainCheck.tsx';
import {
  ask,
  Button,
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
function readAddress(raw: string, suffix: string): { host: string; path: string | null; error: string | null } {
  const s = raw.trim().replace(/^https?:\/\//i, '');
  const i = s.indexOf('/');
  let host = (i < 0 ? s : s.slice(0, i)).toLowerCase().replace(/\.$/, '');
  if (host && !host.includes('.') && suffix) host = `${host}.${suffix}`;
  let path: string | null = (i < 0 ? '' : s.slice(i)).replace(/\/+$/, '') || null;
  if (path) path = `${path}/`;
  if (!host) return { host, path, error: null };
  if (/[?#]/.test(s)) return { host, path, error: 'Adreste ? ya da # olamaz; yalnızca alan adı ve yol.' };
  if (!HOST_RE.test(host)) return { host, path, error: 'Geçersiz alan adı.' };
  if (path && !PATH_RE.test(path))
    return { host, path, error: 'Yol yalnızca harf, rakam ve . _ ~ - içerebilir (ör. /eski-sayfa).' };
  return { host, path, error: null };
}

// A redirect target as the server will store it (redirects.ts parseUrl).
const URL_RE =
  /^https?:\/\/(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?(?:[/?][A-Za-z0-9._~!*()+,=:@%&?/-]*)?$/;
function readUrl(raw: string, keepPath: boolean): { url: string; error: string | null } {
  let s = raw.trim();
  if (!s) return { url: '', error: null };
  if (/[\s"'`<>{}\\;$#^|]/.test(s))
    return { url: s, error: 'Boşluk, tırnak, süslü parantez, < > \\ ; $ # ^ | olamaz.' };
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s)) return { url: s, error: 'Yalnızca http:// ya da https:// adresi.' };
    s = `https://${s}`;
  }
  const m = /^(https?:\/\/)([^/?]*)(.*)$/i.exec(s)!;
  s = `${m[1].toLowerCase()}${m[2].toLowerCase()}${m[3]}`;
  if (!URL_RE.test(s)) return { url: s, error: 'Geçersiz adres. Örnek: https://example.com/sayfa' };
  if (keepPath && s.includes('?')) return { url: s, error: 'Yolun geri kalanı korunurken hedefte ? (sorgu) olamaz.' };
  return { url: s, error: null };
}

// "example.com'a", "example.net'e", "example.io'ya": the Turkish dative after a host name, by how its last label is read.
const SAID: Record<string, string> = {
  com: 'kom',
  net: 'net',
  org: 'org',
  io: 'io',
  dev: 'dev',
  app: 'ep',
  co: 'ko',
  tr: 'tere',
  me: 'mi',
  ai: 'ey',
  xyz: 'zed',
  info: 'info',
  tech: 'tek',
  site: 'sayt',
  online: 'onlayn',
  cloud: 'klaud',
  uk: 'yuke',
  de: 'de',
  eu: 'eu',
};
function dative(host: string) {
  const last = host.split('.').pop() ?? '';
  const said = SAID[last] ?? last;
  const vowels = said.match(/[aeıioöuü]/g) ?? ['e'];
  const v = vowels[vowels.length - 1];
  const back = 'aıou'.includes(v);
  const endsVowel = /[aeıioöuü]$/.test(said);
  return `${host}'${endsVowel ? 'y' : ''}${back ? 'a' : 'e'}`;
}

export function DomainsPage() {
  const { state } = useAppState();
  const admin = state.user?.role === 'admin';
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-4xl font-light tracking-tight">Alan adları</h1>
        <p className="text-sm text-muted">Hangar'ın sunduğu her adres: siteler, yollar ve yönlendirmeler.</p>
      </div>
      {admin && (
        <Tabs>
          <NavLink end to="/domains" className={tabClass}>
            Adresler
          </NavLink>
          <NavLink to="/domains/dns" className={tabClass}>
            DNS otomasyonu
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

type Issue = { tone: 'warn' | 'bad'; label: string; detail: string; dns?: boolean }; // dns: the DNS check below says it

/** One status per host: nothing when all is fine, else the most useful thing to fix. */
function issueOf(g: HostGroup, proxyMode: string): Issue | null {
  const dnsOff = g.check && (g.check.state === 'wrong' || g.check.state === 'missing') ? g.check : null;
  if (g.dns?.state === 'error') return { tone: 'bad', label: 'DNS kaydı açılamadı', detail: g.dns.message };
  if (proxyMode === 'none')
    return dnsOff ? { tone: 'warn', label: 'DNS bu sunucuyu göstermiyor', detail: dnsOff.message, dns: true } : null;
  if (g.tls?.state === 'ok') return null;
  if (dnsOff)
    return {
      tone: g.tls?.state === 'error' ? 'bad' : 'warn',
      label: 'DNS bu sunucuyu göstermiyor',
      detail: `${dnsOff.message} Kayıt düzelince sertifika otomatik alınır.`,
      dns: true,
    };
  if (g.tls?.state === 'error') return { tone: 'bad', label: 'Sertifika alınamadı', detail: g.tls.message };
  return {
    tone: 'warn',
    label: 'Sertifika bekleniyor',
    detail: g.tls?.message || 'Sertifika birkaç dakika içinde alınır.',
  };
}

const rowProblem = (r: Row) =>
  (r.type === 'path' && !!r.state && r.state !== 'ok') ||
  (r.type === 'redirect' && !r.url && !r.redirectTo) ||
  (!!r.url && !!r.note);
const isRedirect = (r: Row) => r.type === 'redirect';

type Filter = 'all' | 'served' | 'redirects' | 'issues';

// ---------------- the list ----------------

function AddressList() {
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
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const remove = async (r: Row) =>
    (await ask({
      title: `${r.address} kaldırılsın mı?`,
      body: r.type === 'main' ? 'Uygulamanın ana adresi boşalır.' : undefined,
      confirm: 'Kaldır',
    })) && act(`rm:${r.address}`, () => api(`/domains?address=${encodeURIComponent(r.address)}`, { method: 'DELETE' }));
  const makeMain = async (r: Row) =>
    (await ask({
      title: `${r.address} ana adres yapılsın mı?`,
      body:
        r.type === 'supabase'
          ? 'Auth ve Storage yeniden başlar; eskisi ek adres olarak kalır.'
          : 'Eski ana adres buraya yönlendirir.',
      confirm: 'Ana adres yap',
      danger: false,
    })) &&
    act(`main:${r.address}`, () => api('/domains', { method: 'PATCH', body: { address: r.address, makeMain: true } }));
  const filters: { id: Filter; label: ReactNode }[] = [
    { id: 'all', label: 'Tümü' },
    { id: 'served', label: "Hangar'a gidenler" },
    { id: 'redirects', label: 'Yönlendirmeler' },
    {
      id: 'issues',
      label: (
        <>
          Sorunlu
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
          placeholder="Ara: adres, kaynak ya da hedef"
          aria-label="Ara"
        />
        <Button variant="primary" className="shrink-0 sm:order-last sm:ml-auto" onClick={() => setDialog({})}>
          + Adres ekle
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
          <select className="w-auto" value={server} onChange={(e) => setServer(e.target.value)} aria-label="Sunucu">
            <option value="">Tüm sunucular</option>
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
          <span className="text-muted">Yalnızca:</span>
          <span className="inline-flex items-center gap-1.5 rounded-pill border border-line bg-surface-2 px-3 py-1">
            {resourceName}
            <button
              className="text-muted hover:text-strong"
              aria-label="Filtreyi kaldır"
              onClick={() => setParams({}, { replace: true })}
            >
              ✕
            </button>
          </span>
        </div>
      )}
      {data.catchAll.map((c) => (
        <p key={c.app} className="text-xs text-muted">
          Tanımsız alan adları{many ? ` (${c.serverName})` : ''} →{' '}
          <Link className="text-[var(--text)] underline-offset-2 hover:underline" to={`/apps/${c.app}`}>
            {c.name}
          </Link>
          : sunucuda başka bir siteye ait olmayan her ad bu uygulamaya gider.
        </p>
      ))}
      <ErrorBox error={err} />
      {note && <Notice tone="ok">{note}</Notice>}
      {total === 0 ? (
        <EmptyState
          icon="globe"
          title="Henüz adres yok"
          description="Bir uygulamaya, web servisine ya da Supabase projesine adres ver, ya da bir adresi başka bir yere yönlendir. example.com/api gibi bir yol da olabilir."
          action={{ label: '+ Adres ekle', onClick: () => setDialog({}) }}
        />
      ) : groups.length === 0 ? (
        <EmptyState
          icon="search"
          title="Eşleşen adres yok"
          description={filter === 'issues' ? 'Sorunlu adres yok; hepsi çalışıyor.' : 'Aramayı ya da filtreyi değiştir.'}
          secondary={{
            label: 'Filtreyi temizle',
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
        title={dialog?.edit ? 'Adresi düzenle' : 'Adres ekle'}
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
  const [open, setOpen] = useState(false);
  const dnsServer = o.servers.find((s) => s.id === (g.server ?? 0))?.dns ?? '';
  const hasRoot = g.rows.some((r) => !r.path);
  const sub = [many ? g.serverName : null, g.pathOnly ? 'yalnızca yollar' : null].filter(Boolean).join(' · ');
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
          label={`${g.host} işlemleri`}
          items={[
            { label: 'Adresi aç ↗', href: `https://${g.host}` },
            { label: 'Bu adrese yol ekle', onClick: onAddPath },
            { label: open ? 'DNS bilgisini gizle' : 'DNS kaydını göster', onClick: () => setOpen((v) => !v) },
          ]}
        />
      </div>
      {open && (
        <div className="mx-4 mb-3 space-y-2 sm:mx-5">
          {issue && !issue.dns && <p className="text-xs text-muted">{issue.detail}</p>}
          <DomainCheck domain={g.host} server={dnsServer} />
        </div>
      )}
      <div className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
        {!hasRoot && g.pathOnly && (
          <div className="flex items-baseline gap-x-4 px-4 py-2.5 text-[13px] sm:px-5">
            <span className="w-auto shrink-0 font-mono text-muted sm:w-36">/</span>
            <span className="text-muted">Boş: kök adres 404 döner, yalnızca aşağıdaki yollar çalışır.</span>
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
  if (!issue) {
    if (proxyMode === 'none' || g.tls?.state !== 'ok') return null;
    return (
      <span
        className="h-2 w-2 shrink-0 rounded-full bg-[var(--ok)] shadow-[0_0_8px_color-mix(in_srgb,var(--ok)_var(--glow-strength),transparent)]"
        title={`HTTPS hazır. ${g.tls.message}`}
        aria-label="HTTPS hazır"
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
        {issue.label}
      </span>
      <button
        type="button"
        className="text-xs text-muted underline-offset-2 hover:text-strong hover:underline"
        onClick={onToggle}
        aria-expanded={open}
      >
        {open ? 'Gizle' : 'Nasıl düzeltirim?'}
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
          `(${r.permanent ? 'kalıcı' : 'geçici'})${r.keepPath ? ' · yolun devamı korunur' : ''}`,
          r.permanent
            ? '301: tarayıcılar ve arama motorları yeni adresi hatırlar.'
            : '302: geçici; tarayıcılar hatırlamaz.',
        )}
      </span>
    );
  if (r.type === 'redirect')
    return (
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
        <Arrow />
        {r.redirectTo ? (
          <span className="min-w-0 truncate">{dative(r.redirectTo)} yönlendirir</span>
        ) : (
          <span className="text-[var(--warn)]">yönlendirecek ana adres yok</span>
        )}
        {!inResource && r.target && muted(<>· {r.target.name}</>)}
      </span>
    );
  const parts: string[] = [];
  if (r.type === 'path' && r.strip) parts.push('/users olarak iletilir');
  if (r.type === 'path' && r.timeout && r.timeout !== 60) parts.push(`zaman aşımı ${r.timeout} sn`);
  if (r.type === 'supabase') parts.push(r.primary ? 'Supabase ana adresi' : 'ek adres');
  if (inResource && r.type === 'path' && !parts.length) parts.push('yol');
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
      {!inResource && r.target && <TargetLink t={r.target} />}
      {parts.length > 0 &&
        muted(
          `${inResource ? '' : '· '}${parts.join(' · ')}`,
          r.type === 'path' && r.strip && r.path
            ? `${r.host}${r.path}users isteği uygulamaya /users olarak gelir (yol çıkarılır).`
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
          label={`${r.address} işlemleri`}
          disabled={!!busy}
          items={[
            canEdit ? { label: 'Düzenle', onClick: onEdit } : null,
            canMain ? { label: 'Ana adres yap', onClick: onMain } : null,
            { label: 'Adresi aç ↗', href: `https://${r.address}` },
            canRemove ? { label: 'Kaldır', onClick: onRemove, danger: true } : null,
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
  const target = pick ? all.find((t) => t.kind === pick.kind && t.slug === pick.slug) : undefined;
  const unusable = (t: (typeof all)[number]) =>
    isPath ? (t.kind !== 'app' ? 'yalnızca tüm alan adı' : t.static ? 'statik site: yol olamaz' : null) : null;
  const needle = search.trim().toLowerCase();
  const shown = all.filter(
    (t) =>
      !needle || t.name.toLowerCase().includes(needle) || t.slug.includes(needle) || (t.domain ?? '').includes(needle),
  );

  // What will happen, in one line (the server decides the same way).
  let summary: ReactNode = null;
  let blocked: string | null = null;
  if (a.host && !a.error && mode === 'redirect') {
    if (isPath && root && (root.type === 'supabase' || root.type === 'service'))
      blocked = `${a.host} bir ${root.type === 'supabase' ? 'Supabase projesinin' : 'servisin'} adresi; yol yönlendirmesi yalnızca bir uygulamanın adresine, yalnızca yollardan oluşan ya da yönlendirilen bir adrese eklenebilir.`;
    if (u.url && !u.error)
      summary = (
        <>
          {text} → {u.url} ({permanent ? 'kalıcı' : 'geçici'}
          {keep ? ', yolun devamı korunur' : ''})
        </>
      );
  } else if (a.host && !a.error && mode === 'show' && target) {
    if (isPath) {
      if (target.kind !== 'app')
        blocked =
          'Yol yalnızca bir uygulamaya verilebilir: Supabase projeleri ve web servisleri alan adının tamamında çalışır.';
      else if (target.static) blocked = 'Statik site yol olarak sunulamaz; yolu çalışan bir uygulama karşılamalı.';
      else if (root && !(root.type === 'main' && root.target?.kind === 'app') && !(edit && edit.type === 'path'))
        blocked = `${a.host} ${root.url || root.type === 'redirect' ? 'başka bir adrese yönlendiriyor' : 'bir Supabase projesinin ya da servisin adresi'}; uygulama yolu yalnızca bir uygulamanın adresine ya da boş bir adrese eklenebilir.`;
      summary = (
        <>
          {text} → {target.name}
          {strip ? ` (${a.path}users → /users)` : ''}
        </>
      );
    } else if (!target.domain || target.domain === a.host)
      summary = (
        <>
          {text} → {target.name} (ana adresi olur)
        </>
      );
    else if (target.kind === 'project')
      summary = makeMain ? (
        <>
          {text} → {target.name} (ana adres olur; {target.domain} ek adres kalır)
        </>
      ) : (
        <>
          {text} → {target.name} (ek adres: API ve Studio burada da açılır)
        </>
      );
    else
      summary = makeMain ? (
        <>
          {text} → {target.name} (ana adres olur; {target.domain} buraya yönlendirir)
        </>
      ) : (
        <>
          {text} ↪ {dative(target.domain)} yönlendirir
        </>
      );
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
      setErr((e2 as Error).message);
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
        <StepHead n={1} title="Adres" />
        <Field label="Adres" hint="example.com, www.example.com ya da example.com/eski-sayfa">
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="example.com/eski-sayfa"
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
              <div className="text-[var(--warn)]">{a.error}</div>
            ) : (
              a.host && (
                <>
                  <div>
                    <span className="font-mono">{a.host}</span> alan adının{' '}
                    {a.path ? <span className="font-mono">{a.path.replace(/\/$/, '')}</span> : null}{' '}
                    {a.path ? 'yolu' : 'tamamı'}
                  </div>
                  <div className="text-xs text-muted">
                    {exists
                      ? 'Bu adres zaten var; değiştirmek için listede ⋯ → Düzenle.'
                      : group
                        ? root
                          ? `${a.host} Hangar'da: kökünde ${root.url ? 'bir yönlendirme' : (root.target?.name ?? 'bir yönlendirme')} var.`
                          : `${a.host} Hangar'da: yalnızca yollardan oluşuyor.`
                        : `${a.host} Hangar'da henüz yok: DNS kaydı ve sertifika gerekecek.`}
                  </div>
                </>
              )
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            Vazgeç
          </Button>
          <Button variant="primary" type="submit" disabled={!a.host || !!a.error || !!exists}>
            Devam
          </Button>
        </div>
      </form>
    );

  return (
    <form className="space-y-4" onSubmit={submit}>
      <div className="flex items-baseline justify-between gap-3">
        <div className="min-w-0">
          {!edit && <StepHead n={2} title="Ne yapsın?" />}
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
            Değiştir
          </button>
        )}
      </div>
      <OptionCards
        label="Ne yapsın?"
        columns={2}
        value={mode}
        onChange={(v) => {
          setMode(v);
          setErr(null);
        }}
        options={[
          {
            id: 'show',
            label: "Hangar'daki bir şeyi göster",
            hint: 'Bir uygulama, web servisi ya da Supabase projesi.',
          },
          {
            id: 'redirect',
            label: 'Başka bir adrese yönlendir',
            hint: 'Ziyaretçiler girdiğin adrese gider (301/302).',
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
              placeholder="Ara: uygulama, servis ya da proje"
              aria-label="Kaynak ara"
            />
          )}
          <div
            role="radiogroup"
            aria-label="Kaynak"
            className="max-h-60 space-y-0.5 overflow-y-auto rounded-inner border border-line p-1"
          >
            {shown.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-muted">
                {all.length ? 'Eşleşen kaynak yok.' : 'Henüz uygulama, servis ya da proje yok.'}
              </div>
            )}
            {shown.map((t) => {
              const why = unusable(t);
              const on = pick?.kind === t.kind && pick.slug === t.slug;
              return (
                <button
                  key={`${t.kind}:${t.slug}`}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={!!why}
                  onClick={() => {
                    setPick({ kind: t.kind, slug: t.slug });
                    setMakeMain(false);
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-row px-2.5 py-2 text-left text-sm transition disabled:cursor-not-allowed disabled:opacity-40 ${on ? 'bg-[var(--accent)]/10 ring-1 ring-[var(--focus-ring)]' : 'hover:bg-surface-2'}`}
                >
                  <span className="shrink-0" style={{ color: KIND_HUE[t.kind] }}>
                    <KindIcon kind={KIND_ICON[t.kind]} size={15} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{t.name}</span>
                    <span className="block truncate text-xs text-muted">
                      {why ?? t.domain ?? 'adresi yok'}
                      {many ? ` · ${t.serverName}` : ''}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          {isPath && (
            <p className="text-xs text-muted">
              Yol yalnızca çalışan bir uygulamaya verilebilir: Supabase projeleri ve web servisleri alan adının
              tamamında çalışır.
            </p>
          )}
          {!isPath && target?.domain && target.domain !== a.host && !edit && (
            <Toggle
              checked={makeMain}
              onChange={setMakeMain}
              label="Ana adres yap"
              hint={
                target.kind === 'project'
                  ? `Şu an: ${target.domain}. Eskisi ek adres olarak kalır.`
                  : `Şu an: ${target.domain}. Eskisi buraya yönlendirir.`
              }
            />
          )}
          {isPath && (
            <div className="space-y-3">
              <Toggle
                checked={strip}
                onChange={setStrip}
                label="Yolu çıkararak ilet"
                hint={`${a.host}${a.path}users → uygulamaya ${strip ? '/users' : `${a.path}users`} olarak gelir.`}
              />
              <button
                type="button"
                className="text-xs text-muted underline-offset-2 hover:text-strong hover:underline"
                onClick={() => setAdvanced((v) => !v)}
                aria-expanded={advanced}
              >
                {advanced ? '▾' : '▸'} Gelişmiş
              </button>
              {advanced && (
                <Field
                  label="Zaman aşımı (sn)"
                  hint="Veri gelmeden bağlantının açık kalacağı süre, 10-86400. WebSocket ya da uzun istekler için artır."
                >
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
          <Field label="Hedef adres">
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
          {u.error && url.trim() && <div className="-mt-1.5 text-xs text-[var(--warn)]">{u.error}</div>}
          <OptionCards
            label="Yönlendirme türü"
            columns={2}
            compact
            value={permanent ? '301' : '302'}
            onChange={(v) => setPermanent(v === '301')}
            options={[
              { id: '301', label: 'Kalıcı', tag: '301', hint: 'Tarayıcılar ve arama motorları yeni adresi öğrenir.' },
              { id: '302', label: 'Geçici', tag: '302', hint: 'Kampanya ya da bakım gibi geçici durumlar için.' },
            ]}
          />
          <Toggle
            checked={keep}
            onChange={setKeepPath}
            label="Yolun geri kalanını koru"
            hint={`${a.host}${a.path ?? '/'}a?x=1 → ${keep ? `${(u.url && !u.error ? u.url : 'https://example.com').replace(/\/+$/, '')}/a?x=1` : u.url && !u.error ? u.url : 'https://example.com'}`}
          />
          {many && !group && !edit && (
            <Field label="Sunucu" hint="Bu adresin DNS kaydı bu sunucuyu göstermeli.">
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
      {summary && !blocked && (
        <div className="rounded-row border border-line bg-code px-3 py-2 font-mono text-[12.5px] [overflow-wrap:anywhere]">
          {summary}
        </div>
      )}
      <ErrorBox error={err} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={edit ? onClose : () => setStep(1)}>
          {edit ? 'Vazgeç' : 'Geri'}
        </Button>
        <Button variant="primary" type="submit" loading={busy} disabled={!ready}>
          {edit ? 'Kaydet' : 'Ekle'}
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
  const live = usePoll(() => api<{ hosts: HostGroup[]; proxyMode?: string }>('/domains'), 4000);
  const g = (live.data?.hosts ?? o.hosts).find((x) => x.host === r.host);
  const tls = g?.tls ?? null;
  return (
    <div className="space-y-4">
      <Notice tone="ok">{r.message}</Notice>
      {r.action !== 'edit' && (
        <>
          {r.newHost && (
            <div className="space-y-1.5">
              <div className="eyebrow">DNS</div>
              {o.cloudflare && (
                <div className="text-xs text-muted">Alan adı Cloudflare'deyse kayıt otomatik açılır.</div>
              )}
              <DomainCheck domain={r.host} server={r.dnsServer} />
            </div>
          )}
          {o.proxyMode !== 'none' && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="eyebrow">Sertifika</span>
              <span
                className="text-[13px]"
                style={{
                  color: tls?.state === 'ok' ? 'var(--ok)' : tls?.state === 'error' ? 'var(--bad)' : 'var(--warn)',
                }}
              >
                {tls?.state === 'ok' ? 'HTTPS hazır' : tls?.state === 'error' ? 'Alınamadı' : 'Bekleniyor'}
              </span>
              {tls?.state && tls.state !== 'ok' && <span className="text-xs text-muted">{tls.message}</span>}
            </div>
          )}
        </>
      )}
      <div className="flex justify-end">
        <Button variant="primary" onClick={onClose}>
          Tamam
        </Button>
      </div>
    </div>
  );
}

// ---------------- on resource pages ----------------

const KIND_NAME: Record<Kind, string> = { project: 'Projenin', app: 'Uygulamanın', service: 'Servisin' };

/**
 * A resource's addresses on its main page: each address (a link), what it
 * does when it is not the main one, and its certificate state. Managed on
 * the Alan adları page.
 */
export function AddressesSection({
  kind,
  slug,
  id,
  hideEmpty = false,
}: {
  kind: Kind;
  slug: string;
  id?: string;
  hideEmpty?: boolean;
}) {
  const { data } = usePoll(
    () => api<{ hosts: HostGroup[] }>(`/domains?resource=${kind}:${encodeURIComponent(slug)}`),
    15000,
    [kind, slug],
  );
  if (!data) return null;
  const rows = data.hosts.flatMap((g) => g.rows.map((r) => ({ ...r, tls: g.tls })));
  if (!rows.length && hideEmpty) return null;
  return (
    <SettingsSection
      id={id}
      title="Adresler"
      desc={`${KIND_NAME[kind]} yayınlandığı adresler ve sertifika durumu.`}
      aside={
        <Link
          to={domainsLink(kind, slug)}
          className="text-sm text-muted underline-offset-2 hover:text-strong hover:underline"
        >
          Alan adlarında yönet →
        </Link>
      }
    >
      {rows.length === 0 ? (
        <EmptyState
          size="compact"
          icon="globe"
          title="Adres yok"
          description="Alan adları sayfasından bir adres ekleyebilirsin."
        />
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
            const tlsText =
              r.tls?.state === 'ok'
                ? 'sertifika geçerli'
                : r.tls?.state === 'error'
                  ? 'sertifika alınamadı'
                  : 'sertifika bekleniyor';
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
                  className={`ml-auto shrink-0 text-xs ${r.tls?.state === 'error' ? 'text-[var(--bad-text)]' : 'text-muted'}`}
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
