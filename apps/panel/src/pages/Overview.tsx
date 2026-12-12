// Overview: the Hangar map. The server sits in the middle; Supabase
// projects, apps, services and the other systems on the server orbit it.
// Lines show real links (an app -> its Supabase project and databases).
// Ready-made web apps (Umami… template services with category "app") are
// shown and counted as apps; the other services are infrastructure.
// Grouped resources (a product made of several apps/services/projects) are
// one node per group per server; its members are listed when it is selected.
// Glass panels float over the map: server vitals on the left, the selected
// thing on the right, layers at the bottom.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router';
import { api, errorText, fmtMem, type Project } from '../api.ts';
import { formatDate, formatList, formatMb, formatNumber, formatPercent, memParts } from '../i18n/format.ts';
import {
  Button,
  Dot,
  EmptyState,
  ErrorState,
  Loading,
  Modal,
  StatusBadge,
  statusColor,
  usePoll,
  isReadyApp,
  servicePath,
} from '../ui.tsx';
import { BrandGlyph, BrandLogo, hasBrand } from '../brands.tsx';
import { glowColor } from '../theme.tsx';
import {
  GROUP_COLOR,
  GroupIcon,
  GroupsManager,
  NewGroupModal,
  SuggestionRow,
  groupPath,
  memberKind,
  memberPath,
  type GroupRef,
  type GroupsData,
  type MemberType,
} from '../Groups.tsx';

export type Host = {
  cpuPercent: number;
  cpus: number;
  memTotal: number;
  memUsed: number;
  memAvailable: number;
  swapTotal: number;
  swapUsed: number;
  load: number[];
  uptimeSeconds: number;
  diskTotal: number;
  diskUsed: number;
  diskFree: number;
};
type GroupType = 'supabase' | 'app' | 'service' | 'hangar' | 'other';
// category: a service's template category ("app": a ready-made web app).
type Group = {
  type: GroupType;
  name: string;
  label: string;
  memBytes: number;
  cpu: number;
  containers: number;
  category?: string;
};
type Point = { t: number; cpu: number; mem: number; disk: number; load: number };
type ServerView = {
  id: number;
  name: string;
  online: boolean;
  arch: string | null;
  lastSeen: string | null;
  host: Host | null;
  groups: Group[];
  history?: Point[];
};
type Overview = {
  mainName?: string;
  servers?: ServerView[];
  host: Host;
  groups: Group[];
  history: Point[];
  counts: {
    projects: number;
    projectsRunning: number;
    apps: number;
    appsLive: number;
    services?: number;
    servicesRunning?: number;
    users: number;
  };
  lastNightlyBackup: { status: string; finished_at: string; message: string } | null;
  deploys: { current: { appId: number } | null; queued: number };
  problems: { key: string; reason: string; since: string }[];
};
type AppRow = {
  server?: number | null;
  slug: string;
  name: string;
  status: string;
  domain: string | null;
  supabaseProject: string | null;
  services?: string[];
  building: boolean;
  framework?: string | null;
  group?: GroupRef | null;
};
type ServiceRow = {
  server?: number | null;
  slug: string;
  name: string;
  status: string;
  template: string;
  templateName: string;
  category: string;
  domain: string | null;
  group?: GroupRef | null;
};

type Kind = 'group' | 'supabase' | 'app' | 'service' | 'other';
type Node = {
  id: string;
  kind: Kind;
  slug: string;
  name: string;
  sub: string;
  status: string;
  mem: number;
  cpu: number;
  containers: number;
  problem: string | null;
  to: string | null;
  links: string[];
  brand: string | null; // logo id (brands.tsx); 'hangar' for Hangar itself
  hub: number; // server: 0 = the main one
  // A ready-made web app: kind 'app', but a service underneath (id service:<slug>, /services API).
  ready?: boolean;
  // Groups: the member nodes on this hub and how many members it has in all (every server).
  members?: Node[];
  total?: number;
  x: number;
  y: number;
  r: number;
};

// Identity colours (validated categorical palette, dark steps). Status uses
// its own reserved colours (lime / amber / red / grey), always with a label.
// The label is overview:kinds.<kind>.
const KIND: Record<Kind | 'hangar' | 'os', { color: string }> = {
  group: { color: GROUP_COLOR },
  supabase: { color: '#338ced' },
  app: { color: '#e76624' },
  service: { color: '#00a888' },
  hangar: { color: '#d28e05' },
  other: { color: '#e24d8b' },
  os: { color: '#5b615e' },
};

// The states common:status has a label for; any other one is shown as it is.
const KNOWN_STATUS = [
  'creating',
  'deleting',
  'error',
  'restoring',
  'running',
  'starting',
  'stopped',
  'stopping',
  'upgrading',
] as const;
type KnownStatus = (typeof KNOWN_STATUS)[number];
const isKnownStatus = (s: string): s is KnownStatus => (KNOWN_STATUS as readonly string[]).includes(s);

const pct = (a: number, b: number) => (b ? (100 * a) / b : 0);
// Uptime in whole days, or in hours (at least one) below a day.
const uptimeParts = (s: number) =>
  s >= 86400
    ? ({ unit: 'days', count: Math.floor(s / 86400) } as const)
    : ({ unit: 'hours', count: Math.max(1, Math.floor(s / 3600)) } as const);
const appStatus = (s: string, building: boolean) =>
  building || s === 'building'
    ? 'starting'
    : s === 'live'
      ? 'running'
      : s === 'failed'
        ? 'error'
        : s === 'new'
          ? 'creating'
          : s;
const gb = (b: number) => formatNumber(b / 1024 ** 3, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const problemNode = (key: string) => (key.startsWith('project:') ? `supabase:${key.slice(8)}` : key);
// A resource that is in a group is shown as its group's node.
const resolveNode = (nodes: Node[], id: string) =>
  nodes.some((n) => n.id === id) ? id : (nodes.find((n) => n.members?.some((m) => m.id === id))?.id ?? id);
// The worst state among a group's members (its status dot).
const RANK: Record<string, number> = {
  error: 5,
  deleting: 4,
  stopped: 3,
  starting: 2,
  creating: 2,
  restoring: 2,
  upgrading: 2,
  stopping: 2,
  running: 0,
};
const worst = (list: string[]) =>
  list.reduce((w, x) => ((RANK[x] ?? 1) > (RANK[w] ?? 1) ? x : w), list[0] ?? 'running');
// A member's node id (a ready-made app keeps its service id).
const memberId = (m: { type: MemberType; slug: string }) => `${m.type === 'project' ? 'supabase' : m.type}:${m.slug}`;

function Icon({ kind, size = 14, color = 'currentColor' }: { kind: Kind; size?: number; color?: string }) {
  if (kind === 'group') return <GroupIcon size={size} color={color} />;
  const p = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: color,
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  if (kind === 'supabase')
    return (
      <svg {...p}>
        <path d="M13 3 5 14h7l-1 7 8-11h-7z" />
      </svg>
    );
  if (kind === 'app')
    return (
      <svg {...p}>
        <rect x="3" y="5" width="18" height="14" rx="3" />
        <path d="M3 9h18" />
      </svg>
    );
  if (kind === 'service')
    return (
      <svg {...p}>
        <ellipse cx="12" cy="6" rx="7" ry="3" />
        <path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3" />
      </svg>
    );
  return (
    <svg {...p}>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
    </svg>
  );
}

const HANGAR_PATH = 'M6.5 24V17a9.5 9.5 0 0 1 19 0v7M12 24v-5h8v5';

// Logo inside the map (centred on the node).
function NodeGlyph({ n, size }: { n: Node; size: number }) {
  if (n.brand === 'hangar')
    return (
      <g transform={`translate(${-size / 2},${-size / 2}) scale(${size / 32})`}>
        <path
          d={HANGAR_PATH}
          fill="none"
          stroke="var(--map-hangar)"
          strokeWidth={3}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    );
  if (n.brand) return <BrandGlyph id={n.brand} size={size} />;
  return (
    <g transform={`translate(${-size / 2},${-size / 2})`}>
      <Icon kind={n.kind} size={size} color={KIND[n.kind].color} />
    </g>
  );
}

function NodeIcon({ n, size }: { n: Node; size: number }) {
  if (n.brand === 'hangar')
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
        <path
          d={HANGAR_PATH}
          fill="none"
          stroke="var(--map-hangar)"
          strokeWidth={3}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  if (n.brand) return <BrandLogo id={n.brand} size={size} />;
  return <Icon kind={n.kind} size={size} color={KIND[n.kind].color} />;
}

// The server: a glass orb inside three glowing gauges (CPU, RAM, disk) that
// are open at the bottom, where the values sit, and a bezel of ticks that
// light up with the CPU.
function Core({ cx, cy, host, memP, diskP }: { cx: number; cy: number; host: Host; memP: number; diskP: number }) {
  const { t } = useTranslation('overview');
  const START = 135; // degrees, clockwise through the top to 405
  const SWEEP = 270;
  const pt = (r: number, deg: number) =>
    [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)] as const;
  const arcPath = (r: number, from: number, to: number) => {
    const [x0, y0] = pt(r, from);
    const [x1, y1] = pt(r, to);
    return `M${x0.toFixed(2)},${y0.toFixed(2)} A${r},${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x1.toFixed(2)},${y1.toFixed(2)}`;
  };
  const clamp = (p: number) => Math.min(100, Math.max(0, p));
  const gauges = [
    { key: 'cpu', r: 122, w: 9, p: host.cpuPercent, grad: 'g-cpu', glow: 'var(--accent)' },
    { key: 'ram', r: 106, w: 9, p: memP, grad: 'g-ram', glow: 'var(--cyan)' },
    { key: 'disk', r: 91, w: 5, p: diskP, grad: 'g-disk', glow: 'var(--text-strong)' },
  ];
  const TICKS = 72;
  const litTicks = Math.round((clamp(host.cpuPercent) / 100) * TICKS);
  const upt = uptimeParts(host.uptimeSeconds);
  const up = t(`core.${upt.unit}`, { count: upt.count });
  return (
    <g>
      <defs>
        <radialGradient id="orb" cx="40%" cy="28%" r="85%">
          <stop offset="0" stopColor="var(--map-core-1)" />
          <stop offset="0.5" stopColor="var(--map-core-2)" />
          <stop offset="1" stopColor="var(--map-core-3)" />
        </radialGradient>
        <radialGradient id="orb-rim" cx="50%" cy="50%" r="50%">
          <stop offset="0.8" stopColor="var(--map-rim)" stopOpacity="0" />
          <stop offset="1" stopColor="var(--map-rim)" stopOpacity="var(--map-rim-opacity)" />
        </radialGradient>
        <linearGradient id="g-cpu" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="var(--gauge-cpu-a)" />
          <stop offset="1" stopColor="var(--gauge-cpu-b)" />
        </linearGradient>
        <linearGradient id="g-ram" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="var(--gauge-ram-a)" />
          <stop offset="1" stopColor="var(--gauge-ram-b)" />
        </linearGradient>
        <linearGradient id="g-disk" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="var(--gauge-disk-a)" />
          <stop offset="1" stopColor="var(--gauge-disk-b)" />
        </linearGradient>
        <linearGradient id="sweep" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="var(--map-sweep-a)" stopOpacity="0" />
          <stop offset="1" stopColor="var(--map-sweep-b)" stopOpacity="0.95" />
        </linearGradient>
        <filter id="core-blur" x="-60%" y="-60%" width="220%" height="220%">
          <feGaussianBlur stdDeviation="22" />
        </filter>
        <filter id="arc-glow" x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="4" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {/* soft light behind */}
      <circle cx={cx - 18} cy={cy - 14} r={104} fill="var(--accent)" opacity={0.09} filter="url(#core-blur)" />
      <circle cx={cx + 26} cy={cy + 22} r={86} fill="var(--cyan)" opacity={0.07} filter="url(#core-blur)" />

      {/* satellites */}
      <g style={{ transformOrigin: `${cx}px ${cy}px`, animation: 'hangar-spin 80s linear infinite' }}>
        <circle cx={cx} cy={cy} r={160} fill="none" stroke="var(--map-ring)" />
        {[20, 140, 260].map((d) => {
          const [x, y] = pt(160, d);
          return <circle key={d} cx={x} cy={y} r={2.2} fill="var(--map-satellite)" opacity={0.8} />;
        })}
      </g>

      {/* bezel: CPU in ticks */}
      {Array.from({ length: TICKS }, (_, i) => {
        const deg = START + (SWEEP * i) / (TICKS - 1);
        const major = i % 9 === 0;
        const [x0, y0] = pt(major ? 136 : 138, deg);
        const [x1, y1] = pt(144, deg);
        const on = i < litTicks;
        return (
          <line
            key={i}
            x1={x0}
            y1={y0}
            x2={x1}
            y2={y1}
            stroke={on ? 'var(--map-tick-on)' : 'var(--map-tick)'}
            strokeOpacity={on ? 0.55 + 0.45 * (i / TICKS) : 1}
            strokeWidth={major ? 1.6 : 1}
            strokeLinecap="round"
          />
        );
      })}

      {/* gauges */}
      {gauges.map((g) => {
        const p = clamp(g.p);
        const end = START + (SWEEP * Math.max(p, 0.6)) / 100;
        const [kx, ky] = pt(g.r, end);
        return (
          <g key={g.key}>
            <path
              d={arcPath(g.r, START, START + SWEEP)}
              fill="none"
              stroke="var(--gauge-track)"
              strokeWidth={g.w}
              strokeLinecap="round"
            />
            <path
              d={arcPath(g.r, START, end)}
              fill="none"
              stroke={`url(#${g.grad})`}
              strokeWidth={g.w}
              strokeLinecap="round"
              filter="url(#arc-glow)"
              style={{ transition: 'd .6s' }}
            />
            <circle cx={kx} cy={ky} r={g.w / 2 + 2.5} fill={g.glow} opacity={0.25} />
            <circle cx={kx} cy={ky} r={g.w / 2 - 1.2} fill="var(--gauge-knob)" />
          </g>
        );
      })}

      {/* the orb */}
      <circle cx={cx} cy={cy} r={74} fill="url(#orb)" />
      <circle cx={cx} cy={cy} r={74} fill="url(#orb-rim)" />
      <circle cx={cx} cy={cy} r={74} fill="none" stroke="var(--map-orb-line)" />
      <circle cx={cx} cy={cy} r={66} fill="none" stroke="var(--map-ring-2)" />
      <g style={{ transformOrigin: `${cx}px ${cy}px`, animation: 'hangar-spin 6s linear infinite' }}>
        <path d={arcPath(74, -100, -10)} fill="none" stroke="url(#sweep)" strokeWidth={1.8} strokeLinecap="round" />
      </g>
      <ellipse cx={cx - 22} cy={cy - 42} rx={30} ry={10} fill="var(--map-shine)" opacity={0.05} />

      <g transform={`translate(${cx - 9},${cy - 47}) scale(0.56)`}>
        <path
          d={HANGAR_PATH}
          fill="none"
          stroke="var(--map-hangar)"
          strokeWidth={3}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
      <text
        x={cx}
        y={cy + 13}
        textAnchor="middle"
        fill="var(--text)"
        fontSize={46}
        fontWeight={200}
        letterSpacing="-0.05em"
      >
        {Math.round(host.cpuPercent)}
        <tspan fontSize={17} fill="var(--muted)" dx={2}>
          %
        </tspan>
      </text>
      <text
        x={cx}
        y={cy + 33}
        textAnchor="middle"
        fill="var(--accent-text)"
        fontSize={9}
        fontWeight={600}
        letterSpacing="0.18em"
      >
        {t('cpu')}
      </text>

      {/* values in the opening */}
      {[
        { t: t('core.ram'), v: formatPercent(memP / 100), c: 'var(--cyan)', dx: -46 },
        { t: t('core.disk'), v: formatPercent(diskP / 100), c: 'var(--text)', dx: 0 },
        { t: t('core.up'), v: up, c: 'var(--map-uptime)', dx: 46 },
      ].map((x) => (
        <g key={x.t}>
          <text
            x={cx + x.dx}
            y={cy + 104}
            textAnchor="middle"
            fill="var(--muted)"
            fontSize={8}
            fontWeight={600}
            letterSpacing="0.16em"
          >
            {x.t}
          </text>
          <text x={cx + x.dx} y={cy + 120} textAnchor="middle" fill={x.c} fontSize={13.5} fontWeight={500}>
            {x.v}
          </text>
        </g>
      ))}
    </g>
  );
}

function Panel({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`glass rounded-card p-5 ${className}`}>{children}</div>;
}

function Spark({
  points,
  value,
  color,
  height = 38,
}: {
  points: Point[];
  value: (p: Point) => number;
  color: string;
  height?: number;
}) {
  const { t } = useTranslation('overview');
  const W = 220;
  if (points.length < 2)
    return (
      <div className="text-[11px] text-muted" style={{ height }}>
        {t('spark.collecting')}
      </div>
    );
  const max = Math.max(10, ...points.map(value)) * 1.1;
  const xs = (i: number) => (i / (points.length - 1)) * W;
  const ys = (v: number) => height - 2 - (v / max) * (height - 4);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${xs(i).toFixed(1)},${ys(value(p)).toFixed(1)}`).join(' ');
  const id = `g${color.replace(/[^a-z0-9]/gi, '')}`;
  return (
    <svg
      viewBox={`0 0 ${W} ${height}`}
      preserveAspectRatio="none"
      className="block w-full"
      style={{ height }}
      aria-hidden
    >
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity="0.35" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line} L${W},${height} L0,${height} Z`} fill={`url(#${id})`} />
      <path
        d={line}
        fill="none"
        stroke={color}
        strokeWidth={1.6}
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Vital({
  label,
  value,
  unit,
  sub,
  warn,
  children,
}: {
  label: string;
  value: string;
  unit?: string;
  sub?: string;
  warn?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between">
        <span className="eyebrow">{label}</span>
        {sub && <span className="text-[11px] text-muted tabular-nums">{sub}</span>}
      </div>
      <div className={`num text-[40px] leading-none ${warn ? 'text-[var(--warn)]' : ''}`}>
        {value}
        {unit && <span className="ml-0.5 text-lg text-muted">{unit}</span>}
      </div>
      {children}
    </div>
  );
}

// Measures the element once it is mounted (it is not there while loading).
function useSize<T extends HTMLElement>() {
  const [el, setEl] = useState<T | null>(null);
  const [size, setSize] = useState({ w: typeof window === 'undefined' ? 1200 : window.innerWidth - 32, h: 760 });
  useEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, size] as const;
}

// Around the orbit, clockwise from the top right: groups, apps (right),
// services (bottom), Supabase projects (left); other systems on top. Each kind gets
// an arc in proportion to how many it has; crowded arcs zigzag between two
// rings so labels do not collide.
function place(nodes: Node[], cx: number, cy: number, rx: number, ry: number) {
  const order: Kind[] = ['group', 'app', 'service', 'supabase'];
  const others = nodes.filter((n) => n.kind === 'other');
  const top = others.length ? 64 : 0;
  const span = 360 - top;
  const start = -90 + top / 2; // just right of the top
  const weights = order.map((k) => {
    const c = nodes.filter((n) => n.kind === k).length;
    return c ? c + 1.2 : 0;
  });
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const gap = 8;
  let a = start + gap / 2;
  const usable = span - gap * order.length;
  order.forEach((k, idx) => {
    const list = nodes.filter((n) => n.kind === k);
    const width = (usable * weights[idx]) / total;
    lay(list, a, a + width);
    a += width + (weights[idx] ? gap : 0);
  });
  lay(others, -90 - top / 2 + 4, -90 + top / 2 - 4, 1.1);

  function lay(list: Node[], a0: number, a1: number, scale = 1) {
    if (!list.length) return;
    const step = list.length > 1 ? (a1 - a0) / list.length : 0;
    // Approximate arc length between neighbours on the ellipse.
    const spacing = ((Math.abs(step) * Math.PI) / 180) * ((rx + ry) / 2);
    const zig = list.length > 2 && spacing < 92;
    list.forEach((n, i) => {
      const deg = list.length === 1 ? (a0 + a1) / 2 : a0 + step * (i + 0.5);
      const t = (deg * Math.PI) / 180;
      const f = scale * (zig && i % 2 === 1 ? 0.8 : 1);
      n.x = cx + Math.cos(t) * rx * f;
      n.y = cy + Math.sin(t) * ry * f;
    });
  }
}

export function OverviewPage() {
  const { t } = useTranslation(['overview', 'common']);
  const navigate = useNavigate();
  const [hours, setHours] = useState(24);
  const ov = usePoll(() => api<Overview>(`/overview?hours=${hours}`), 20_000, [hours]);
  const lists = usePoll(
    () =>
      Promise.all([
        api<{ projects: Project[] }>('/projects'),
        api<{ apps: AppRow[] }>('/apps'),
        api<{ services: ServiceRow[] }>('/services').catch(() => ({ services: [] as ServiceRow[] })),
      ]),
    15_000,
  );
  const [ref, size] = useSize<HTMLDivElement>();
  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Set<Kind>>(new Set());
  // Which server(s) the map shows: 'all' or one server (0 = main). Kept across visits.
  const [view, setViewState] = useState<'all' | number>(() => {
    const v = localStorage.getItem('hangar.overview.view');
    return v === null || v === 'all' ? 'all' : Number(v);
  });
  const setView = (v: 'all' | number) => {
    localStorage.setItem('hangar.overview.view', String(v));
    setSelected(null);
    setViewState(v);
  };

  const wide = size.w >= 1024;
  const roomy = size.w >= 1360;
  const leftPad = wide ? (roomy ? 336 : 290) : 0;
  const rightPad = wide ? (roomy ? 372 : 318) : 0;
  const mapH = wide ? size.h : 560;
  const free = size.w - leftPad - rightPad;
  // With more than one server a switcher sits on top: the map moves down a little.
  const bar = (ov.data?.servers?.length ?? 0) > 0 ? 26 : 0;
  const cx = leftPad + free / 2;
  const cy = mapH / 2 - (wide ? 30 : 0) + bar;
  const rx = Math.max(140, Math.min(free / 2 - 60, 440));
  const ry = Math.max(150, Math.min(mapH / 2 - (wide ? 122 : 100) - bar, 290));
  const coreK = Math.max(0.5, Math.min(1, Math.min(rx, ry) / 270));

  // Servers: the main one plus joined ones (optional). One hub each.
  const hubs = useMemo(() => {
    if (!ov.data)
      return [] as {
        id: number;
        name: string;
        online: boolean;
        arch: string | null;
        host: Host;
        groups: Group[];
        history: Point[];
      }[];
    const blank: Host = {
      cpuPercent: 0,
      cpus: 0,
      memTotal: 0,
      memUsed: 0,
      memAvailable: 0,
      swapTotal: 0,
      swapUsed: 0,
      load: [0, 0, 0],
      uptimeSeconds: 0,
      diskTotal: 0,
      diskUsed: 0,
      diskFree: 0,
    };
    return [
      {
        id: 0,
        name: ov.data.mainName ?? t('hub.mainServer'),
        online: true,
        arch: null,
        host: ov.data.host,
        groups: ov.data.groups,
        history: ov.data.history,
      },
      ...(ov.data.servers ?? []).map((s) => ({
        id: s.id,
        name: s.name,
        online: s.online,
        arch: s.arch,
        host: s.host ?? blank,
        groups: s.groups,
        history: s.history ?? [],
      })),
    ];
  }, [ov.data, t]);
  const multi = hubs.length > 1;
  const current = view === 'all' || !hubs.some((x) => x.id === view) ? (multi ? 'all' : 0) : view;
  // A click on the background (or Escape) steps back: first the open card,
  // then from one server to all of them.
  const back = () => {
    if (selected) setSelected(null);
    else if (multi && current !== 'all') setView('all');
  };
  const backRef = useRef(back);
  backRef.current = back;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest('input, textarea, select, [contenteditable="true"]')) return;
      // An open dialog or menu takes Escape for itself.
      if (document.querySelector('[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"]')) return;
      backRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const nodes = useMemo(() => {
    if (!ov.data || !lists.data) return [] as Node[];
    const [{ projects }, { apps }, { services }] = lists.data;
    const groupsOf = (hub: number) =>
      hub === 0 ? ov.data!.groups : (ov.data!.servers?.find((x) => x.id === hub)?.groups ?? []);
    let hubNow = 0;
    const g = (type: GroupType, name: string) => groupsOf(hubNow).find((x) => x.type === type && x.name === name);
    const problem = (key: string) => ov.data!.problems.find((p) => p.key === key)?.reason ?? null;
    const r = (mem: number) => 15 + Math.min(17, Math.sqrt(mem / 1024 ** 2) / 2.4);
    const make = (
      kind: Kind,
      slug: string,
      name: string,
      sub: string,
      status: string,
      gr: Group | undefined,
      prob: string | null,
      to: string | null,
      links: string[] = [],
    ): Node => ({
      id: `${kind}:${slug}`,
      kind,
      slug,
      name,
      sub,
      status,
      mem: gr?.memBytes ?? 0,
      cpu: gr?.cpu ?? 0,
      containers: gr?.containers ?? 0,
      problem: prob,
      to,
      links,
      brand: kind === 'supabase' ? 'supabase' : null,
      hub: hubNow,
      x: 0,
      y: 0,
      r: r(gr?.memBytes ?? 0),
    });
    const out: Node[] = [];
    for (const p of projects) {
      hubNow = p.server ?? 0;
      out.push(
        make(
          'supabase',
          p.slug,
          p.name,
          p.domain ?? p.slug,
          p.status,
          g('supabase', p.slug),
          problem(`project:${p.slug}`),
          `/projects/${p.slug}`,
        ),
      );
    }
    for (const s of services) {
      hubNow = s.server ?? 0;
      const ready = isReadyApp(s);
      const n = make(
        ready ? 'app' : 'service',
        s.slug,
        s.name,
        ready ? (s.domain ?? s.templateName) : s.templateName,
        s.status,
        g('service', s.slug),
        problem(`service:${s.slug}`),
        servicePath(s),
      );
      // The id stays service:<slug>: problems and links name services that way.
      n.id = `service:${s.slug}`;
      n.ready = ready;
      n.brand = hasBrand(s.template) ? s.template : null;
      out.push(n);
    }
    for (const a of apps) {
      hubNow = a.server ?? 0;
      const n = make(
        'app',
        a.slug,
        a.name,
        a.domain ?? a.slug,
        appStatus(a.status, a.building),
        g('app', a.slug),
        problem(`app:${a.slug}`),
        `/apps/${a.slug}`,
        [
          ...(a.supabaseProject ? [`supabase:${a.supabaseProject}`] : []),
          ...(a.services ?? []).map((s) => `service:${s}`),
        ],
      );
      n.brand = hasBrand(a.framework) ? a.framework : null;
      out.push(n);
    }
    // Grouped resources become one node per group per server (the hub is part
    // of the id: a group with members on two servers has a node on each).
    const groupOf = new Map<string, GroupRef>();
    for (const p of projects as (Project & { group?: GroupRef | null })[])
      if (p.group) groupOf.set(`supabase:${p.slug}`, p.group);
    for (const s of services) if (s.group) groupOf.set(`service:${s.slug}`, s.group);
    for (const a of apps) if (a.group) groupOf.set(`app:${a.slug}`, a.group);
    const totals = new Map<string, number>();
    for (const g of groupOf.values()) totals.set(g.slug, (totals.get(g.slug) ?? 0) + 1);
    const alias = new Map<string, string>();
    const groupNodes = new Map<string, Node>();
    const kept: Node[] = [];
    for (const n of out) {
      const gr = groupOf.get(n.id);
      if (!gr) {
        kept.push(n);
        continue;
      }
      const id = `group:${n.hub}:${gr.slug}`;
      alias.set(n.id, id);
      let gn = groupNodes.get(id);
      if (!gn) {
        hubNow = n.hub;
        gn = {
          ...make('group', gr.slug, gr.name, '', 'running', undefined, null, null),
          id,
          members: [],
          total: totals.get(gr.slug) ?? 0,
        };
        groupNodes.set(id, gn);
        kept.push(gn);
      }
      gn.members!.push(n);
      gn.mem += n.mem;
      gn.cpu += n.cpu;
      gn.containers += n.containers;
      if (!gn.problem && n.problem) gn.problem = n.problem;
    }
    for (const gn of groupNodes.values()) {
      gn.status = worst(gn.members!.map((m) => m.status));
      gn.sub = t('node.resources', { count: gn.members!.length });
      gn.r = r(gn.mem) + 3;
    }
    // Links between members are inside the group; links to and from members go to the group's node.
    // (A group with members on two servers is not linked to itself across them.)
    const sameGroup = (n: Node, l: string) =>
      n.kind === 'group' && l.startsWith('group:') && l.slice(l.indexOf(':', 6) + 1) === n.slug;
    for (const n of kept)
      n.links = [
        ...new Set((n.members ? n.members.flatMap((m) => m.links) : n.links).map((l) => alias.get(l) ?? l)),
      ].filter((l) => l !== n.id && !sameGroup(n, l));
    out.length = 0;
    out.push(...kept);
    for (const hub of [0, ...(ov.data.servers ?? []).map((x) => x.id)]) {
      hubNow = hub;
      const others = groupsOf(hub)
        .filter((x) => x.type === 'other' || x.type === 'hangar')
        .sort((a, b) => b.memBytes - a.memBytes)
        .slice(0, 7);
      for (const o of others) {
        // The server is part of the id: every server has its own "Hangar" (and maybe same-named stacks).
        const n = make(
          'other',
          `${hub}-${o.type}-${o.name}`,
          o.label,
          o.type === 'hangar' ? 'Hangar' : t('node.containers', { count: o.containers }),
          'running',
          o,
          null,
          null,
        );
        n.r = 11 + Math.min(10, Math.sqrt(o.memBytes / 1024 ** 2) / 4);
        n.brand = o.type === 'hangar' ? 'hangar' : 'docker';
        out.push(n);
      }
    }
    return out;
  }, [ov.data, lists.data, t]);

  // Where each hub sits: one at the centre, or all of them side by side. The
  // positions change with the view and everything glides there (CSS).
  const layout = useMemo(() => {
    const m = new Map<number, { x: number; y: number; rx: number; ry: number; k: number; on: boolean }>();
    if (current !== 'all') {
      const i = hubs.findIndex((x) => x.id === current);
      hubs.forEach((hb, j) => {
        const off = j === i ? 0 : j < i ? -1 : 1;
        m.set(hb.id, { x: cx + off * size.w, y: cy, rx, ry, k: coreK, on: j === i });
      });
      return m;
    }
    const n = hubs.length;
    const cols = wide ? Math.min(n, 3) : 1;
    const rows = Math.ceil(n / cols);
    const top = wide ? 56 : 40;
    const rowH = (mapH - top - (wide ? 70 : 20)) / rows;
    // Busier servers get wider columns (within a row).
    const count = (id: number) => nodes.filter((x) => x.hub === id && !hidden.has(x.kind)).length;
    const width = wide ? free : size.w;
    for (let r = 0; r < rows; r++) {
      const row = hubs.slice(r * cols, r * cols + cols);
      const w = row.map((hb) => 1 + Math.sqrt(count(hb.id)) / 2.2);
      const total = w.reduce((a, b) => a + b, 0);
      let x0 = wide ? leftPad : 0;
      row.forEach((hb, j) => {
        const colW = (width * w[j]) / total;
        const hrx = Math.max(110, Math.min(colW / 2 - 58, 340));
        const hry = Math.max(110, Math.min(rowH / 2 - 76, hrx * 0.9, 270));
        m.set(hb.id, {
          x: x0 + colW / 2,
          y: top + rowH * (r + 0.5),
          rx: hrx,
          ry: hry,
          k: Math.max(0.36, Math.min(0.7, Math.min(hrx, hry) / 290)),
          on: true,
        });
        x0 += colW;
      });
    }
    return m;
  }, [hubs, current, cx, cy, rx, ry, coreK, size.w, wide, free, mapH, leftPad, nodes, hidden]);

  const visible = useMemo(() => {
    const v = nodes.filter((n) => !hidden.has(n.kind)).map((n) => ({ ...n }));
    for (const [id, l] of layout)
      place(
        v.filter((n) => n.hub === id),
        l.x,
        l.y,
        l.rx,
        l.ry,
      );
    return v;
  }, [nodes, hidden, layout]);
  const byId = useMemo(() => new Map(visible.map((n) => [n.id, n])), [visible]);
  const focus = hover ?? selected;
  const related = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    for (const n of visible) {
      if (n.id === focus) n.links.forEach((l) => s.add(l));
      if (n.links.includes(focus)) s.add(n.id);
    }
    return s;
  }, [focus, visible]);

  if (!ov.data || !lists.data)
    return (
      <div className="grid min-h-[70vh] place-items-center">
        {ov.error || lists.error ? (
          <ErrorState
            className="w-full max-w-md"
            error={(ov.error ?? lists.error)!}
            onRetry={() => (ov.reload(), lists.reload())}
          />
        ) : (
          <Loading />
        )}
      </div>
    );

  const d = ov.data;
  const shown = hubs.find((x) => x.id === (current === 'all' ? 0 : current)) ?? hubs[0];
  const h = shown.host;
  const memP = pct(h.memUsed, h.memTotal);
  const diskP = pct(h.diskUsed, h.diskTotal);
  const upt = uptimeParts(h.uptimeSeconds);
  const uptimeText = t(`uptime.${upt.unit}`, { count: upt.count });
  const sel = selected ? (nodes.find((n) => n.id === selected) ?? null) : null;
  const projectsAvg = (() => {
    const p = shown.groups.filter((x) => x.type === 'supabase');
    return p.length ? p.reduce((a, x) => a + x.memBytes, 0) / p.length : 0.75 * 1024 ** 3;
  })();
  const roomFor = Math.max(0, Math.floor((h.memAvailable - 1.5 * 1024 ** 3) / projectsAvg));

  const GLIDE = '.85s cubic-bezier(.2,.8,.2,1)';
  const L = (hub: number) => layout.get(hub) ?? { x: cx, y: cy, rx, ry, k: coreK, on: true };
  const spoke = (b: { x: number; y: number; hub: number }) => {
    const { x: cx, y: cy } = L(b.hub);
    const mx = (cx + b.x) / 2;
    const my = (cy + b.y) / 2;
    return `M${cx},${cy} Q${mx - (b.y - cy) * 0.12},${my + (b.x - cx) * 0.12} ${b.x},${b.y}`;
  };
  // Links travel along the orbit, bulging outwards, never through the core.
  const linkCurve = (a: { x: number; y: number; hub: number }, b: { x: number; y: number }) => {
    const { x: cx, y: cy, rx, ry } = L(a.hub);
    const ang = (p: { x: number; y: number }) => Math.atan2((p.y - cy) / ry, (p.x - cx) / rx);
    const rad = (p: { x: number; y: number }) => Math.hypot((p.x - cx) / rx, (p.y - cy) / ry);
    const ta = ang(a);
    let tb = ang(b);
    if (tb - ta > Math.PI) tb -= 2 * Math.PI;
    if (ta - tb > Math.PI) tb += 2 * Math.PI;
    const fa = rad(a);
    const fb = rad(b);
    const bulge = 0.07 + Math.min(0.1, Math.abs(tb - ta) * 0.035);
    const pts: string[] = [];
    for (let i = 0; i <= 32; i++) {
      const t = i / 32;
      const th = ta + (tb - ta) * t;
      const f = fa + (fb - fa) * t + bulge * Math.sin(Math.PI * t);
      pts.push(`${i ? 'L' : 'M'}${(cx + Math.cos(th) * rx * f).toFixed(1)},${(cy + Math.sin(th) * ry * f).toFixed(1)}`);
    }
    return pts.join(' ');
  };

  const groupMem: Record<string, number> = { supabase: 0, app: 0, service: 0, hangar: 0, other: 0 };
  for (const g of shown.groups) {
    const t = g.type === 'service' && isReadyApp(g) ? 'app' : g.type;
    groupMem[t] = (groupMem[t] ?? 0) + g.memBytes;
  }
  const osMem = Math.max(0, h.memUsed - Object.values(groupMem).reduce((a, b) => a + b, 0));
  const comp = [
    ...(['supabase', 'app', 'service', 'hangar', 'other'] as const).map((k) => ({
      k: k as keyof typeof KIND,
      bytes: groupMem[k],
    })),
    { k: 'os' as const, bytes: osMem },
  ].filter((x) => x.bytes > 0);

  return (
    <div ref={ref} className="relative flex flex-col lg:block lg:h-[calc(100vh-104px)] lg:min-h-[700px]">
      {/* ---------- map ---------- */}
      <div className="relative order-2 h-[560px] lg:absolute lg:inset-0 lg:h-auto" onClick={back}>
        <svg className="absolute inset-0 h-full w-full overflow-visible" role="img" aria-label={t('mapLabel')}>
          <defs>
            <radialGradient id="core-fill" cx="50%" cy="38%" r="65%">
              <stop offset="0" stopColor="var(--map-plate-1)" />
              <stop offset="1" stopColor="var(--map-plate-2)" />
            </radialGradient>
            <radialGradient id="core-glow">
              <stop offset="0" stopColor="var(--map-glow)" />
              <stop offset="1" stopColor="var(--map-glow)" stopOpacity="0" />
            </radialGradient>
            <filter id="soft" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="6" />
            </filter>
          </defs>

          {hubs.map((hb) => {
            const l = L(hb.id);
            return (
              <g
                key={`o-${hb.id}`}
                style={{
                  transform: `translate(${l.x}px, ${l.y}px)`,
                  transition: `transform ${GLIDE}, opacity .5s`,
                  opacity: l.on ? 1 : 0,
                }}
              >
                <ellipse
                  rx={l.rx}
                  ry={l.ry}
                  fill="none"
                  stroke="var(--map-ring)"
                  strokeDasharray="2 7"
                  style={{ transition: `rx ${GLIDE}, ry ${GLIDE}` }}
                />
                <ellipse
                  rx={l.rx * 0.62}
                  ry={l.ry * 0.62}
                  fill="none"
                  stroke="var(--map-ring-2)"
                  style={{ transition: `rx ${GLIDE}, ry ${GLIDE}` }}
                />
                <circle r={Math.min(l.rx, l.ry) * 1.2} fill="url(#core-glow)" style={{ transition: `r ${GLIDE}` }} />
              </g>
            );
          })}

          {visible.map((n) => {
            const dim = related && !related.has(n.id);
            const live = n.status === 'running' && n.kind !== 'other';
            const path = spoke(n);
            const off = !L(n.hub).on;
            return (
              <g key={`s-${n.id}`} opacity={off ? 0 : dim ? 0.15 : 1} style={{ transition: 'opacity .35s' }}>
                <path
                  d={path}
                  fill="none"
                  stroke="var(--map-line)"
                  strokeWidth={1}
                  style={{ transition: `d ${GLIDE}` }}
                />
                {live && (
                  <path
                    className="flow"
                    d={path}
                    fill="none"
                    stroke={n.problem ? 'var(--bad)' : 'var(--accent-line)'}
                    strokeOpacity={0.5}
                    strokeWidth={1.3}
                    strokeDasharray="1.5 12"
                    strokeLinecap="round"
                    style={{
                      animation: `hangar-flow ${Math.max(0.6, 3.2 - n.cpu / 20)}s linear infinite`,
                      transition: `d ${GLIDE}`,
                    }}
                  />
                )}
              </g>
            );
          })}

          {visible.flatMap((n) =>
            n.links
              .map((l) => byId.get(l))
              .filter((t): t is Node => !!t)
              .map((t) => {
                const on = !!focus && (focus === n.id || focus === t.id);
                return (
                  <g
                    key={`l-${n.id}-${t.id}`}
                    opacity={!L(n.hub).on ? 0 : related && !on ? 0.12 : 1}
                    style={{ transition: 'opacity .35s' }}
                  >
                    <path
                      d={linkCurve(n, t)}
                      fill="none"
                      stroke="var(--cyan)"
                      strokeOpacity={on ? 0.85 : 0.32}
                      strokeWidth={on ? 2 : 1.3}
                      style={{ transition: `d ${GLIDE}` }}
                    />
                    <path
                      className="flow"
                      d={linkCurve(n, t)}
                      fill="none"
                      stroke="var(--cyan)"
                      strokeWidth={2.2}
                      strokeDasharray="2 14"
                      strokeLinecap="round"
                      style={{ animation: 'hangar-flow 1.4s linear infinite', transition: `d ${GLIDE}` }}
                    />
                  </g>
                );
              }),
          )}

          {/* the servers (smaller on narrow screens and in the all view); click one to zoom in */}
          {hubs.map((hb) => {
            const l = L(hb.id);
            const zoomable = multi && current === 'all';
            const hubLabel = hb.online ? hb.name : t('hub.offline', { name: hb.name });
            return (
              <g
                key={`c-${hb.id}`}
                style={{
                  transform: `translate(${l.x}px, ${l.y}px) scale(${l.k})`,
                  transition: `transform ${GLIDE}, opacity .5s`,
                  opacity: l.on ? (hb.online ? 1 : 0.45) : 0,
                  pointerEvents: l.on ? 'auto' : 'none',
                }}
                className={zoomable ? 'cursor-zoom-in' : undefined}
                onClick={(e) => {
                  if (!zoomable) return;
                  e.stopPropagation();
                  setView(hb.id);
                }}
              >
                {multi && <title>{zoomable ? t('hub.zoomIn', { name: hubLabel }) : hubLabel}</title>}
                <Core
                  cx={0}
                  cy={0}
                  host={hb.host}
                  memP={pct(hb.host.memUsed, hb.host.memTotal)}
                  diskP={pct(hb.host.diskUsed, hb.host.diskTotal)}
                />
              </g>
            );
          })}

          {visible.map((n) => {
            const dim = related && !related.has(n.id);
            const ring = KIND[n.kind].color;
            const sc = n.problem ? 'var(--bad)' : statusColor(n.status);
            const isSel = selected === n.id;
            const below = n.y >= L(n.hub).y - 10;
            const busy = ['starting', 'creating', 'restoring', 'upgrading', 'deleting', 'stopping'].includes(n.status);
            return (
              <g
                key={n.id}
                opacity={!L(n.hub).on ? 0 : dim ? 0.22 : n.kind === 'other' ? 0.72 : 1}
                className="cursor-pointer"
                style={{
                  transform: `translate(${n.x}px, ${n.y}px)`,
                  transition: `transform ${GLIDE}, opacity .35s`,
                  pointerEvents: L(n.hub).on ? 'auto' : 'none',
                }}
                onMouseEnter={() => setHover(n.id)}
                onMouseLeave={() => setHover(null)}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelected(n.id === selected ? null : n.id);
                }}
                onDoubleClick={() => n.to && navigate(n.to)}
              >
                <title>
                  {t(n.mem ? 'node.titleMem' : 'node.title', {
                    name: n.name,
                    status:
                      n.kind === 'other'
                        ? t('node.otherSystem')
                        : isKnownStatus(n.status)
                          ? t(`common:status.${n.status}`)
                          : n.status,
                    mem: fmtMem(n.mem),
                  })}
                </title>
                {(n.problem || busy) && (
                  <circle
                    r={n.r + 4}
                    fill={sc}
                    opacity={0.5}
                    style={{
                      transformBox: 'fill-box',
                      transformOrigin: 'center',
                      animation: 'hangar-pulse 1.8s ease-out infinite',
                    }}
                  />
                )}
                <circle r={n.r + 10} fill={ring} opacity={isSel ? 0.25 : 0.09} filter="url(#soft)" />
                <circle
                  r={n.r}
                  fill="var(--map-node)"
                  stroke={ring}
                  strokeOpacity={isSel || hover === n.id ? 1 : 0.6}
                  strokeWidth={isSel ? 2.4 : 1.4}
                />
                <circle r={Math.max(4, n.r - 5)} fill={ring} opacity={0.1} />
                <NodeGlyph n={n} size={n.kind === 'other' ? 12 : Math.max(15, Math.min(22, n.r * 0.95))} />
                {n.kind !== 'other' && (
                  <circle
                    cx={n.r * 0.72}
                    cy={-n.r * 0.72}
                    r={4}
                    fill={sc}
                    stroke="var(--map-node)"
                    strokeWidth={2}
                    style={{ filter: `drop-shadow(0 0 4px ${glowColor(sc)})` }}
                  />
                )}
                <text
                  y={below ? n.r + 17 : -n.r - 21}
                  textAnchor="middle"
                  fill="var(--text)"
                  fontSize={n.kind === 'other' ? 11 : 12}
                  fontWeight={600}
                >
                  {n.name.length > 18 ? `${n.name.slice(0, 17)}…` : n.name}
                </text>
                <text y={below ? n.r + 31 : -n.r - 8} textAnchor="middle" fill="var(--muted)" fontSize={10.5}>
                  {n.mem ? fmtMem(n.mem) : n.status === 'stopped' ? t('node.stopped') : '—'}
                </text>
              </g>
            );
          })}
        </svg>
        {/* Empty server: below the hub, in map coordinates (the svg has no viewBox, so they are pixels). */}
        {!multi && visible.filter((n) => n.kind !== 'other').length === 0 && (
          <div
            className="absolute w-[340px] max-w-[90%] -translate-x-1/2"
            style={{ left: cx, top: cy + Math.min(rx, ry) * 0.62 }}
            onClick={(e) => e.stopPropagation()}
          >
            <EmptyState
              size="compact"
              title={t('empty.title')}
              description={t('empty.desc')}
              action={{ label: t('empty.newProject'), to: '/supabase?new=1' }}
              secondary={{ label: t('empty.newApp'), to: '/apps?new=1' }}
            />
          </div>
        )}
      </div>

      {/* server switcher (only with more than one server) */}
      {multi && (
        <div
          className="order-2 mt-2 flex justify-center lg:pointer-events-none lg:absolute lg:top-0 lg:right-0 lg:left-0 lg:mt-0"
          style={wide ? { paddingLeft: leftPad, paddingRight: rightPad } : undefined}
        >
          <div className="glass pointer-events-auto flex items-center gap-0.5 rounded-control p-1 text-[12.5px]">
            {[{ id: 'all' as const, name: t('hub.allServers'), online: true }, ...hubs].map((x) => {
              const on = current === x.id;
              return (
                <button
                  key={String(x.id)}
                  onClick={() => setView(x.id)}
                  className={`flex items-center gap-1.5 rounded-control-sm px-3 py-1.5 transition ${on ? 'bg-tab font-semibold text-tab-ink' : 'text-muted hover:text-strong'}`}
                >
                  {x.id !== 'all' && (
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ background: x.online ? 'var(--ok)' : 'var(--bad)' }}
                    />
                  )}
                  {x.name}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* left: vitals */}
      <div className="order-1 px-1 lg:hidden">
        <h1 className="text-[38px] leading-[1.02] font-light tracking-tight">
          Hangar <span className="text-muted">{t('title')}</span>
        </h1>
        <div className="pt-1 text-[12px] text-muted">{uptimeText}</div>
      </div>
      <div className="order-5 mt-3 space-y-3 lg:absolute lg:top-0 lg:left-0 lg:mt-0 lg:w-[274px] xl:w-[274px] min-[1360px]:w-[316px]">
        <div className="hidden lg:block">
          <h1 className="px-1 pb-1 text-[44px] leading-[1.02] font-light tracking-tight">
            Hangar
            <br />
            <span className="text-muted">{t('title')}</span>
          </h1>
          <div className="px-1 pb-1 text-[12px] text-muted">{uptimeText}</div>
        </div>
        <Panel className="space-y-5">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">{multi ? shown.name : t('common:fields.server')}</span>
            <div className="flex gap-0.5 rounded-control-sm bg-surface-2 p-0.5 text-[11px]">
              {[1, 24, 168].map((x) => (
                <button
                  key={x}
                  onClick={() => setHours(x)}
                  className={`rounded-code px-2.5 py-1 transition ${hours === x ? 'bg-tab font-semibold text-tab-ink' : 'text-muted hover:text-strong'}`}
                >
                  {t(x === 1 ? 'range.h1' : x === 24 ? 'range.h24' : 'range.d7')}
                </button>
              ))}
            </div>
          </div>
          <Vital
            label={t('cpu')}
            value={formatNumber(h.cpuPercent, { maximumFractionDigits: 0 })}
            unit="%"
            sub={t('vitals.cpuSub', {
              count: h.cpus,
              load: formatNumber(h.load[0], { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
            })}
            warn={h.cpuPercent > 85}
          >
            <Spark points={shown.history} value={(p) => p.cpu} color="var(--accent-line)" />
          </Vital>
          <Vital
            label={t('common:fields.memory')}
            value={formatNumber(memP, { maximumFractionDigits: 0 })}
            unit="%"
            sub={`${gb(h.memUsed)} / ${gb(h.memTotal)} ${t('common:units.gb')}`}
            warn={memP >= 90}
          >
            <Spark points={shown.history} value={(p) => p.mem} color="var(--cyan)" />
          </Vital>
          <Vital
            label={t('vitals.disk')}
            value={formatNumber(diskP, { maximumFractionDigits: 0 })}
            unit="%"
            sub={t('vitals.free', { size: fmtMem(h.diskFree) })}
            warn={diskP >= 85}
          >
            <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
              <div className="h-full rounded-full bg-[var(--text)]/60" style={{ width: `${diskP}%` }} />
            </div>
          </Vital>
        </Panel>
        <Panel className="space-y-3">
          <div className="flex items-baseline justify-between">
            <span className="text-sm font-medium">{t('memory.title')}</span>
            <span className="text-[11px] text-muted">
              {t('vitals.free', { size: fmtMem(Math.max(0, h.memTotal - h.memUsed)) })}
            </span>
          </div>
          <div className="flex h-2.5 gap-[2px] overflow-hidden rounded-full">
            {comp.map((c) => (
              <div
                key={c.k}
                title={t('memory.segment', { label: t(`kinds.${c.k}`), size: fmtMem(c.bytes) })}
                style={{ width: `${pct(c.bytes, h.memTotal)}%`, background: KIND[c.k].color }}
              />
            ))}
            <div className="flex-1 bg-surface-2" />
          </div>
          {/* As many columns as fit whole: a label and its value never wrap or cut. */}
          <div className="grid grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))] gap-x-3 gap-y-1.5 text-[11.5px]">
            {comp.map((c) => (
              <div key={c.k} className="flex min-w-0 items-center gap-1.5">
                <span className="h-2 w-2 shrink-0 rounded-[3px]" style={{ background: KIND[c.k].color }} />
                <span className="truncate text-muted">{t(`kinds.${c.k}`)}</span>
                <span className="ml-auto shrink-0 whitespace-nowrap tabular-nums">{fmtMem(c.bytes)}</span>
              </div>
            ))}
          </div>
        </Panel>
      </div>

      {/* right: selected thing or summary */}
      <div className="order-4 mt-3 lg:absolute lg:top-0 lg:right-0 lg:mt-0 lg:max-h-[calc(100%-72px)] lg:w-[302px] min-[1360px]:w-[352px] lg:overflow-y-auto">
        {sel?.kind === 'group' ? (
          <GroupInspector
            n={sel}
            hubName={(id) => hubs.find((x) => x.id === id)?.name ?? ''}
            onClose={() => setSelected(null)}
          />
        ) : sel ? (
          <Inspector
            n={sel}
            nodes={nodes}
            onClose={() => setSelected(null)}
            onSelect={setSelected}
            reload={lists.reload}
          />
        ) : (
          <Summary
            d={d}
            roomFor={roomFor}
            nodes={nodes}
            services={lists.data[2].services}
            onSelect={(id) => setSelected(resolveNode(nodes, id))}
            reload={lists.reload}
          />
        )}
      </div>

      {/* bottom: layers */}
      <div
        className="pointer-events-none order-3 mt-3 flex justify-center lg:absolute lg:right-0 lg:bottom-0 lg:left-0 lg:mt-0"
        style={wide ? { paddingLeft: leftPad, paddingRight: rightPad } : undefined}
      >
        <div className="glass pointer-events-auto flex flex-wrap items-center justify-center gap-1 rounded-pill p-1.5 text-[12.5px]">
          {d.problems.length ? (
            <button
              className="flex items-center gap-2 rounded-pill bg-[var(--bad)]/[0.14] px-3 py-1.5 text-[var(--bad-text)]"
              onClick={() => {
                const id = resolveNode(nodes, problemNode(d.problems[0].key));
                if (nodes.some((n) => n.id === id)) setSelected(id);
              }}
            >
              <Dot color="var(--bad)" pulse size={7} />
              {t('legend.problems', { count: d.problems.length })}
            </button>
          ) : (
            <span className="flex items-center gap-2 rounded-pill bg-[var(--accent)]/[0.1] px-3 py-1.5 text-[var(--accent-text)]">
              <Dot color="var(--ok)" size={7} />
              {t('legend.allGood')}
            </span>
          )}
          <span className="mx-1 h-4 w-px bg-surface-4" />
          {(['group', 'supabase', 'app', 'service', 'other'] as Kind[])
            .filter((k) => k !== 'group' || nodes.some((x) => x.kind === 'group'))
            .map((k) => {
              const off = hidden.has(k);
              return (
                <button
                  key={k}
                  onClick={() => {
                    const s = new Set(hidden);
                    if (off) s.delete(k);
                    else s.add(k);
                    setHidden(s);
                  }}
                  className={`flex items-center gap-2 rounded-pill px-3 py-1.5 transition ${off ? 'text-muted opacity-50' : 'bg-surface-3'}`}
                  aria-pressed={!off}
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full border-2"
                    style={{ borderColor: KIND[k].color, background: off ? 'transparent' : `${KIND[k].color}66` }}
                  />
                  {k === 'other' ? t('legend.other') : t(`kinds.${k}`)}
                  <span className="text-muted tabular-nums">{nodes.filter((x) => x.kind === k).length}</span>
                </button>
              );
            })}
          <span className="mx-1 hidden h-4 w-px bg-surface-4 min-[1360px]:block" />
          <span className="hidden items-center gap-2 px-2 text-muted min-[1360px]:flex">
            <span className="h-[2px] w-5 rounded-full bg-[var(--cyan)]" /> {t('legend.linked')}
          </span>
          <span className="hidden items-center gap-2 pr-2 text-muted min-[1360px]:flex">
            <span className="h-[2px] w-5 rounded-full bg-[repeating-linear-gradient(90deg,var(--accent-line)_0_2px,transparent_2px_7px)]" />{' '}
            {t('legend.running')}
          </span>
        </div>
      </div>
    </div>
  );
}

function Big({ value, total, label, color }: { value: number; total?: number; label: string; color: string }) {
  return (
    <div className="rounded-inner bg-surface-1 p-3">
      <div className="flex items-center gap-1.5 text-[11px] text-muted">
        <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
        {label}
      </div>
      <div className="num mt-1 text-[30px] leading-none">
        {value}
        {total !== undefined && <span className="text-base text-muted">/{total}</span>}
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-[var(--line)] pt-2">
      <span className="text-muted">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}

// Components that run but are not used (suggestions; see the project's Management tab).
function SavingsRow() {
  const { t } = useTranslation(['overview', 'common']);
  const { data } = usePoll(
    () =>
      api<{ projects: { slug: string; name: string; savings: { label: string; mb: number }[] }[]; mb: number }>(
        '/savings',
      ),
    300_000,
  );
  if (!data?.projects.length) return null;
  const first = data.projects[0];
  return (
    <Row label={t('savings.label')}>
      <Link
        to={`/projects/${first.slug}/danger`}
        className="text-[var(--accent-text)] hover:underline"
        title={data.projects
          .map((p) => t('savings.project', { name: p.name, items: formatList(p.savings.map((s) => s.label)) }))
          .join('\n')}
      >
        ~{formatMb(data.mb)} · {t('common:counts.project', { count: data.projects.length })}
      </Link>
    </Row>
  );
}

// Groups on the summary: "New group", suggested groups (one click) and the manager.
function GroupsPanel({ reload }: { reload: () => void }) {
  const { t } = useTranslation('overview');
  const { data, reload: again } = usePoll(() => api<GroupsData>('/groups'), 60_000);
  const [manage, setManage] = useState(false);
  const [adding, setAdding] = useState(false);
  if (!data) return null;
  const refresh = () => {
    again();
    reload();
  };
  return (
    <Panel className="space-y-2">
      <div className="flex items-center justify-between pb-1">
        <span className="flex items-center gap-2 text-sm font-medium">
          <GroupIcon size={14} color={GROUP_COLOR} /> {t('groupsPanel.title')}
          <span className="text-muted tabular-nums">{data.groups.length}</span>
        </span>
        <span className="flex items-center gap-3">
          <button className="text-[12px] text-[var(--accent-text)] hover:underline" onClick={() => setAdding(true)}>
            {t('groupsPanel.newGroup')}
          </button>
          {data.groups.length > 0 && (
            <button className="text-[12px] text-muted hover:text-strong" onClick={() => setManage(true)}>
              {t('groupsPanel.manage')}
            </button>
          )}
        </span>
      </div>
      {!data.groups.length && !data.suggestions.length && (
        <div className="text-[12px] text-muted">{t('groupsPanel.hint')}</div>
      )}
      {data.suggestions.slice(0, 2).map((s) => (
        <SuggestionRow key={s.key} s={s} reload={refresh} compact />
      ))}
      {data.suggestions.length > 2 && (
        <div className="text-[11px] text-muted">{t('groupsPanel.more', { count: data.suggestions.length - 2 })}</div>
      )}
      <Modal open={manage} onClose={() => (setManage(false), refresh())} title={t('groupsPanel.title')}>
        {manage && <GroupsManager onChange={reload} />}
      </Modal>
      <NewGroupModal open={adding} onClose={() => setAdding(false)} onCreated={refresh} />
    </Panel>
  );
}

// A group: its members on this server with their containers, and a note
// about members on other servers.
type GroupDetail = {
  members: {
    type: MemberType;
    slug: string;
    name: string;
    status: string;
    server: number | null;
    serverName: string | null;
    memBytes: number | null;
    containers: { name: string; memBytes: number | null }[];
    category?: string;
  }[];
};
function GroupInspector({ n, hubName, onClose }: { n: Node; hubName: (id: number) => string; onClose: () => void }) {
  const { t } = useTranslation(['overview', 'common']);
  const { data } = usePoll(() => api<GroupDetail>(`/groups/${n.slug}`), 15_000, [n.slug]);
  const members = n.members ?? [];
  const elsewhere = (data?.members ?? []).filter((m) => (m.server ?? 0) !== n.hub);
  const others = Math.max(0, (n.total ?? members.length) - members.length);
  const color = KIND.group.color;
  const [memV, memU] = n.mem ? memParts(n.mem) : ['—', ''];
  const resources = t('node.resources', { count: members.length });
  return (
    <div className="glass rise relative overflow-hidden rounded-card">
      <div
        className="pointer-events-none absolute -top-24 -right-16 h-56 w-56 rounded-full blur-3xl"
        style={{ background: color, opacity: 0.16 }}
      />
      <div className="relative space-y-5 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="eyebrow flex items-center gap-1.5" style={{ color }}>
              <GroupIcon size={13} />
              {t('inspector.group')}
            </div>
            <div className="mt-1.5 truncate text-[26px] leading-tight font-light tracking-tight">{n.name}</div>
            <div className="truncate text-sm text-muted">
              {hubName(n.hub) && others > 0 ? `${resources} · ${hubName(n.hub)}` : resources}
            </div>
          </div>
          <button
            className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-muted hover:bg-surface-4 hover:text-strong"
            onClick={onClose}
            aria-label={t('common:actions.close')}
          >
            ✕
          </button>
        </div>
        <div className="flex items-center justify-between gap-2">
          <StatusBadge status={n.status} />
          <Link
            to={groupPath(n.slug)}
            className="inline-flex items-center gap-1.5 rounded-control bg-[var(--accent)] px-3.5 py-1 text-[13px] font-semibold text-[var(--accent-ink)] hover:brightness-110"
            title={t('inspector.openCanvas')}
          >
            {t('common:actions.open')} <span aria-hidden>↗</span>
          </Link>
        </div>
        {n.problem && (
          <div className="rounded-inner border border-[var(--bad)]/30 bg-[var(--bad)]/[0.08] px-3 py-2 text-[13px]">
            {n.problem.replace(/<[^>]+>/g, '')}
          </div>
        )}
        <div className="grid grid-cols-3 gap-2">
          <div>
            <div className="eyebrow">{t('common:fields.memory')}</div>
            <div className="num text-[28px] leading-tight">
              {memV}
              <span className="text-sm text-muted"> {memU}</span>
            </div>
          </div>
          <div>
            <div className="eyebrow">{t('cpu')}</div>
            <div className="num text-[28px] leading-tight">
              {formatNumber(n.cpu, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
              <span className="text-sm text-muted">%</span>
            </div>
          </div>
          <div>
            <div className="eyebrow">{t('inspector.containers')}</div>
            <div className="num text-[28px] leading-tight">{n.containers}</div>
          </div>
        </div>
        <div className="space-y-2">
          <div className="eyebrow">{t('inspector.resources')}</div>
          {members.map((m) => {
            const det = data?.members.find((x) => memberId(x) === m.id);
            return (
              <div key={m.id} className="rounded-inner bg-surface-1 p-3">
                <Link to={m.to ?? '#'} className="flex items-center gap-2.5 text-[13.5px] hover:text-strong">
                  <NodeIcon n={m} size={15} />
                  <span className="truncate font-medium">{m.name}</span>
                  <Dot color={m.problem ? 'var(--bad)' : statusColor(m.status)} size={6} />
                  <span className="ml-auto text-muted tabular-nums">
                    {m.mem ? fmtMem(m.mem) : m.status === 'stopped' ? t('node.stopped') : '—'}
                  </span>
                  <span className="text-[var(--cyan)]">↗</span>
                </Link>
                <div className="mt-0.5 truncate pl-[25px] text-[11.5px] text-muted">
                  {m.ready
                    ? t('kind.ready')
                    : m.kind === 'app'
                      ? t('kind.app')
                      : m.kind === 'service'
                        ? t('kind.service')
                        : 'Supabase'}{' '}
                  · {m.sub}
                </div>
                {det && det.containers.length > 0 && (
                  <div className="mt-2 space-y-0.5 border-t border-[var(--line)] pt-2 pl-[25px]">
                    {det.containers.map((c) => (
                      <div key={c.name} className="flex items-center gap-2 text-[12px]">
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ok)]" />
                        <span className="truncate text-[var(--text)]/80">{c.name}</span>
                        <span className="ml-auto text-muted tabular-nums">{fmtMem(c.memBytes)}</span>
                      </div>
                    ))}
                  </div>
                )}
                {det && det.containers.length === 0 && (
                  <div className="mt-1 pl-[25px] text-[11.5px] text-muted">{t('inspector.noContainers')}</div>
                )}
              </div>
            );
          })}
        </div>
        {others > 0 && (
          <div className="space-y-1.5 rounded-inner border border-[var(--line)] px-3 py-2.5 text-[12.5px]">
            <div className="text-muted">{t('inspector.elsewhere', { count: others })}</div>
            {elsewhere.map((m) => (
              <Link
                key={`${m.type}:${m.slug}`}
                to={memberPath(m)}
                className="flex items-center gap-2 hover:text-strong"
              >
                <Icon kind={memberKind(m)} size={13} color={KIND[memberKind(m)].color} />
                <span className="truncate">{m.name}</span>
                <span className="ml-auto truncate text-muted">{m.serverName ?? hubName(m.server ?? 0)}</span>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Summary({
  d,
  roomFor,
  nodes,
  services,
  onSelect,
  reload,
}: {
  d: Overview;
  roomFor: number;
  nodes: Node[];
  services: ServiceRow[];
  onSelect: (id: string) => void;
  reload: () => void;
}) {
  const { t } = useTranslation(['overview', 'common']);
  const b = d.lastNightlyBackup;
  // Ready-made web apps count as apps, not services.
  const ready = services.filter(isReadyApp);
  const readyRunning = ready.filter((s) => s.status === 'running').length;
  const heavy = nodes
    .filter((n) => n.kind !== 'other' && n.mem)
    .sort((a, c) => c.mem - a.mem)
    .slice(0, 4);
  return (
    <div className="space-y-3">
      <Panel className="space-y-4">
        <div className="text-sm font-medium">{t('common:fields.status')}</div>
        <div className="grid grid-cols-3 gap-2">
          <Big
            value={d.counts.projectsRunning}
            total={d.counts.projects}
            label="Supabase"
            color={KIND.supabase.color}
          />
          <Big
            value={d.counts.appsLive + readyRunning}
            total={d.counts.apps + ready.length}
            label={t('summary.apps')}
            color={KIND.app.color}
          />
          <Big
            value={Math.max(0, (d.counts.servicesRunning ?? 0) - readyRunning)}
            total={Math.max(0, (d.counts.services ?? 0) - ready.length)}
            label={t('summary.services')}
            color={KIND.service.color}
          />
        </div>
        <div className="space-y-2 text-sm">
          <Row label={t('summary.lastBackup')}>
            {!b ? (
              <span className="text-muted">{t('summary.noneYet')}</span>
            ) : (
              <span className="flex items-center gap-2">
                <Dot
                  color={b.status === 'ok' ? 'var(--ok)' : b.status === 'running' ? 'var(--warn)' : 'var(--bad)'}
                  size={6}
                />
                {t(
                  b.status === 'ok'
                    ? 'summary.backup.ok'
                    : b.status === 'running'
                      ? 'summary.backup.running'
                      : 'summary.backup.failed',
                )}
                {b.finished_at && <span className="text-muted">· {formatDate(b.finished_at, 'dayTime')}</span>}
              </span>
            )}
          </Row>
          <Row label={t('summary.deployQueue')}>
            {d.deploys.current ? (
              <span className="text-[var(--warn)]">{t('summary.building', { count: d.deploys.queued })}</span>
            ) : (
              t('common:values.empty')
            )}
          </Row>
          <Row label={t('summary.capacity')}>{t('summary.roomFor', { count: roomFor })}</Row>
          <SavingsRow />
        </div>
      </Panel>
      {d.problems.length > 0 && (
        <Panel className="space-y-2 !border-[var(--bad)]/30">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Dot color="var(--bad)" pulse /> {t('summary.problems')}
          </div>
          {d.problems.map((p) => (
            <button
              key={p.key}
              className="block w-full rounded-row bg-[var(--bad)]/[0.07] px-3 py-2 text-left text-[13px] hover:bg-[var(--bad)]/[0.12]"
              onClick={() => onSelect(problemNode(p.key))}
            >
              {p.reason}
              <div className="text-[11px] text-muted">
                {t('summary.since', { time: formatDate(p.since, 'hourMinute') })}
              </div>
            </button>
          ))}
        </Panel>
      )}
      <GroupsPanel reload={reload} />
      {heavy.length > 0 && (
        <Panel className="space-y-1.5">
          <div className="pb-1 text-sm font-medium">{t('summary.topMemory')}</div>
          {heavy.map((n) => (
            <button
              key={n.id}
              onClick={() => onSelect(n.id)}
              className="flex w-full items-center gap-2.5 rounded-row px-2 py-1.5 text-left text-[13px] hover:bg-surface-2"
            >
              <NodeIcon n={n} size={15} />
              <span className="truncate">{n.name}</span>
              <span className="ml-auto text-muted tabular-nums">{fmtMem(n.mem)}</span>
            </button>
          ))}
          <div className="pt-1 text-[11px] text-muted">{t('summary.clickHint')}</div>
        </Panel>
      )}
    </div>
  );
}

function Inspector({
  n,
  nodes,
  onClose,
  onSelect,
  reload,
}: {
  n: Node;
  nodes: Node[];
  onClose: () => void;
  onSelect: (id: string) => void;
  reload: () => void;
}) {
  const { t } = useTranslation(['overview', 'common']);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  // The outcome of a restart: done (a translated note) or the error's text.
  const [msg, setMsg] = useState<{ done: true } | { error: string } | null>(null);
  useEffect(() => {
    setConfirm(false);
    setMsg(null);
  }, [n.id]);
  const linkedTo = n.links.map((l) => nodes.find((x) => x.id === l)).filter((x): x is Node => !!x);
  const usedBy = nodes.filter((x) => x.links.includes(n.id));
  const kindLabel = t(n.ready ? 'kind.ready' : `kind.${n.kind}`);
  const restartPath =
    n.kind === 'supabase'
      ? `/projects/${n.slug}/actions/restart`
      : n.ready || n.kind === 'service'
        ? `/services/${n.slug}/actions/restart`
        : n.kind === 'app'
          ? `/apps/${n.slug}/actions/restart`
          : null;
  const restart = async () => {
    if (!restartPath) return;
    if (!confirm) return setConfirm(true);
    setBusy(true);
    setMsg(null);
    try {
      await api(restartPath, { method: 'POST' });
      setMsg({ done: true });
      setConfirm(false);
      reload();
    } catch (e) {
      setMsg({ error: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  const color = KIND[n.kind].color;
  const [memV, memU] = n.mem ? memParts(n.mem) : ['—', ''];
  return (
    <div className="glass rise relative overflow-hidden rounded-card">
      <div
        className="pointer-events-none absolute -top-24 -right-16 h-56 w-56 rounded-full blur-3xl"
        style={{ background: color, opacity: 0.22 }}
      />
      <div className="relative space-y-5 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="eyebrow flex items-center gap-1.5" style={{ color }}>
              <NodeIcon n={n} size={13} />
              {kindLabel}
            </div>
            <div className="mt-1.5 truncate text-[26px] leading-tight font-light tracking-tight">{n.name}</div>
            <div className="truncate text-sm text-muted">{n.sub}</div>
          </div>
          <button
            className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-muted hover:bg-surface-4 hover:text-strong"
            onClick={onClose}
            aria-label={t('common:actions.close')}
          >
            ✕
          </button>
        </div>
        {n.kind !== 'other' && <StatusBadge status={n.status} />}
        {n.problem && (
          <div className="rounded-inner border border-[var(--bad)]/30 bg-[var(--bad)]/[0.08] px-3 py-2 text-[13px]">
            {n.problem.replace(/<[^>]+>/g, '')}
          </div>
        )}
        <div className="grid grid-cols-3 gap-2">
          <div>
            <div className="eyebrow">{t('common:fields.memory')}</div>
            <div className="num text-[28px] leading-tight">
              {memV}
              <span className="text-sm text-muted"> {memU}</span>
            </div>
          </div>
          <div>
            <div className="eyebrow">{t('cpu')}</div>
            <div className="num text-[28px] leading-tight">
              {formatNumber(n.cpu, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
              <span className="text-sm text-muted">%</span>
            </div>
          </div>
          <div>
            <div className="eyebrow">{t('inspector.containers')}</div>
            <div className="num text-[28px] leading-tight">{n.containers}</div>
          </div>
        </div>
        {(linkedTo.length > 0 || usedBy.length > 0) && (
          <div className="space-y-1.5">
            <div className="eyebrow">{t(linkedTo.length ? 'inspector.links' : 'inspector.usedBy')}</div>
            {(linkedTo.length ? linkedTo : usedBy).map((x) => (
              <button
                key={x.id}
                onClick={() => onSelect(x.id)}
                className="flex w-full items-center gap-2.5 rounded-row bg-surface-1 px-3 py-2 text-left text-[13px] hover:bg-surface-3"
              >
                <NodeIcon n={x} size={15} />
                <span className="truncate">{x.name}</span>
                <Dot color={statusColor(x.status)} size={6} />
                <span className="ml-auto text-[var(--cyan)]">↗</span>
              </button>
            ))}
          </div>
        )}
        {msg && <div className="text-[13px] text-muted">{'error' in msg ? msg.error : t('inspector.restarting')}</div>}
        <div className="flex gap-2">
          {n.to && (
            <Link to={n.to} className="flex-1">
              <Button variant="primary" className="w-full">
                {t('inspector.openArrow')}
              </Button>
            </Link>
          )}
          {restartPath && n.status === 'running' && (
            <Button
              onClick={restart}
              loading={busy}
              className={confirm ? '!border-[var(--warn)]/60 !text-[var(--warn)]' : ''}
            >
              {confirm ? t('inspector.areYouSure') : t('common:actions.restart')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
