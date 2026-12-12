// i18n-pending: settings-servers — strings here are not translated yet; translate them, then delete this line.
import { useState, type FormEvent } from 'react';
import { api, fmtBytes } from '../api.ts';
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
  Spinner,
  StatusPill,
  usePoll,
} from '../ui.tsx';
import { CodeBlock } from '../CodeBlock.tsx';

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
const when = (iso: string | null) =>
  iso
    ? new Date(iso.replace(' ', 'T') + (iso.includes('Z') ? '' : 'Z')).toLocaleString('tr-TR', {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : 'hiç';
const uptime = (sec: number) => {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  return d ? `${d} gün${h ? ` ${h} saat` : ''}` : h ? `${h} saat` : `${Math.max(1, Math.floor(sec / 60))} dk`;
};
// A server card's identity colour while online (the service teal); state colours come from the tokens.
const ONLINE = KIND_COLOR.service;
const OFFLINE = 'var(--idle)';
const levelColor = (p: number) => (p > 85 ? 'var(--bad)' : p > 65 ? 'var(--warn)' : 'var(--accent-line)');

export function ServersPage() {
  const { data, error, reload } = usePoll(() => api<Data>('/servers'), 10_000);
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<{ id: number; current: string } | null>(null);
  if (!data) return <LoadGate error={error} onRetry={reload} />;
  return (
    <SettingsSection
      wide
      plain
      title="Sunucular"
      desc="Başka sunucuları bu panele bağla: kapasite ekler ya da iş yükünü ayırır. Port, VPN ya da firewall ayarı gerekmez."
      aside={
        <Button variant="primary" onClick={() => setAdding(true)}>
          + Sunucu ekle
        </Button>
      }
    >
      <div className="space-y-5">
        <div className="grid gap-4 lg:grid-cols-2">
          <ServerCard
            name={data.main.name}
            main={data.main.named}
            state="online"
            subtitle={
              [data.main.proxyMode !== 'none' && data.main.proxyMode].filter(Boolean).join(' · ') ||
              'Hangar paneli burada'
            }
            host={data.main.host}
            onRename={() => setRenaming({ id: 0, current: data.main.named ? data.main.name : '' })}
          />
          {data.servers.map((s) => (
            <JoinedCard key={s.id} s={s} reload={reload} onRename={() => setRenaming({ id: s.id, current: s.name })} />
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
              <div className="mt-3 text-sm font-medium">Sunucu ekle</div>
              <div className="mt-0.5 text-xs text-muted">
                Tek komutla bağlanır; kapasite ekler ya da iş yükünü ayırır.
              </div>
            </div>
          </button>
        </div>
        {data.servers.length > 0 && (
          <Notice>
            Sunucular birbirini izler. Biri 3 dakikadan uzun ulaşılamazsa Bildirimler'deki kanallardan haber verilir.
          </Notice>
        )}
        <AddModal open={adding} onClose={() => (setAdding(false), reload())} />
        <RenameModal value={renaming} onClose={() => setRenaming(null)} onDone={() => (setRenaming(null), reload())} />
      </div>
    </SettingsSection>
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
  const text =
    state === 'online'
      ? 'Çevrimiçi'
      : state === 'offline'
        ? `Çevrimdışı · ${when(lastSeen ?? null)}`
        : 'Bağlanmayı bekliyor';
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
                <span className="rounded-pill border border-line px-2 py-0.5 text-[10.5px] text-muted">Ana sunucu</span>
              )}
            </div>
            <div className="truncate text-[13px] text-muted">{subtitle}</div>
          </div>
        </div>
        <StatePill state={state} lastSeen={lastSeen} />
      </div>
      {host ? (
        <div className="relative mt-5 mb-5 grid grid-cols-3 gap-3">
          <Ring label="CPU" pct={host.cpuPercent} detail={`${host.cpus} çekirdek`} />
          <Ring
            label="Bellek"
            pct={(host.memUsed / host.memTotal) * 100}
            detail={`${fmtBytes(host.memUsed)} / ${fmtBytes(host.memTotal)}`}
          />
          <Ring
            label="Disk"
            pct={(host.diskUsed / host.diskTotal) * 100}
            detail={`${fmtBytes(host.diskUsed)} / ${fmtBytes(host.diskTotal)}`}
          />
        </div>
      ) : (
        <div className="relative mt-5 mb-5 flex flex-1 items-center rounded-inner border border-dashed border-line p-4 text-sm text-muted">
          {state === 'pending'
            ? 'Ekleme komutunu bu sunucuda root olarak çalıştır; bağlanınca burada görünür.'
            : 'Sunucuya ulaşılamıyor; ölçümler bağlanınca görünür.'}
        </div>
      )}
      <div className="relative mt-auto flex items-center justify-between gap-3 border-t border-line pt-3">
        <div className="min-w-0 truncate text-xs text-muted">
          {host ? `Açık ${uptime(host.uptimeSeconds)} · yük ${host.load[0]?.toFixed(2) ?? '—'}` : ' '}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {version}
          <IconButton title="Adını değiştir" onClick={onRename}>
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
            <IconButton title="Panelden çıkar" onClick={onRemove} danger loading={removing}>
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
  const [busy, setBusy] = useState<'update' | 'remove' | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const act = async (k: 'update' | 'remove') => {
    if (
      k === 'remove' &&
      !(await ask({
        title: `“${s.name}” panelden çıkarılsın mı?`,
        body: 'Sunucu artık bağlanamaz; üzerinde çalışanlar silinmez.',
        confirm: 'Çıkar',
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
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const i = s.info;
  const state = !s.lastSeen ? 'pending' : s.online ? 'online' : 'offline';
  const subtitle = s.lastSeen
    ? [i.hostname, i.arch && (ARCH[i.arch] ?? i.arch), i.proxyMode, s.lastIp].filter(Boolean).join(' · ')
    : 'Henüz bağlanmadı';
  const version =
    s.online && !s.upToDate ? (
      <Button className="!px-2.5 !py-1 text-xs" loading={busy === 'update'} onClick={() => act('update')}>
        Güncelle
      </Button>
    ) : s.online ? (
      <span className="mr-1 text-xs text-muted">Güncel</span>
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
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={!!value} onClose={() => (setFor(null), onClose())} title="Sunucunun adı">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Ad" hint="Küçük harf, rakam ve tire. Yapay zekâ araçları sunucuyu bu adla seçer.">
          <input value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="ör. ana, edge-1" />
        </Field>
        <ErrorBox error={err} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => (setFor(null), onClose())}>
            Vazgeç
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!name.trim()}>
            Kaydet
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function AddModal({ open, onClose }: { open: boolean; onClose: () => void }) {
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
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={close} title="Sunucu ekle">
      {out ? (
        <div className="space-y-4">
          <Notice tone="warn">
            Komut bu sunucuya özel bir anahtar içerir ve yalnızca şimdi gösterilir. Kimseyle paylaşma.
          </Notice>
          <Field
            label={`"${out.name}" sunucusunda root olarak çalıştır`}
            hint="Kurulum birkaç dakika sürer. Sunucu bağlanınca listede yeşil görünür."
          >
            <CodeBlock lang="bash" wrap code={out.command} />
          </Field>
          <div className="flex justify-end">
            <Button variant="primary" onClick={close}>
              Tamam
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <Field label="Ad" hint="Küçük harf, rakam ve tire.">
            <input value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="node-2" />
          </Field>
          <div className="text-sm text-muted">
            Gerekenler: Linux, Docker Compose 2.24+ ve bu panele HTTPS erişimi. Sunucuda nginx varsa onunla çalışır,
            yoksa Caddy kurulur.
          </div>
          <ErrorBox error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={close}>
              Vazgeç
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={!name.trim()}>
              Ekle
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
