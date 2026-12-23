// Settings → Servers: joining, pairing, removing.

import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import i18n from 'i18next';
import { api, errorText, fmtBytes } from '../../lib/api.ts';
import { formatDate, formatDuration, formatNumber } from '../../i18n/format.ts';
import {
  ask,
  Button,
  ErrorBox,
  Field,
  KIND_COLOR,
  LoadGate,
  Modal,
  Notice,
  SettingsSection,
  SettingsStack,
  Spinner,
  StatusPill,
  usePoll,
} from '../../components/ui/index.ts';
import { CodeBlock } from '../../components/CodeBlock.tsx';
import { FailoverCard, FailoverSection } from '../../components/Failover.tsx';

type Host = {
  cpuPercent: number;
  cpus: number;
  memTotal: number;
  memUsed: number;
  diskTotal: number;
  diskUsed: number;
  load: number[];
  uptimeSeconds: number;
};
type Info = {
  hostname?: string;
  arch?: string;
  cpus?: number;
  memTotal?: number;
  commit?: string | null;
  proxyMode?: string;
  os?: string;
};
type Server = {
  id: number;
  name: string;
  online: boolean;
  info: Info;
  lastSeen: string | null;
  lastIp: string | null;
  createdAt: string;
  host: Host | null;
  upToDate: boolean;
};
type Data = {
  main: { name: string; named: boolean; host: Host | null; commit: string | null; proxyMode: string };
  servers: Server[];
};

const ARCH: Record<string, string> = { arm64: 'ARM', x64: 'x86' };
const when = (iso: string | null) => formatDate(iso, 'dayTime', i18n.t('common:values.never'));
// Days and hours, or hours and minutes; at least a minute.
const uptime = (sec: number) => formatDuration(Math.max(60, Math.floor(sec / 60) * 60) * 1000);
// A server card's identity colour while online (the service teal); state colours come from the tokens.
const ONLINE = KIND_COLOR.service;
const OFFLINE = 'var(--idle)';
const levelColor = (p: number) => (p > 85 ? 'var(--bad)' : p > 65 ? 'var(--warn)' : 'var(--accent-line)');

export function ServersPage() {
  const { t } = useTranslation(['settings-servers', 'common']);
  const { data, error, reload } = usePoll(() => api<Data>('/servers'), 10_000);
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<{ id: number; current: string } | null>(null);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  return (
    <SettingsStack>
      <SettingsSection
        wide
        plain
        title={t('list.title')}
        desc={t('list.desc')}
        aside={
          <Button variant="primary" onClick={() => setAdding(true)}>
            + {t('add.title')}
          </Button>
        }
      >
        <div className="space-y-5">
          <div className="grid gap-4 lg:grid-cols-2">
            <ServerCard
              name={data.main.named ? data.main.name : t('card.main')}
              main={data.main.named}
              state="online"
              subtitle={
                [data.main.proxyMode !== 'none' && data.main.proxyMode].filter(Boolean).join(' · ') ||
                t('card.mainHere')
              }
              host={data.main.host}
              onRename={() => setRenaming({ id: 0, current: data.main.named ? data.main.name : '' })}
            />
            {data.servers.map((s) => (
              <JoinedCard
                key={s.id}
                s={s}
                reload={reload}
                onRename={() => setRenaming({ id: s.id, current: s.name })}
              />
            ))}
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="grid min-h-[180px] place-items-center rounded-card border border-dashed border-line p-5 text-center transition hover:border-[var(--line-strong)] hover:bg-surface-0"
            >
              <div>
                <div className="mx-auto grid h-10 w-10 place-items-center rounded-tile border border-line text-xl text-muted">
                  +
                </div>
                <div className="mt-3 text-sm font-medium">{t('add.title')}</div>
                <div className="mt-0.5 text-xs text-muted">{t('add.cardHint')}</div>
              </div>
            </button>
          </div>
          {data.servers.length > 0 && <Notice>{t('list.monitoring')}</Notice>}
          <AddModal open={adding} onClose={() => (setAdding(false), reload())} />
          <RenameModal
            value={renaming}
            onClose={() => setRenaming(null)}
            onDone={() => (setRenaming(null), reload())}
          />
        </div>
      </SettingsSection>
      <FailoverSection
        servers={[
          { name: 'main', label: data.main.name },
          ...data.servers.map((s) => ({ name: s.name, label: s.name })),
        ]}
      />
      <FailoverCard id="panel-failover" kind="panel" slug="core" />
    </SettingsStack>
  );
}

function ServerIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="4" width="18" height="7" rx="2" />
      <rect x="3" y="13" width="18" height="7" rx="2" />
      <path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6" />
    </svg>
  );
}

/** A ring gauge like the Overview hubs: percentage inside, label and detail below. */
function Ring({ label, pct, detail }: { label: string; pct: number; detail: string }) {
  const p = Math.max(0, Math.min(100, pct));
  const r = 25;
  const c = 2 * Math.PI * r;
  return (
    <div className="flex min-w-0 flex-col items-center text-center">
      <div className="relative h-[64px] w-[64px]">
        <svg viewBox="0 0 64 64" className="h-full w-full -rotate-90">
          <circle cx="32" cy="32" r={r} fill="none" stroke="var(--track)" strokeWidth="5" />
          <circle
            cx="32"
            cy="32"
            r={r}
            fill="none"
            stroke={levelColor(p)}
            strokeWidth="5"
            strokeLinecap="round"
            strokeDasharray={`${(p / 100) * c} ${c}`}
            className="transition-[stroke-dasharray] duration-700"
          />
        </svg>
        <div className="absolute inset-0 grid place-items-center">
          <span className="num text-[17px] leading-none">
            {Math.round(p)}
            <span className="ml-px text-[10px] text-muted">%</span>
          </span>
        </div>
      </div>
      <div className="eyebrow mt-2">{label}</div>
      <div className="w-full truncate text-xs text-muted tabular-nums">{detail}</div>
    </div>
  );
}

function StatePill({ state, lastSeen }: { state: 'online' | 'offline' | 'pending'; lastSeen?: string | null }) {
  const { t } = useTranslation(['settings-servers', 'common']);
  const text =
    state === 'online'
      ? t('state.online')
      : state === 'offline'
        ? t('state.offline', { time: when(lastSeen ?? null) })
        : t('state.pending');
  const color = state === 'online' ? 'var(--ok)' : state === 'offline' ? 'var(--bad)' : 'var(--warn)';
  return (
    <StatusPill color={color} pulse={state === 'pending'}>
      {text}
    </StatusPill>
  );
}

function IconButton({
  title,
  onClick,
  children,
  danger = false,
  loading = false,
}: {
  title: string;
  onClick: () => void;
  children: React.ReactNode;
  danger?: boolean;
  loading?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
      disabled={loading}
      className={`grid h-8 w-8 place-items-center rounded-control-sm border border-transparent text-muted transition hover:border-line hover:bg-surface-2 ${danger ? 'hover:text-[var(--bad-strong)]' : 'hover:text-[var(--text)]'} disabled:opacity-50`}
    >
      {loading ? <Spinner size={12} /> : children}
    </button>
  );
}

function ServerCard({
  name,
  main = false,
  state,
  subtitle,
  host,
  lastSeen,
  version,
  onRename,
  onRemove,
  removing,
  error,
}: {
  name: string;
  main?: boolean;
  state: 'online' | 'offline' | 'pending';
  subtitle: string;
  host: Host | null;
  lastSeen?: string | null;
  version?: React.ReactNode;
  onRename: () => void;
  onRemove?: () => void;
  removing?: boolean;
  error?: string | null;
}) {
  const { t } = useTranslation(['settings-servers', 'common']);
  const color = state === 'online' ? ONLINE : OFFLINE;
  return (
    <div className="glass group relative flex flex-col overflow-hidden rounded-card p-5">
      <div
        className="pointer-events-none absolute -top-20 -right-14 h-44 w-44 rounded-full opacity-[0.14] blur-3xl"
        style={{ background: color }}
      />
      <div className="relative flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="grid h-10 w-10 shrink-0 place-items-center rounded-tile border border-[var(--line)] bg-surface-2 shadow-[var(--highlight)]"
            style={{ color }}
          >
            <ServerIcon />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-[17px] font-semibold tracking-tight">{name}</span>
              {main && (
                <span className="rounded-pill border border-line px-2 py-0.5 text-[10.5px] text-muted">
                  {t('card.main')}
                </span>
              )}
            </div>
            <div className="truncate text-[13px] text-muted">{subtitle}</div>
          </div>
        </div>
        <StatePill state={state} lastSeen={lastSeen} />
      </div>
      {host ? (
        <div className="relative mt-5 mb-5 grid grid-cols-3 gap-3">
          <Ring label={t('card.cpu')} pct={host.cpuPercent} detail={t('card.cores', { count: host.cpus })} />
          <Ring
            label={t('common:fields.memory')}
            pct={(host.memUsed / host.memTotal) * 100}
            detail={`${fmtBytes(host.memUsed)} / ${fmtBytes(host.memTotal)}`}
          />
          <Ring
            label={t('card.disk')}
            pct={(host.diskUsed / host.diskTotal) * 100}
            detail={`${fmtBytes(host.diskUsed)} / ${fmtBytes(host.diskTotal)}`}
          />
        </div>
      ) : (
        <div className="relative mt-5 mb-5 flex flex-1 items-center rounded-inner border border-dashed border-line p-4 text-sm text-muted">
          {state === 'pending' ? t('card.pendingHint') : t('card.offlineHint')}
        </div>
      )}
      <div className="relative mt-auto flex items-center justify-between gap-3 border-t border-line pt-3">
        <div className="min-w-0 truncate text-xs text-muted">
          {host
            ? t('card.uptime', {
                uptime: uptime(host.uptimeSeconds),
                load: formatNumber(host.load[0], { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
              })
            : ' '}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {version}
          <IconButton title={t('card.rename')} onClick={onRename}>
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.8}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
            </svg>
          </IconButton>
          {onRemove && (
            <IconButton title={t('card.remove')} onClick={onRemove} danger loading={removing}>
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" />
              </svg>
            </IconButton>
          )}
        </div>
      </div>
      {error && (
        <div className="relative mt-3">
          <ErrorBox error={error} />
        </div>
      )}
    </div>
  );
}

function JoinedCard({ s, reload, onRename }: { s: Server; reload: () => void; onRename: () => void }) {
  const { t } = useTranslation(['settings-servers', 'common']);
  const [busy, setBusy] = useState<'update' | 'remove' | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const act = async (k: 'update' | 'remove') => {
    if (
      k === 'remove' &&
      !(await ask({
        title: t('remove.confirmTitle', { name: s.name }),
        body: t('remove.confirmBody'),
        confirm: t('remove.confirm'),
      }))
    )
      return;
    setBusy(k);
    setErr(null);
    try {
      if (k === 'update') await api(`/servers/${s.id}/update`, { method: 'POST' });
      else await api(`/servers/${s.id}`, { method: 'DELETE' });
      reload();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const i = s.info;
  const state = !s.lastSeen ? 'pending' : s.online ? 'online' : 'offline';
  const subtitle = s.lastSeen
    ? [i.hostname, i.arch && (ARCH[i.arch] ?? i.arch), i.proxyMode, s.lastIp].filter(Boolean).join(' · ')
    : t('card.neverConnected');
  const version =
    s.online && !s.upToDate ? (
      <Button className="!px-2.5 !py-1 text-xs" loading={busy === 'update'} onClick={() => act('update')}>
        {t('common:actions.update')}
      </Button>
    ) : s.online ? (
      <span className="mr-1 text-xs text-muted">{t('card.upToDate')}</span>
    ) : null;
  return (
    <ServerCard
      name={s.name}
      state={state}
      subtitle={subtitle}
      host={s.host}
      lastSeen={s.lastSeen}
      version={version}
      onRename={onRename}
      onRemove={() => act('remove')}
      removing={busy === 'remove'}
      error={err}
    />
  );
}

// Names are short (they are what the AI tools take as "server"): lowercase, digits, dashes.
function RenameModal({
  value,
  onClose,
  onDone,
}: {
  value: { id: number; current: string } | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation(['settings-servers', 'common']);
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [for_, setFor] = useState<number | null>(null);
  if (value && for_ !== value.id) {
    setFor(value.id);
    setName(value.current);
    setErr(null);
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!value) return;
    const n = name.trim().toLowerCase();
    if (!n || n === value.current) return onClose();
    setBusy(true);
    setErr(null);
    try {
      await api(`/servers/${value.id}`, { method: 'PATCH', body: { name: n } });
      setFor(null);
      onDone();
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={!!value} onClose={() => (setFor(null), onClose())} title={t('rename.title')}>
      <form onSubmit={submit} className="space-y-4">
        <Field label={t('common:fields.name')} hint={t('rename.hint')}>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
            placeholder={t('rename.placeholder')}
          />
        </Field>
        <ErrorBox error={err} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => (setFor(null), onClose())}>
            {t('common:actions.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!name.trim()}>
            {t('common:actions.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function AddModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation(['settings-servers', 'common']);
  const [name, setName] = useState('');
  const [out, setOut] = useState<{ name: string; command: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const close = () => {
    setOut(null);
    setName('');
    setError(null);
    onClose();
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setOut(await api<{ name: string; command: string }>('/servers', { method: 'POST', body: { name } }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={close} title={t('add.title')}>
      {out ? (
        <div className="space-y-4">
          <Notice tone="warn">{t('add.secret')}</Notice>
          <Field label={t('add.runAsRoot', { name: out.name })} hint={t('add.runHint')}>
            <CodeBlock lang="bash" wrap code={out.command} />
          </Field>
          <div className="flex justify-end">
            <Button variant="primary" onClick={close}>
              {t('add.done')}
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <Field label={t('common:fields.name')} hint={t('add.nameHint')}>
            <input value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="node-2" />
          </Field>
          <div className="text-sm text-muted">{t('add.requirements')}</div>
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={close}>
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={!name.trim()}>
              {t('common:actions.add')}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
