'use client';
// The dashboard's Overview map, with made-up resources: each server is a
// glowing hub, and its Supabase projects, apps, services and groups orbit it.
// Click a server (or its pill) to zoom in, a resource for its details, a
// group to open its canvas right here (group-canvas.tsx; the map grows past
// the group's node into it, and "←" or Escape shrinks it back); Escape, a
// click on the background or "All servers" zooms out.
//
// Drawing, layout and motion are copied from apps/panel/src/pages/overview/Overview.tsx
// (Core, place(), the all-servers layout, spokes, link curves, node drawing,
// the glide) so the two look and move alike; keep them in step. The panel's
// texts come from its locales; here they come from messages.ts (English only).
// Differences: the demo data, the hub names under the cores, on narrow
// screens the all-servers view shows the cores only (tap one to zoom in), and
// a group opens its canvas in place (the panel's group card has an "Open"
// link to the group's page instead).

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { Messages } from '@/messages';
import { BrandGlyph, BrandLogo, type BrandId } from '../brands';
import { GROUPS, GroupCanvas } from './group-canvas';
import { useReducedMotion } from './use-reduced-motion';

type M = Messages['servers']['map'];
type Kind = 'group' | 'supabase' | 'app' | 'service' | 'other';
type Status = 'running' | 'starting' | 'stopped';
type Brand = BrandId | 'hangar' | null;
type Res = {
  id: string;
  hub: string;
  kind: Kind;
  name: string;
  /** Address shown under the name in the card (a domain, "Private network · REDIS_URL"). */
  sub: string;
  status: Status;
  /** Memory in MB (0: no container). */
  mem: number;
  brand: Brand;
  links: string[];
  ready?: boolean;
};
type Hub = { id: string; name: string; spec: string; cpu: number; ram: number; disk: number; up: number };
type Node = Res & { x: number; y: number; r: number };
type Place = { x: number; y: number; rx: number; ry: number; k: number; on: boolean };

// ---------------------------------------------------------------- demo data (made up)

const HUBS: Hub[] = [
  { id: 'main', name: 'main', spec: '8 vCPU · 16 GB', cpu: 31, ram: 58, disk: 41, up: 63 },
  { id: 'eu-2', name: 'eu-2', spec: '4 vCPU · 8 GB', cpu: 19, ram: 47, disk: 28, up: 22 },
  { id: 'edge', name: 'edge', spec: '2 vCPU · arm64', cpu: 11, ram: 39, disk: 17, up: 9 },
];

const R = (
  hub: string,
  kind: Kind,
  slug: string,
  name: string,
  sub: string,
  mem: number,
  brand: Brand,
  extra: Partial<Res> = {},
): Res => ({ id: `${kind}:${slug}`, hub, kind, name, sub, status: 'running', mem, brand, links: [], ...extra });

// A group is one node on its server (Overview.tsx: grouped resources become
// one node per group per server): its members' memory, their worst status,
// and the links of its members to resources outside it. Its members and
// their arrows are on its canvas (group-canvas.tsx's GROUPS).
const RANK: Record<Status, number> = { stopped: 3, starting: 2, running: 0 };
const GROUP = (slug: string, links: string[] = []): Res => {
  const g = GROUPS.find((x) => x.slug === slug)!;
  const members = g.nodes.filter((n) => n.type !== 'worker' && n.type !== 'cron');
  const status = members
    .map((n): Status => (n.status === 'stopped' || n.status === 'starting' ? n.status : 'running'))
    .reduce((w, x) => (RANK[x] > RANK[w] ? x : w), 'running');
  return R(
    members[0].server,
    'group',
    slug,
    g.name,
    `${members.length} resources`,
    members.reduce((a, n) => a + (n.mem ?? 0), 0),
    null,
    { status, links },
  );
};

// Most resources that work together are in a group; a few stand alone.
const RESOURCES: Res[] = [
  // main
  GROUP('notes'),
  GROUP('crm'),
  R('main', 'app', 'landing', 'landing', 'example.com', 0, 'vite'),
  R('main', 'supabase', 'playground', 'playground', 'playground-db.example.com', 286, 'supabase'),
  R('main', 'other', 'main-hangar', 'Hangar', 'Hangar', 310, 'hangar'),
  R('main', 'other', 'main-mail', 'mailserver', '3 containers', 140, 'docker'),
  // eu-2: the shop's API also writes to an events database outside the group
  GROUP('shop', ['service:events']),
  R('eu-2', 'service', 'events', 'events', 'Private network · MONGODB_URI', 210, 'mongodb'),
  R('eu-2', 'other', 'eu-2-hangar', 'Hangar', 'Hangar', 190, 'hangar'),
  // edge
  GROUP('insights'),
  R('edge', 'app', 'docs', 'docs', 'docs.example.com', 0, 'vite'),
  R('edge', 'app', 'status', 'Uptime Kuma', 'status.example.com', 118, 'uptime-kuma', { ready: true }),
  R('edge', 'supabase', 'labs', 'labs', 'labs-db.example.com', 0, 'supabase', { status: 'stopped' }),
  R('edge', 'other', 'edge-hangar', 'Hangar', 'Hangar', 170, 'hangar'),
];

// ---------------------------------------------------------------- shared with the panel

// Identity colours: Overview.tsx's KIND.
const KIND: Record<Kind, string> = {
  group: 'var(--group)',
  supabase: '#338ced',
  app: '#e76624',
  service: '#00a888',
  other: '#e24d8b',
};
const STATUS: Record<Status, string> = { running: 'var(--ok)', starting: 'var(--warn)', stopped: 'var(--idle)' };
// theme.tsx: coloured glows soften in the light theme.
const glowColor = (c: string) => `color-mix(in srgb, ${c} var(--glow-strength), transparent)`;
const GLIDE = '.85s cubic-bezier(.2,.8,.2,1)';
// A group's canvas opening out of its node, or closing into it.
const OPEN = '.5s cubic-bezier(.2,.8,.2,1)';
const HANGAR_PATH = 'M6.5 24V17a9.5 9.5 0 0 1 19 0v7M12 24v-5h8v5';
const fmtMem = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : mb ? `${Math.round(mb)} MB` : '—');
const fill = (s: string, n: string | number) => s.replace('{n}', String(n));
// Node size from memory, as on the panel (Overview.tsx, `r` and the "other" nodes).
const radius = (n: Res) =>
  n.kind === 'other'
    ? 11 + Math.min(10, Math.sqrt(n.mem) / 4)
    : 15 + Math.min(17, Math.sqrt(n.mem) / 2.4) + (n.kind === 'group' ? 3 : 0);

function KindIcon({ kind, size = 14, color = 'currentColor' }: { kind: Kind; size?: number; color?: string }) {
  const p = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: color,
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  if (kind === 'group')
    return (
      <svg {...p}>
        <path d="m12 3 9 5-9 5-9-5z" />
        <path d="m3 13 9 5 9-5" />
        <path d="m3 17 9 5 9-5" />
      </svg>
    );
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

/** A resource's logo as HTML (cards, chips). */
function ResIcon({ kind, brand, size }: { kind: Kind; brand: Brand; size: number }) {
  if (brand === 'hangar')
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
  if (brand) return <BrandLogo id={brand} size={size} />;
  return <KindIcon kind={kind} size={size} color={KIND[kind]} />;
}

/** A resource's logo inside the map, centred on the node. */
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
      <KindIcon kind={n.kind} size={size} color={KIND[n.kind]} />
    </g>
  );
}

/** Gradients and filters of the cores, once per map. */
function CoreDefs() {
  return (
    <defs>
      <radialGradient id="sm-orb" cx="40%" cy="28%" r="85%">
        <stop offset="0" stopColor="var(--map-core-1)" />
        <stop offset="0.5" stopColor="var(--map-core-2)" />
        <stop offset="1" stopColor="var(--map-core-3)" />
      </radialGradient>
      <radialGradient id="sm-orb-rim" cx="50%" cy="50%" r="50%">
        <stop offset="0.8" stopColor="var(--map-rim)" stopOpacity="0" />
        <stop offset="1" stopColor="var(--map-rim)" stopOpacity="var(--map-rim-opacity)" />
      </radialGradient>
      <linearGradient id="sm-cpu" x1="0" y1="1" x2="1" y2="0">
        <stop offset="0" stopColor="var(--gauge-cpu-a)" />
        <stop offset="1" stopColor="var(--gauge-cpu-b)" />
      </linearGradient>
      <linearGradient id="sm-ram" x1="0" y1="1" x2="1" y2="0">
        <stop offset="0" stopColor="var(--gauge-ram-a)" />
        <stop offset="1" stopColor="var(--gauge-ram-b)" />
      </linearGradient>
      <linearGradient id="sm-disk" x1="0" y1="1" x2="1" y2="0">
        <stop offset="0" stopColor="var(--gauge-disk-a)" />
        <stop offset="1" stopColor="var(--gauge-disk-b)" />
      </linearGradient>
      <linearGradient id="sm-sweep" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stopColor="var(--map-sweep-a)" stopOpacity="0" />
        <stop offset="1" stopColor="var(--map-sweep-b)" stopOpacity="0.95" />
      </linearGradient>
      <radialGradient id="sm-glow">
        <stop offset="0" stopColor="var(--map-glow)" />
        <stop offset="1" stopColor="var(--map-glow)" stopOpacity="0" />
      </radialGradient>
      <filter id="sm-core-blur" x="-60%" y="-60%" width="220%" height="220%">
        <feGaussianBlur stdDeviation="22" />
      </filter>
      <filter id="sm-arc-glow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="4" result="b" />
        <feMerge>
          <feMergeNode in="b" />
          <feMergeNode in="SourceGraphic" />
        </feMerge>
      </filter>
      <filter id="sm-soft" x="-50%" y="-50%" width="200%" height="200%">
        <feGaussianBlur stdDeviation="6" />
      </filter>
    </defs>
  );
}

// The server: a glass orb inside three glowing gauges (CPU, RAM, disk) that are
// open at the bottom, where the values sit, and a bezel of ticks that light up
// with the CPU. Overview.tsx's Core, drawn around 0, 0.
function Core({ hub, cpu, m }: { hub: Hub; cpu: number; m: M }) {
  const START = 135;
  const SWEEP = 270;
  const pt = (r: number, deg: number) =>
    // Rounded: the server and the browser must render the same numbers.
    [+(r * Math.cos((deg * Math.PI) / 180)).toFixed(2), +(r * Math.sin((deg * Math.PI) / 180)).toFixed(2)] as const;
  const arcPath = (r: number, from: number, to: number) => {
    const [x0, y0] = pt(r, from);
    const [x1, y1] = pt(r, to);
    return `M${x0.toFixed(2)},${y0.toFixed(2)} A${r},${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x1.toFixed(2)},${y1.toFixed(2)}`;
  };
  const clamp = (p: number) => Math.min(100, Math.max(0, p));
  const gauges = [
    { key: 'cpu', r: 122, w: 9, p: cpu, grad: 'sm-cpu', glow: 'var(--accent)' },
    { key: 'ram', r: 106, w: 9, p: hub.ram, grad: 'sm-ram', glow: 'var(--cyan)' },
    { key: 'disk', r: 91, w: 5, p: hub.disk, grad: 'sm-disk', glow: 'var(--text-strong)' },
  ];
  const TICKS = 72;
  const lit = Math.round((clamp(cpu) / 100) * TICKS);
  return (
    <g>
      <circle cx={-18} cy={-14} r={104} fill="var(--accent)" opacity={0.09} filter="url(#sm-core-blur)" />
      <circle cx={26} cy={22} r={86} fill="var(--cyan)" opacity={0.07} filter="url(#sm-core-blur)" />
      <g style={{ animation: 'hangar-spin 80s linear infinite' }}>
        <circle r={160} fill="none" stroke="var(--map-ring)" />
        {[20, 140, 260].map((d) => {
          const [x, y] = pt(160, d);
          return <circle key={d} cx={x} cy={y} r={2.2} fill="var(--map-satellite)" opacity={0.8} />;
        })}
      </g>
      {Array.from({ length: TICKS }, (_, i) => {
        const deg = START + (SWEEP * i) / (TICKS - 1);
        const major = i % 9 === 0;
        const [x0, y0] = pt(major ? 136 : 138, deg);
        const [x1, y1] = pt(144, deg);
        const on = i < lit;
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
      {gauges.map((g) => {
        const end = START + (SWEEP * Math.max(clamp(g.p), 0.6)) / 100;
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
              filter="url(#sm-arc-glow)"
              style={{ transition: 'd .6s' }}
            />
            <circle cx={kx} cy={ky} r={g.w / 2 + 2.5} fill={g.glow} opacity={0.25} />
            <circle cx={kx} cy={ky} r={g.w / 2 - 1.2} fill="var(--gauge-knob)" />
          </g>
        );
      })}
      <circle r={74} fill="url(#sm-orb)" />
      <circle r={74} fill="url(#sm-orb-rim)" />
      <circle r={74} fill="none" stroke="var(--map-orb-line)" />
      <circle r={66} fill="none" stroke="var(--map-ring-2)" />
      <g style={{ animation: 'hangar-spin 6s linear infinite' }}>
        <path d={arcPath(74, -100, -10)} fill="none" stroke="url(#sm-sweep)" strokeWidth={1.8} strokeLinecap="round" />
      </g>
      <ellipse cx={-22} cy={-42} rx={30} ry={10} fill="var(--map-shine)" opacity={0.05} />
      <g transform="translate(-9,-47) scale(0.56)">
        <path
          d={HANGAR_PATH}
          fill="none"
          stroke="var(--map-hangar)"
          strokeWidth={3}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
      <text y={13} textAnchor="middle" fill="var(--text)" fontSize={46} fontWeight={200} letterSpacing="-0.05em">
        {Math.round(cpu)}
        <tspan fontSize={17} fill="var(--muted)" dx={2}>
          %
        </tspan>
      </text>
      <text y={33} textAnchor="middle" fill="var(--accent-text)" fontSize={9} fontWeight={600} letterSpacing="0.18em">
        {m.core.cpu}
      </text>
      {[
        { t: m.core.ram, v: `${hub.ram}%`, c: 'var(--cyan)', dx: -46 },
        { t: m.core.disk, v: `${hub.disk}%`, c: 'var(--text)', dx: 0 },
        { t: m.core.up, v: fill(m.core.days, hub.up), c: 'var(--map-uptime)', dx: 46 },
      ].map((x) => (
        <g key={x.t}>
          <text
            x={x.dx}
            y={104}
            textAnchor="middle"
            fill="var(--muted)"
            fontSize={8}
            fontWeight={600}
            letterSpacing="0.16em"
          >
            {x.t}
          </text>
          <text x={x.dx} y={120} textAnchor="middle" fill={x.c} fontSize={13.5} fontWeight={500}>
            {x.v}
          </text>
        </g>
      ))}
    </g>
  );
}

// Around the orbit, clockwise from the top right: groups, apps (right),
// services (bottom), Supabase projects (left); other systems on top. Each kind
// gets an arc in proportion to how many it has; crowded arcs zigzag between
// two rings so labels do not collide. Overview.tsx's place().
function place(nodes: Node[], cx: number, cy: number, rx: number, ry: number) {
  const order: Kind[] = ['group', 'app', 'service', 'supabase'];
  const others = nodes.filter((n) => n.kind === 'other');
  const top = others.length ? 64 : 0;
  const span = 360 - top;
  const start = -90 + top / 2;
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

// ---------------------------------------------------------------- hooks

/** The stage's size once mounted, and whether it is on screen. */
function useStage() {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    const io = new IntersectionObserver(([e]) => setOnScreen(e.isIntersecting), { threshold: 0.15 });
    io.observe(el);
    return () => (ro.disconnect(), io.disconnect());
  }, [el]);
  return [setEl, size, onScreen] as const;
}

// ---------------------------------------------------------------- the map

export function ServerMap({ m }: { m: M }) {
  const [ref, size, onScreen] = useStage();
  const reduced = useReducedMotion();
  const [view, setView] = useState<'all' | string>('all');
  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [hoverHub, setHoverHub] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Set<Kind>>(new Set());
  const [cpu, setCpu] = useState<Record<string, number>>(() => Object.fromEntries(HUBS.map((h) => [h.id, h.cpu])));
  const nodeRefs = useRef(new Map<string, SVGGElement>());
  // A group opened as its canvas, inside this frame: where its node was (the
  // zoom grows from there), whether it has finished coming in, and the card
  // positions arranged on each group's canvas.
  const [opened, setOpened] = useState<{ id: string; slug: string; x: number; y: number; keyboard: boolean } | null>(
    null,
  );
  const [entered, setEntered] = useState(false);
  const [layouts, setLayouts] = useState<Record<string, Record<string, [number, number]>>>({});
  const closing = useRef(0);

  // Gentle idle motion: the CPU drifts the way it does on a live server.
  useEffect(() => {
    if (reduced || !onScreen) return;
    const id = window.setInterval(() => {
      setCpu((prev) =>
        Object.fromEntries(
          HUBS.map((h) => {
            const next = prev[h.id] + (Math.random() - 0.5) * 7;
            return [h.id, Math.min(h.cpu + 9, Math.max(Math.max(3, h.cpu - 9), next))];
          }),
        ),
      );
    }, 2400);
    return () => window.clearInterval(id);
  }, [reduced, onScreen]);

  const W = size?.w ?? 1200;
  const H = size?.h ?? 620;
  const narrow = W < 700;
  const wide = W >= 1024;
  const zoomed = view !== 'all';

  const zoom = useCallback((hub: string | 'all') => {
    setSelected(null);
    setHover(null);
    setHoverHub(null);
    setView(hub);
  }, []);
  // Back from a group's canvas: the canvas shrinks into its node, and focus returns to it.
  const closeGroup = useCallback(() => {
    if (!opened) return;
    const id = opened.id;
    setEntered(false);
    window.clearTimeout(closing.current);
    closing.current = window.setTimeout(
      () => {
        setOpened(null);
        nodeRefs.current.get(id)?.focus({ preventScroll: true });
      },
      reduced ? 0 : 480,
    );
  }, [opened, reduced]);
  useEffect(() => () => window.clearTimeout(closing.current), []);
  // In the next frame, so the canvas starts small at the node and grows.
  useEffect(() => {
    if (!opened) return;
    const id = requestAnimationFrame(() => requestAnimationFrame(() => setEntered(true)));
    return () => cancelAnimationFrame(id);
  }, [opened]);

  // One level back: the canvas, the card, then the zoom.
  const back = useCallback(() => {
    if (opened) closeGroup();
    else if (selected) setSelected(null);
    else if (view !== 'all') zoom('all');
  }, [opened, closeGroup, selected, view, zoom]);

  // Escape goes back while the map is on screen.
  useEffect(() => {
    if (!onScreen || (!selected && view === 'all' && !opened)) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      back();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onScreen, selected, view, opened, back]);

  // Where each hub sits: Overview.tsx's layout, for this stage.
  const layout = useMemo(() => {
    const out = new Map<string, Place>();
    const count = (id: string) => RESOURCES.filter((x) => x.hub === id && !hidden.has(x.kind)).length;
    if (zoomed) {
      const i = HUBS.findIndex((x) => x.id === view);
      const leftPad = wide ? 250 : 0;
      const rightPad = wide ? 316 : 0;
      const free = W - leftPad - rightPad;
      const top = 76;
      const bottom = narrow ? 16 : 64;
      const cx = leftPad + free / 2;
      const cy = top + (H - top - bottom) / 2;
      const rx = Math.max(118, Math.min(free / 2 - (narrow ? 64 : 70), 440));
      const ry = Math.max(140, Math.min((H - top - bottom) / 2 - 62, 290));
      const k = Math.max(0.46, Math.min(1, Math.min(rx, ry) / 270));
      HUBS.forEach((hb, j) => {
        const off = j === i ? 0 : j < i ? -1 : 1;
        out.set(hb.id, { x: cx + off * W, y: cy, rx, ry, k, on: j === i });
      });
      return out;
    }
    if (narrow) {
      // Cores only, one under the other, the name beside each.
      const top = 60;
      const rowH = (H - top - 8) / HUBS.length;
      const k = Math.min(0.5, (rowH / 2 - 6) / 160);
      HUBS.forEach((hb, r) => {
        out.set(hb.id, {
          x: Math.max(160 * k + 18, W * 0.3),
          y: top + rowH * (r + 0.5),
          rx: 150 * k,
          ry: 150 * k,
          k,
          on: true,
        });
      });
      return out;
    }
    const top = 60;
    const rowH = H - top - 70;
    const w = HUBS.map((hb) => 1 + Math.sqrt(count(hb.id)) / 2.2);
    const total = w.reduce((a, b) => a + b, 0);
    let x0 = 0;
    HUBS.forEach((hb, j) => {
      const colW = (W * w[j]) / total;
      const hrx = Math.max(110, Math.min(colW / 2 - 58, 340));
      const hry = Math.max(110, Math.min(rowH / 2 - 76, hrx * 0.9, 270));
      out.set(hb.id, {
        x: x0 + colW / 2,
        y: top + rowH / 2,
        rx: hrx,
        ry: hry,
        k: Math.max(0.36, Math.min(0.7, Math.min(hrx, hry) / 290)),
        on: true,
      });
      x0 += colW;
    });
    return out;
  }, [zoomed, view, W, H, narrow, wide, hidden]);

  const L = (hub: string) => layout.get(hub)!;
  // Nodes are drawn when their hub is shown, except in the narrow all-servers view.
  const shows = (hub: string) => L(hub).on && !(narrow && !zoomed);

  const visible = useMemo(() => {
    const v: Node[] = RESOURCES.filter((n) => !hidden.has(n.kind)).map((n) => ({ ...n, x: 0, y: 0, r: radius(n) }));
    for (const [id, l] of layout)
      place(
        v.filter((n) => n.hub === id),
        l.x,
        l.y,
        l.rx,
        l.ry,
      );
    return v;
  }, [hidden, layout]);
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

  const spoke = (b: Node) => {
    const { x: cx, y: cy } = L(b.hub);
    const mx = (cx + b.x) / 2;
    const my = (cy + b.y) / 2;
    return `M${cx},${cy} Q${mx - (b.y - cy) * 0.12},${my + (b.x - cx) * 0.12} ${b.x},${b.y}`;
  };
  // Links travel along the orbit, bulging outwards, never through the core.
  const linkCurve = (a: Node, b: Node) => {
    const { x: cx, y: cy, rx, ry } = L(a.hub);
    const ang = (p: Node) => Math.atan2((p.y - cy) / ry, (p.x - cx) / rx);
    const rad = (p: Node) => Math.hypot((p.x - cx) / rx, (p.y - cy) / ry);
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

  const sel = selected ? (RESOURCES.find((n) => n.id === selected) ?? null) : null;
  const shownHub = zoomed ? HUBS.find((h) => h.id === view)! : null;
  const inView = (n: Res) => !zoomed || n.hub === view;
  const kindLabel = (n: { kind: Kind; ready?: boolean }) => (n.ready ? m.kind.ready : m.kind[n.kind]);
  const nodeLabel = (n: Res) =>
    `${n.name}, ${kindLabel(n)}${n.kind === 'other' ? '' : `, ${m.status[n.status]}`}${zoomed ? '' : `, ${n.hub}`}${
      n.kind === 'group' ? `, ${n.sub}: ${m.openGroup}` : ''
    }`;
  // A group opens as its canvas, grown from its node; anything else shows its card.
  const openGroup = (n: Res, keyboard = false) => {
    const at = byId.get(n.id);
    window.clearTimeout(closing.current);
    setSelected(null);
    setHover(null);
    setEntered(false);
    setOpened({ id: n.id, slug: n.id.slice('group:'.length), x: at?.x ?? W / 2, y: at?.y ?? H / 2, keyboard });
  };
  const select = (n: Res, keyboard = false) => {
    if (n.kind === 'group') return openGroup(n, keyboard);
    if (view !== n.hub) setView(n.hub);
    setSelected(n.id === selected ? null : n.id);
  };
  const onKeyActivate = (fn: () => void) => (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fn();
    }
  };
  // After a zoom from the keyboard, focus the first resource on the server.
  const zoomFromKeyboard = (hub: string) => {
    zoom(hub);
    requestAnimationFrame(() => {
      const first = visible.find((n) => n.hub === hub && n.kind !== 'other');
      if (first) nodeRefs.current.get(first.id)?.focus({ preventScroll: true });
    });
  };
  const glide = size ? GLIDE : '0s';
  const announce = sel
    ? `${sel.name}: ${kindLabel(sel)}, ${m.status[sel.status]}, ${m.fields.server.toLowerCase()} ${sel.hub}`
    : shownHub
      ? `${shownHub.name}: ${fill(m.resources, RESOURCES.filter((n) => n.hub === shownHub.id && n.kind !== 'other').length)}`
      : '';

  return (
    <div className="server-map relative">
      <div
        ref={ref}
        className="relative h-[620px] overflow-hidden rounded-[var(--radius-card)] border border-[var(--line)] bg-[color-mix(in_srgb,var(--bg)_55%,transparent)] select-none"
        onClick={back}
        role="group"
        aria-roledescription={m.label}
        aria-label={m.description}
      >
        {/* The map; it grows past the group's node and fades while that group's canvas is open. */}
        <div
          className="absolute inset-0"
          aria-hidden={!!opened}
          inert={!!opened && entered}
          style={{
            transformOrigin: `${opened?.x ?? 0}px ${opened?.y ?? 0}px`,
            transform: opened && entered ? 'scale(2.2)' : 'none',
            opacity: opened && entered ? 0 : 1,
            transition: opened || entered ? `transform ${OPEN}, opacity .45s` : 'none',
          }}
        >
          {/* the dotted floor of the panel's ambient background */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 opacity-70 [background-image:radial-gradient(var(--bg-dots)_1px,transparent_1.2px)] [background-size:22px_22px] [mask-image:radial-gradient(ellipse_at_center,black_35%,transparent_80%)]"
          />
          <svg
            className="absolute inset-0 h-full w-full overflow-visible transition-opacity duration-500"
            style={{ opacity: size ? 1 : 0 }}
            aria-hidden={!size}
          >
            <CoreDefs />

            {HUBS.map((hb) => {
              const l = L(hb.id);
              return (
                <g
                  key={`o-${hb.id}`}
                  style={{
                    transform: `translate(${l.x}px, ${l.y}px)`,
                    transition: `transform ${glide}, opacity .5s`,
                    opacity: l.on ? 1 : 0,
                  }}
                >
                  <ellipse
                    rx={l.rx}
                    ry={l.ry}
                    fill="none"
                    stroke="var(--map-ring)"
                    strokeDasharray="2 7"
                    style={{ transition: `rx ${glide}, ry ${glide}` }}
                  />
                  <ellipse
                    rx={l.rx * 0.62}
                    ry={l.ry * 0.62}
                    fill="none"
                    stroke="var(--map-ring-2)"
                    style={{ transition: `rx ${glide}, ry ${glide}` }}
                  />
                  <circle r={Math.min(l.rx, l.ry) * 1.2} fill="url(#sm-glow)" style={{ transition: `r ${glide}` }} />
                </g>
              );
            })}

            {visible.map((n) => {
              const dim = related && !related.has(n.id);
              const live = n.status === 'running' && n.kind !== 'other' && n.mem > 0;
              const d = spoke(n);
              return (
                <g
                  key={`s-${n.id}`}
                  opacity={!shows(n.hub) ? 0 : dim ? 0.15 : 1}
                  style={{ transition: 'opacity .35s' }}
                >
                  <path
                    d={d}
                    fill="none"
                    stroke="var(--map-line)"
                    strokeWidth={1}
                    style={{ transition: `d ${glide}` }}
                  />
                  {live && (
                    <path
                      d={d}
                      fill="none"
                      stroke="var(--accent-line)"
                      strokeOpacity={0.5}
                      strokeWidth={1.3}
                      strokeDasharray="1.5 12"
                      strokeLinecap="round"
                      style={{ animation: 'hangar-flow 2.6s linear infinite', transition: `d ${glide}` }}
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
                  const d = linkCurve(n, t);
                  return (
                    <g
                      key={`l-${n.id}-${t.id}`}
                      opacity={!shows(n.hub) ? 0 : related && !on ? 0.12 : 1}
                      style={{ transition: 'opacity .35s' }}
                    >
                      <path
                        d={d}
                        fill="none"
                        stroke="var(--cyan)"
                        strokeOpacity={on ? 0.85 : 0.32}
                        strokeWidth={on ? 2 : 1.3}
                        style={{ transition: `d ${glide}` }}
                      />
                      <path
                        d={d}
                        fill="none"
                        stroke="var(--cyan)"
                        strokeWidth={2.2}
                        strokeDasharray="2 14"
                        strokeLinecap="round"
                        style={{ animation: 'hangar-flow 1.4s linear infinite', transition: `d ${glide}` }}
                      />
                    </g>
                  );
                }),
            )}

            {/* the servers; in the all-servers view, click one to zoom in */}
            {HUBS.map((hb) => {
              const l = L(hb.id);
              const zoomable = !zoomed;
              const hot = zoomable && hoverHub === hb.id;
              const n = RESOURCES.filter((x) => x.hub === hb.id && x.kind !== 'other').length;
              return (
                <g
                  key={`c-${hb.id}`}
                  style={{
                    transform: `translate(${l.x}px, ${l.y}px)`,
                    transition: `transform ${glide}, opacity .5s`,
                    opacity: l.on ? 1 : 0,
                    pointerEvents: l.on ? 'auto' : 'none',
                  }}
                >
                  <g
                    className={`sm-hub outline-none ${zoomable ? 'cursor-zoom-in' : ''}`}
                    role="button"
                    tabIndex={zoomable ? 0 : -1}
                    aria-hidden={!zoomable}
                    aria-label={`${hb.name}, ${hb.spec}, ${fill(m.resources, n)}: ${m.zoomIn}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (zoomable) zoom(hb.id);
                    }}
                    onKeyDown={onKeyActivate(() => zoomable && zoomFromKeyboard(hb.id))}
                    onMouseEnter={() => setHoverHub(hb.id)}
                    onMouseLeave={() => setHoverHub(null)}
                  >
                    <g
                      style={{
                        transform: `scale(${l.k * (hot ? 1.05 : 1)})`,
                        transition: `transform ${hot || hoverHub ? '.35s cubic-bezier(.2,.8,.2,1)' : glide}`,
                      }}
                    >
                      <circle r={168} fill="transparent" />
                      <circle
                        className="sm-ring"
                        r={168}
                        fill="none"
                        stroke="var(--accent-line)"
                        strokeWidth={2 / l.k}
                        strokeDasharray={`${4 / l.k} ${8 / l.k}`}
                        opacity={hot ? 0.7 : 0}
                        style={{ transition: 'opacity .3s' }}
                      />
                      <Core hub={hb} cpu={cpu[hb.id]} m={m} />
                    </g>
                    {/* the server's name: a pill below the orbit, or beside the core on narrow screens */}
                    <g
                      style={{ opacity: zoomed ? 0 : 1, transition: 'opacity .4s' }}
                      transform={narrow ? `translate(${160 * l.k + 22}, -6)` : `translate(0, ${H - 98 - l.y})`}
                    >
                      {!narrow && (
                        <rect
                          x={-(hb.name.length * 8.4 + hb.spec.length * 6.7 + 40) / 2}
                          y={-17}
                          width={hb.name.length * 8.4 + hb.spec.length * 6.7 + 40}
                          height={26}
                          rx={13}
                          fill="var(--map-node)"
                          fillOpacity={0.88}
                          stroke={hot ? 'var(--accent-line)' : 'var(--line-strong)'}
                          style={{ transition: 'stroke .3s' }}
                        />
                      )}
                      <text
                        textAnchor={narrow ? 'start' : 'middle'}
                        fontSize={narrow ? 17 : 13}
                        fontWeight={600}
                        fill="var(--text-strong)"
                      >
                        {hb.name}
                        {!narrow && (
                          <tspan fill="var(--muted)" fontWeight={400}>
                            {'  ·  '}
                            {hb.spec}
                          </tspan>
                        )}
                      </text>
                      {narrow && (
                        <>
                          <text y={20} fontSize={12.5} fill="var(--muted)">
                            {hb.spec}
                          </text>
                          <text y={38} fontSize={12.5} fill="var(--accent-text)">
                            {fill(m.resources, n)} →
                          </text>
                        </>
                      )}
                    </g>
                  </g>
                </g>
              );
            })}

            {visible.map((n) => {
              // The selected resource stays lit while another one is hovered.
              const dim = related && !related.has(n.id) && n.id !== selected;
              const ring = KIND[n.kind];
              const sc = STATUS[n.status];
              const isSel = selected === n.id;
              const isHover = hover === n.id;
              const below = n.y >= L(n.hub).y - 10;
              const show = shows(n.hub);
              return (
                <g
                  key={n.id}
                  ref={(el) => {
                    if (el) nodeRefs.current.set(n.id, el);
                    else nodeRefs.current.delete(n.id);
                  }}
                  className="sm-node cursor-pointer outline-none"
                  role="button"
                  tabIndex={show ? 0 : -1}
                  aria-hidden={!show}
                  aria-label={nodeLabel(n)}
                  aria-pressed={isSel}
                  opacity={!show ? 0 : dim ? 0.22 : n.kind === 'other' ? 0.72 : 1}
                  style={{
                    transform: `translate(${n.x}px, ${n.y}px)`,
                    transition: `transform ${glide}, opacity .35s`,
                    pointerEvents: show ? 'auto' : 'none',
                  }}
                  onMouseEnter={() => setHover(n.id)}
                  onMouseLeave={() => setHover(null)}
                  onFocus={() => setHover(n.id)}
                  onBlur={() => setHover(null)}
                  onClick={(e) => {
                    e.stopPropagation();
                    select(n);
                  }}
                  onKeyDown={onKeyActivate(() => select(n, true))}
                >
                  {n.status === 'starting' && (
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
                  <circle
                    r={n.r + 10}
                    fill={ring}
                    opacity={isSel ? 0.25 : isHover ? 0.18 : 0.09}
                    filter="url(#sm-soft)"
                  />
                  <circle
                    className="sm-focus"
                    r={n.r + 5}
                    fill="none"
                    stroke="var(--focus-border)"
                    strokeWidth={2}
                    opacity={0}
                  />
                  <circle
                    r={n.r}
                    fill="var(--map-node)"
                    stroke={ring}
                    strokeOpacity={isSel || isHover ? 1 : 0.6}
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
                    {n.mem ? fmtMem(n.mem) : n.status === 'stopped' ? m.stopped : '—'}
                  </text>
                </g>
              );
            })}
          </svg>

          {/* server switcher, as on the panel */}
          <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center px-2">
            <div
              className="glass pointer-events-auto flex items-center gap-0.5 rounded-full p-1 text-[12.5px]"
              onClick={(e) => e.stopPropagation()}
            >
              {[{ id: 'all', name: m.all }, ...HUBS].map((x) => {
                const on = view === x.id;
                return (
                  <button
                    key={x.id}
                    type="button"
                    onClick={() => zoom(x.id)}
                    aria-pressed={on}
                    className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 whitespace-nowrap transition ${on ? 'bg-[var(--tab-active-bg)] font-semibold text-[var(--tab-active-text)] shadow-[var(--tab-active-shadow)]' : 'text-[var(--muted)] hover:text-[var(--text-strong)]'}`}
                  >
                    {x.id !== 'all' && (
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ background: 'var(--ok)', boxShadow: `0 0 6px ${glowColor('var(--ok)')}` }}
                      />
                    )}
                    {x.name}
                  </button>
                );
              })}
            </div>
          </div>

          {/* the zoomed server's vitals, on the left (wide stages) */}
          {shownHub && wide && (
            <ServerCard key={shownHub.id} hub={shownHub} cpu={cpu[shownHub.id]} m={m} onBack={() => zoom('all')} />
          )}

          {/* the selected resource, on the right (wide) or at the bottom */}
          {sel && (
            <div
              className={`absolute z-10 ${wide ? 'top-16 right-4 w-[296px]' : 'inset-x-3 bottom-3 sm:left-auto sm:w-[320px]'}`}
              onClick={(e) => e.stopPropagation()}
            >
              <Detail
                key={sel.id}
                n={sel}
                m={m}
                kindLabel={kindLabel}
                onClose={() => setSelected(null)}
                onSelect={select}
              />
            </div>
          )}

          {/* layers, as on the panel (wide stages; below the stage on narrow ones) */}
          {!narrow && (
            <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-2">
              <Legend m={m} hidden={hidden} setHidden={setHidden} inView={inView} />
            </div>
          )}
        </div>

        {/* A group's canvas, in this frame: grows out of the group's node, shrinks back into it. */}
        {opened && (
          <div
            className="absolute inset-0 z-20"
            onClick={(e) => e.stopPropagation()}
            style={{
              transformOrigin: `${opened.x}px ${opened.y}px`,
              transform: entered ? 'none' : 'scale(0.08)',
              opacity: entered ? 1 : 0,
              transition: `transform ${OPEN}, opacity .4s`,
            }}
          >
            <GroupCanvas
              m={m.canvas}
              slug={opened.slug}
              backLabel={zoomed ? view : m.all}
              onBack={closeGroup}
              saved={layouts[opened.slug] ?? {}}
              onSaved={(p) => setLayouts((all) => ({ ...all, [opened.slug]: p }))}
              autoFocus={opened.keyboard}
            />
          </div>
        )}
        <p className="sr-only" aria-live="polite">
          {opened ? `${GROUPS.find((g) => g.slug === opened.slug)?.name}: ${m.canvas.label}` : announce}
        </p>
      </div>
      {narrow && (
        <div className="mt-3 flex justify-center" style={{ visibility: opened ? 'hidden' : undefined }}>
          <Legend m={m} hidden={hidden} setHidden={setHidden} inView={inView} />
        </div>
      )}
    </div>
  );
}

function Legend({
  m,
  hidden,
  setHidden,
  inView,
}: {
  m: M;
  hidden: Set<Kind>;
  setHidden: (s: Set<Kind>) => void;
  inView: (n: Res) => boolean;
}) {
  return (
    <div
      className="glass pointer-events-auto flex flex-wrap items-center justify-center gap-1 rounded-[var(--radius-card)] p-1.5 text-[12.5px] sm:rounded-full"
      onClick={(e) => e.stopPropagation()}
    >
      {(['group', 'supabase', 'app', 'service', 'other'] as Kind[]).map((k) => {
        const off = hidden.has(k);
        return (
          <button
            key={k}
            type="button"
            onClick={() => {
              const s = new Set(hidden);
              if (off) s.delete(k);
              else s.add(k);
              setHidden(s);
            }}
            className={`flex items-center gap-2 rounded-full px-3 py-1.5 transition ${off ? 'text-[var(--muted)] opacity-50' : 'bg-[var(--surface-3)]'}`}
            aria-pressed={!off}
          >
            <span
              className="h-2.5 w-2.5 rounded-full border-2"
              style={{
                borderColor: KIND[k],
                background: off ? 'transparent' : `color-mix(in srgb, ${KIND[k]} 40%, transparent)`,
              }}
            />
            {m.kinds[k]}
            <span className="text-[var(--muted)] tabular-nums">
              {RESOURCES.filter((x) => x.kind === k && inView(x)).length}
            </span>
          </button>
        );
      })}
      <span className="mx-1 hidden h-4 w-px bg-[var(--surface-4)] lg:block" />
      <span className="hidden items-center gap-2 px-2 text-[var(--muted)] lg:flex">
        <span className="h-[2px] w-5 rounded-full bg-[var(--cyan)]" /> {m.legendLinked}
      </span>
      <span className="hidden items-center gap-2 pr-2 text-[var(--muted)] lg:flex">
        <span className="h-[2px] w-5 rounded-full bg-[repeating-linear-gradient(90deg,var(--accent-line)_0_2px,transparent_2px_7px)]" />
        {m.legendRunning}
      </span>
    </div>
  );
}

function Bar({ label, value, color }: { label: string; value: number; color: string }) {
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <span className="eyebrow">{label}</span>
        <span className="num text-[22px] leading-none text-[var(--text-strong)]">
          {Math.round(value)}
          <span className="text-xs text-[var(--muted)]">%</span>
        </span>
      </div>
      <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--surface-3)]">
        <div
          className="h-full rounded-full"
          style={{ width: `${value}%`, background: color, transition: 'width .6s' }}
        />
      </div>
    </div>
  );
}

function ServerCard({ hub, cpu, m, onBack }: { hub: Hub; cpu: number; m: M; onBack: () => void }) {
  const mine = RESOURCES.filter((n) => n.hub === hub.id);
  return (
    <div className="sm-rise absolute top-16 left-4 z-10 w-[220px] space-y-3" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        onClick={onBack}
        className="glass inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] text-[var(--muted)] transition hover:text-[var(--text-strong)]"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
          <path d="M19 12H5m5-5-5 5 5 5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {m.back}
      </button>
      <div className="glass space-y-4 rounded-[var(--radius-card)] p-4">
        <div>
          <div className="flex items-center gap-2">
            <span
              className="h-2 w-2 rounded-full"
              style={{ background: 'var(--ok)', boxShadow: `0 0 8px ${glowColor('var(--ok)')}` }}
            />
            <span className="text-[17px] font-semibold tracking-tight text-[var(--text-strong)]">{hub.name}</span>
          </div>
          <div className="mt-0.5 text-[12px] text-[var(--muted)]">{hub.spec}</div>
        </div>
        <Bar label={m.core.cpu} value={cpu} color="var(--accent-line)" />
        <Bar label={m.core.ram} value={hub.ram} color="var(--cyan)" />
        <Bar label={m.core.disk} value={hub.disk} color="color-mix(in srgb, var(--text) 60%, transparent)" />
        <div className="space-y-1.5 border-t border-[var(--line)] pt-3 text-[12px]">
          {(['supabase', 'app', 'service', 'group'] as Kind[]).map((k) => (
            <div key={k} className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ background: KIND[k] }} />
              <span className="text-[var(--muted)]">{m.kinds[k]}</span>
              <span className="ml-auto tabular-nums">{mine.filter((n) => n.kind === k).length}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-[var(--line)] pt-2">
      <span className="text-[var(--muted)]">{label}</span>
      <span className="min-w-0 truncate text-right">{children}</span>
    </div>
  );
}

function StatusPill({ status, m }: { status: Status; m: M }) {
  const c = STATUS[status];
  return (
    <span className="inline-flex items-center gap-2 rounded-full bg-[var(--surface-1)] px-2.5 py-1 text-xs">
      <span className="relative inline-flex h-[7px] w-[7px]">
        {status === 'starting' && (
          <span
            className="absolute inset-0 rounded-full"
            style={{ background: c, animation: 'hangar-pulse 1.6s ease-out infinite' }}
          />
        )}
        <span
          className="relative h-[7px] w-[7px] rounded-full"
          style={{ background: c, boxShadow: `0 0 10px ${glowColor(c)}` }}
        />
      </span>
      {m.status[status]}
    </span>
  );
}

// Overview.tsx's Inspector and GroupInspector, without the actions.
function Detail({
  n,
  m,
  kindLabel,
  onClose,
  onSelect,
}: {
  n: Res;
  m: M;
  kindLabel: (n: { kind: Kind; ready?: boolean }) => string;
  onClose: () => void;
  onSelect: (n: Res) => void;
}) {
  const color = KIND[n.kind];
  const linkedTo = n.links.map((l) => RESOURCES.find((x) => x.id === l)).filter((x): x is Res => !!x);
  const usedBy = RESOURCES.filter((x) => x.links.includes(n.id));
  const list = linkedTo.length ? linkedTo : usedBy;
  const address = n.kind === 'group' || n.kind === 'other' ? null : n.sub;
  return (
    <div className="glass-strong sm-rise relative overflow-hidden rounded-[var(--radius-card)]">
      <div
        className="pointer-events-none absolute -top-24 -right-16 h-56 w-56 rounded-full blur-3xl"
        style={{ background: color, opacity: 0.2 }}
      />
      <div className="relative space-y-4 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="eyebrow flex items-center gap-1.5" style={{ color }}>
              <ResIcon kind={n.kind} brand={n.brand} size={13} />
              {kindLabel(n)}
            </div>
            <div className="mt-1.5 truncate text-[24px] leading-tight font-light tracking-tight text-[var(--text-strong)]">
              {n.name}
            </div>
          </div>
          <button
            type="button"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--muted)] transition hover:bg-[var(--surface-4)] hover:text-[var(--text-strong)]"
            onClick={onClose}
            aria-label={m.close}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden
            >
              <path d="M6 6l12 12M18 6 6 18" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        {n.kind !== 'other' && <StatusPill status={n.status} m={m} />}
        <div className="space-y-2 text-[13px]">
          <Row label={m.fields.server}>{n.hub}</Row>
          {address && (
            <Row label={m.fields.address}>
              <span className={address.includes('.') ? 'font-mono text-[12px]' : ''}>{address}</span>
            </Row>
          )}
          <Row label={m.fields.memory}>
            {n.mem ? fmtMem(n.mem) : n.status === 'stopped' ? m.stopped : m.noContainer}
          </Row>
        </div>
        {list.length > 0 && (
          <div className="space-y-1.5">
            <div className="eyebrow">{linkedTo.length ? m.fields.links : m.fields.usedBy}</div>
            {list.map((x) => (
              <button
                key={x.id}
                type="button"
                onClick={() => onSelect(x)}
                className="flex w-full items-center gap-2.5 rounded-[var(--radius-row)] bg-[var(--surface-1)] px-3 py-2 text-left text-[13px] transition hover:bg-[var(--surface-3)]"
              >
                <ResIcon kind={x.kind} brand={x.brand} size={15} />
                <span className="truncate">{x.name}</span>
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: STATUS[x.status] }} />
                <span className="ml-auto text-[var(--cyan)]" aria-hidden>
                  ↗
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
