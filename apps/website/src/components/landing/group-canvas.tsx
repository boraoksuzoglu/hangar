'use client';
// The panel's group canvas (/groups/:slug), opened from a group's node on the
// server map (server-map.tsx), in the map's own frame, the way the dashboard
// goes from the Overview to a group's page. One card per member (apps,
// services with their volumes, Supabase projects; a ready-made web app such
// as Umami is a service shown as an app) and per worker or cron job, dashed
// arrows for how they depend on each other (from the consumer to what it
// uses), laid out in layers (canvas-layout.ts, a copy of the panel's). Pan by
// dragging the background, zoom with the wheel or the buttons, drag cards to
// arrange them; a card opens a side panel with details.
//
// Cards, arrows, edge labels, the toolbar and the side panel are copied from
// apps/panel/src/pages/groups/GroupCanvas.tsx so the two look and behave alike; keep
// them in step. The panel's texts come from its locales; here they come from
// messages.ts (English only). Differences:
// - the demo data (GROUPS, which the server map also draws);
// - the toolbar's back control names the server it returns to, and Escape
//   (with no card open) goes back too;
// - the side panel has no actions (restart, redeploy, run now, remove from
//   group, open page) and there is no "Add members";
// - positions are kept in this page only (the panel saves them on the group);
// - the view moves through transforms in requestAnimationFrame rather than
//   React state, and zoom buttons, fit and "Reset layout" glide (at once with
//   reduced motion);
// - the wheel zooms once the canvas was clicked (a trackpad pinch at once), so
//   that scrolling the page over it still scrolls the page;
// - keyboard: arrow keys pan the focused canvas or move the focused card, and
//   the keys work only while focus is in the canvas;
// - narrow stages (phones): wide layers wrap onto two-card rows, the view is
//   fixed and fitted, and a tap opens a card's details (no pan, zoom or drag).

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { Messages } from '@/messages';
import { BrandLogo, type BrandId } from '../brands';
import { bounds, layered, place, route, type LEdge, type LNode, type Pos, type Rect } from './canvas-layout';
import { useReducedMotion } from './use-reduced-motion';

type M = Messages['servers']['map']['canvas'];
type NodeType = 'app' | 'service' | 'project' | 'worker' | 'cron';
type Status = keyof M['status'];
type GNode = {
  id: string;
  type: NodeType;
  slug: string;
  name: string;
  status: Status;
  server: string;
  /** Memory in MB; CPU in percent of one core. */
  mem?: number;
  cpu?: number;
  brand?: BrandId;
  domain?: string | null;
  memoryLimit?: string;
  lastDeploy?: { id: number; status: keyof M['deploy']; when: string; commit: string; message: string };
  templateName?: string;
  ready?: boolean;
  volumes?: { name: string; path: string }[];
  components?: string[];
  containers?: { name: string; mem: number }[];
  // Workers and cron jobs
  command?: string;
  schedule?: string;
  tz?: string;
  workerStatus?: string;
  lastRun?: string;
  lastStatus?: string;
  nextRun?: string;
};
type GEdge = { id: string; from: string; to: string; kind: 'service' | 'supabase' | 'route' | 'job'; label: string };
type Group = { slug: string; name: string; nodes: GNode[]; edges: GEdge[] };
type View = { x: number; y: number; k: number };
type Saved = Record<string, [number, number]>;

// ---------------------------------------------------------------- demo data (made up)

// Edges as the server builds them (groups/graph.ts): ids, kinds and labels.
const E = (kind: GEdge['kind'], from: string, to: string, label: string): GEdge => ({
  id: `${kind}:${from}>${to}`,
  from,
  to,
  kind,
  label,
});

// The groups of the server map's servers (made up). Each one is drawn as one
// node on the map (server-map.tsx) and opens as this canvas.
export const GROUPS: Group[] = [
  {
    slug: 'notes',
    name: 'Notes',
    nodes: [
      {
        id: 'app:notes-web',
        type: 'app',
        slug: 'notes-web',
        name: 'notes-web',
        status: 'running',
        server: 'main',
        mem: 164,
        cpu: 1.6,
        brand: 'nextjs',
        domain: 'notes.example.com',
        memoryLimit: '512m',
        lastDeploy: {
          id: 88,
          status: 'live',
          when: '3 hours ago',
          commit: 'c3e91a0',
          message: 'Share a note with a link',
        },
        containers: [{ name: 'web', mem: 164 }],
      },
      {
        id: 'job:notes-web:digest',
        type: 'cron',
        slug: 'digest',
        name: 'digest',
        status: 'scheduled',
        server: 'main',
        command: 'node scripts/digest.js',
        schedule: '0 7 * * 1',
        tz: 'UTC',
        lastRun: 'Monday, 07:00',
        lastStatus: 'ok',
        nextRun: 'next Monday, 07:00',
      },
      {
        id: 'project:notes',
        type: 'project',
        slug: 'notes',
        name: 'notes',
        status: 'running',
        server: 'main',
        mem: 372,
        cpu: 2.4,
        brand: 'supabase',
        domain: 'notes-db.example.com',
        components: ['auth', 'rest', 'storage', 'realtime'],
        volumes: [
          { name: 'notes-db', path: 'volumes/db/data' },
          { name: 'notes-storage', path: 'volumes/storage' },
        ],
        containers: [
          { name: 'db', mem: 158 },
          { name: 'realtime', mem: 66 },
          { name: 'storage', mem: 42 },
          { name: 'api-gw', mem: 40 },
          { name: 'rest', mem: 28 },
          { name: 'auth', mem: 22 },
          { name: 'meta', mem: 16 },
        ],
      },
      {
        id: 'service:notes-cache',
        type: 'service',
        slug: 'notes-cache',
        name: 'notes-cache',
        status: 'running',
        server: 'main',
        mem: 26,
        cpu: 0.4,
        brand: 'redis',
        templateName: 'Redis',
        volumes: [{ name: 'notes-cache-data', path: '/data' }],
        containers: [{ name: 'redis', mem: 26 }],
      },
    ],
    edges: [
      E('supabase', 'app:notes-web', 'project:notes', 'Supabase'),
      E('service', 'app:notes-web', 'service:notes-cache', 'uses'),
      E('job', 'job:notes-web:digest', 'app:notes-web', ''),
    ],
  },
  {
    slug: 'crm',
    name: 'CRM',
    nodes: [
      {
        id: 'app:portal',
        type: 'app',
        slug: 'portal',
        name: 'portal',
        status: 'starting',
        server: 'main',
        mem: 96,
        cpu: 0.9,
        brand: 'node',
        domain: 'portal.example.com',
        memoryLimit: '512m',
        lastDeploy: {
          id: 214,
          status: 'live',
          when: '1 min. ago',
          commit: 'f12ab9d',
          message: 'Merge duplicate contacts',
        },
        containers: [{ name: 'web', mem: 96 }],
      },
      {
        id: 'job:portal:sync',
        type: 'worker',
        slug: 'sync',
        name: 'sync',
        status: 'running',
        server: 'main',
        command: 'node dist/sync.js',
        workerStatus: 'Up 5 days',
      },
      {
        id: 'project:crm',
        type: 'project',
        slug: 'crm',
        name: 'crm',
        status: 'running',
        server: 'main',
        mem: 418,
        cpu: 3.1,
        brand: 'supabase',
        domain: 'crm-db.example.com',
        components: ['auth', 'rest', 'storage'],
        volumes: [
          { name: 'crm-db', path: 'volumes/db/data' },
          { name: 'crm-storage', path: 'volumes/storage' },
        ],
        containers: [
          { name: 'db', mem: 196 },
          { name: 'storage', mem: 58 },
          { name: 'api-gw', mem: 52 },
          { name: 'meta', mem: 44 },
          { name: 'rest', mem: 38 },
          { name: 'auth', mem: 30 },
        ],
      },
    ],
    edges: [E('supabase', 'app:portal', 'project:crm', 'Supabase'), E('job', 'job:portal:sync', 'app:portal', '')],
  },
  {
    slug: 'shop',
    name: 'Shop',
    nodes: [
      {
        id: 'app:storefront',
        type: 'app',
        slug: 'storefront',
        name: 'storefront',
        status: 'running',
        server: 'eu-2',
        mem: 182,
        cpu: 1.8,
        brand: 'nextjs',
        domain: 'shop.example.com',
        memoryLimit: '512m',
        lastDeploy: {
          id: 128,
          status: 'live',
          when: '2 hours ago',
          commit: 'a41c9e2',
          message: 'Show delivery dates at checkout',
        },
        containers: [{ name: 'web', mem: 182 }],
      },
      {
        id: 'app:shop-api',
        type: 'app',
        slug: 'shop-api',
        name: 'shop-api',
        status: 'running',
        server: 'eu-2',
        mem: 120,
        cpu: 2.6,
        brand: 'node',
        domain: null,
        memoryLimit: '512m',
        lastDeploy: {
          id: 131,
          status: 'live',
          when: '35 min. ago',
          commit: 'e07d1b4',
          message: 'Retry failed payment webhooks',
        },
        containers: [{ name: 'web', mem: 120 }],
      },
      {
        id: 'job:shop-api:mailer',
        type: 'worker',
        slug: 'mailer',
        name: 'mailer',
        status: 'running',
        server: 'eu-2',
        command: 'node dist/mailer.js',
        workerStatus: 'Up 2 hours',
      },
      {
        id: 'job:shop-api:nightly-report',
        type: 'cron',
        slug: 'nightly-report',
        name: 'nightly-report',
        status: 'scheduled',
        server: 'eu-2',
        command: 'node dist/report.js',
        schedule: '0 3 * * *',
        tz: 'UTC',
        lastRun: 'today, 03:00',
        lastStatus: 'ok',
        nextRun: 'tomorrow, 03:00',
      },
      {
        id: 'project:shop',
        type: 'project',
        slug: 'shop',
        name: 'shop',
        status: 'running',
        server: 'eu-2',
        mem: 395,
        cpu: 3.1,
        brand: 'supabase',
        domain: 'shop-db.example.com',
        components: ['auth', 'rest', 'storage', 'realtime'],
        volumes: [
          { name: 'shop-db', path: 'volumes/db/data' },
          { name: 'shop-storage', path: 'volumes/storage' },
        ],
        containers: [
          { name: 'db', mem: 170 },
          { name: 'realtime', mem: 70 },
          { name: 'storage', mem: 45 },
          { name: 'api-gw', mem: 42 },
          { name: 'rest', mem: 30 },
          { name: 'auth', mem: 22 },
          { name: 'meta', mem: 16 },
        ],
      },
      {
        id: 'service:queue',
        type: 'service',
        slug: 'queue',
        name: 'queue',
        status: 'running',
        server: 'eu-2',
        mem: 31,
        cpu: 0.5,
        brand: 'redis',
        templateName: 'Redis',
        volumes: [{ name: 'queue-data', path: '/data' }],
        containers: [{ name: 'redis', mem: 31 }],
      },
      {
        id: 'service:stats',
        type: 'service',
        slug: 'stats',
        name: 'stats',
        status: 'running',
        server: 'eu-2',
        mem: 150,
        cpu: 0.9,
        brand: 'umami',
        domain: 'stats.example.com',
        templateName: 'Umami',
        ready: true,
        volumes: [{ name: 'stats-db', path: '/var/lib/postgresql/data' }],
        containers: [
          { name: 'umami', mem: 112 },
          { name: 'db', mem: 38 },
        ],
      },
    ],
    edges: [
      E('route', 'app:storefront', 'app:shop-api', '/api/'),
      E('supabase', 'app:storefront', 'project:shop', 'Supabase'),
      E('supabase', 'app:shop-api', 'project:shop', 'Supabase'),
      E('service', 'app:shop-api', 'service:queue', 'uses'),
      E('job', 'job:shop-api:mailer', 'app:shop-api', ''),
      E('job', 'job:shop-api:nightly-report', 'app:shop-api', ''),
    ],
  },
  {
    slug: 'insights',
    name: 'Insights',
    nodes: [
      {
        id: 'service:analytics',
        type: 'service',
        slug: 'analytics',
        name: 'analytics',
        status: 'running',
        server: 'edge',
        mem: 412,
        cpu: 2.2,
        brand: 'plausible',
        domain: 'analytics.example.com',
        templateName: 'Plausible',
        ready: true,
        volumes: [
          { name: 'analytics-plausible-data', path: '/var/lib/plausible' },
          { name: 'analytics-db-data', path: '/var/lib/postgresql/data' },
          { name: 'analytics-event-data', path: '/var/lib/clickhouse' },
          { name: 'analytics-event-logs', path: '/var/log/clickhouse-server' },
        ],
        containers: [
          { name: 'plausible_events_db', mem: 214 },
          { name: 'plausible', mem: 157 },
          { name: 'plausible_db', mem: 41 },
        ],
      },
      {
        id: 'app:collector',
        type: 'app',
        slug: 'collector',
        name: 'collector',
        status: 'running',
        server: 'edge',
        mem: 72,
        cpu: 0.7,
        brand: 'node',
        domain: 'collect.example.com',
        memoryLimit: '256m',
        lastDeploy: {
          id: 47,
          status: 'live',
          when: 'yesterday, 16:20',
          commit: '5b9f03c',
          message: 'Batch inserts per minute',
        },
        containers: [{ name: 'web', mem: 72 }],
      },
      {
        id: 'job:collector:rollup',
        type: 'cron',
        slug: 'rollup',
        name: 'rollup',
        status: 'scheduled',
        server: 'edge',
        command: 'node dist/rollup.js',
        schedule: '*/15 * * * *',
        tz: 'UTC',
        lastRun: '6 min. ago',
        lastStatus: 'ok',
        nextRun: 'in 9 min.',
      },
      {
        id: 'service:metrics',
        type: 'service',
        slug: 'metrics',
        name: 'metrics',
        status: 'running',
        server: 'edge',
        mem: 58,
        cpu: 0.3,
        brand: 'postgres',
        templateName: 'PostgreSQL',
        volumes: [{ name: 'metrics-data', path: '/var/lib/postgresql/data' }],
        containers: [{ name: 'postgres', mem: 58 }],
      },
    ],
    edges: [
      E('service', 'app:collector', 'service:metrics', 'uses'),
      E('job', 'job:collector:rollup', 'app:collector', ''),
    ],
  },
];

// ---------------------------------------------------------------- sizes and looks (GroupCanvas.tsx)

const W = 272;
const JOB_W = 224;
const TOP_H = 104;
const ROW_H = 34;
const CHIPS_H = 34;
const JOB_H = 68;
const MIN_K = 0.25;
const MAX_K = 2;
// Narrow stages: at most two cards in a row, closer together.
const NARROW = 640;
const NARROW_GAP_X = 32;
const NARROW_GAP_Y = 72;
const NARROW_ROW = 2 * W + NARROW_GAP_X;
const TOP = 64; // the toolbar

const isJob = (n: GNode) => n.type === 'worker' || n.type === 'cron';
const sizeOf = (n: GNode) => {
  if (isJob(n)) return { w: JOB_W, h: JOB_H };
  const vols = n.volumes?.length ?? 0;
  return { w: W, h: TOP_H + (n.type === 'project' ? CHIPS_H : 0) + vols * ROW_H };
};
// Initial order inside a layer: apps, jobs, projects, services; then by name.
const ORDER: Record<NodeType, number> = { app: 0, worker: 1, cron: 2, project: 3, service: 4 };
// A ready-made web app (template service with category "app").
const isReady = (n: GNode) => n.type === 'service' && !!n.ready;
const orderOf = (n: GNode) => (isReady(n) ? ORDER.app : ORDER[n.type]);
const typeKey = (n: GNode) => (isReady(n) ? 'ready' : n.type);

const STATUS: Record<Status, { color: string; pulse?: boolean }> = {
  running: { color: 'var(--ok)' },
  starting: { color: 'var(--warn)', pulse: true },
  scheduled: { color: 'var(--cyan)' },
  stopped: { color: 'var(--muted)' },
};
// Same name in every language (Supabase component names).
const COMPONENT_LABEL: Record<string, string> = {
  auth: 'Auth',
  rest: 'REST',
  storage: 'Storage',
  realtime: 'Realtime',
  imgproxy: 'imgproxy',
};

const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''));
const fmtMem = (mb: number | undefined) =>
  mb == null || mb <= 0 ? '—' : mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
const fmtCpu = (c: number | undefined) => (c == null ? '—' : `${c.toFixed(1)}%`);
// theme.tsx: coloured glows soften in the light theme.
const glow = (c: string) => `0 0 10px color-mix(in srgb, ${c} var(--glow-strength), transparent)`;
const clampK = (k: number) => Math.min(MAX_K, Math.max(MIN_K, k));

/**
 * Narrow stages only: each layer of the automatic layout, left to right,
 * wraps onto rows of at most `max` wide, and the rows are stacked again.
 */
function wrapRows(nodes: LNode[], pos: Pos, max: number): Pos {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const layers = new Map<number, string[]>();
  for (const n of nodes) if (pos[n.id]) layers.set(pos[n.id].y, [...(layers.get(pos[n.id].y) ?? []), n.id]);
  const out: Pos = {};
  let y = 0;
  for (const [, ids] of [...layers.entries()].sort((a, b) => a[0] - b[0])) {
    ids.sort((a, b) => pos[a].x - pos[b].x);
    const rows: string[][] = [];
    let width = 0;
    for (const id of ids) {
      const w = byId.get(id)!.w;
      const row = rows[rows.length - 1];
      if (row && width + NARROW_GAP_X + w <= max) {
        row.push(id);
        width += NARROW_GAP_X + w;
      } else {
        rows.push([id]);
        width = w;
      }
    }
    for (const row of rows) {
      const rw = row.reduce((a, id) => a + byId.get(id)!.w, 0) + NARROW_GAP_X * (row.length - 1);
      let x = -rw / 2;
      for (const id of row) {
        out[id] = { x: Math.round(x), y };
        x += byId.get(id)!.w + NARROW_GAP_X;
      }
      y += Math.max(...row.map((id) => byId.get(id)!.h)) + NARROW_GAP_Y;
    }
  }
  return out;
}

// ---------------------------------------------------------------- small pieces

/** The group's icon: a stack of layers (groups/GroupTag.tsx's GroupIcon). */
function GroupIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="m12 3 9 5-9 5-9-5z" />
      <path d="m3 13 9 5 9-5" />
      <path d="m3 17.5 9 5 9-5" opacity={0.55} />
    </svg>
  );
}

/** ui/Status.tsx's Dot: a glowing status dot, pulsing while something is in progress. */
function Dot({ color, pulse = false, size = 8 }: { color: string; pulse?: boolean; size?: number }) {
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      {pulse && (
        <span
          className="absolute inset-0 rounded-full"
          style={{ background: color, animation: 'hangar-pulse 1.6s ease-out infinite' }}
        />
      )}
      <span
        className="relative rounded-full"
        style={{ width: size, height: size, background: color, boxShadow: glow(color) }}
      />
    </span>
  );
}

function NodeIcon({ n, size = 18 }: { n: GNode; size?: number }) {
  if (n.brand) return <BrandLogo id={n.brand} size={size} />;
  const p = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  return n.type === 'cron' ? (
    <svg {...p}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </svg>
  ) : (
    <svg {...p}>
      <path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.7" />
      <path d="M20 4v4.7h-4.7" />
      <path d="M20 12a8 8 0 0 1-13.7 5.6L4 15.3" />
      <path d="M4 20v-4.7h4.7" />
    </svg>
  );
}

function VolumeIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M3 14h18" />
      <circle cx="7.5" cy="17" r="0.6" fill="currentColor" />
    </svg>
  );
}

function StatusLine({ status, m, size = 7 }: { status: Status; m: M; size?: number }) {
  const s = STATUS[status];
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Dot color={s.color} pulse={s.pulse} size={size} />
      <span className="truncate">{m.status[status]}</span>
    </span>
  );
}

// ---------------------------------------------------------------- cards

type CardProps = {
  n: GNode;
  m: M;
  x: number;
  y: number;
  selected: boolean;
  dim: boolean;
  dragging: boolean;
  fixed: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
  onSelect: (id: string) => void;
  onKey: (e: ReactKeyboardEvent, id: string) => void;
  onHover: (id: string | null) => void;
};

const Card = memo(function Card({
  n,
  m,
  x,
  y,
  selected,
  dim,
  dragging,
  fixed,
  onPointerDown,
  onSelect,
  onKey,
  onHover,
}: CardProps) {
  const status = m.status[n.status];
  const { w, h } = sizeOf(n);
  const mem = n.mem != null && n.mem > 0 ? fmtMem(n.mem) : null;
  const sub =
    n.type === 'app'
      ? n.domain || m.card.noDomain
      : n.type === 'service'
        ? n.domain || (n.templateName && n.templateName !== n.name ? n.templateName : n.slug)
        : n.type === 'project'
          ? n.domain || m.card.supabaseProject
          : n.type === 'cron'
            ? n.schedule
            : n.command;
  return (
    <div
      data-card={n.id}
      role="button"
      tabIndex={0}
      aria-label={`${m.type[typeKey(n)]} ${n.name}, ${status}`}
      aria-pressed={selected}
      onPointerDown={(e) => onPointerDown(e, n.id)}
      onClick={fixed ? () => onSelect(n.id) : undefined}
      onKeyDown={(e) => onKey(e, n.id)}
      onPointerEnter={(e) => e.pointerType === 'mouse' && onHover(n.id)}
      onPointerLeave={() => onHover(null)}
      onFocus={() => onHover(n.id)}
      onBlur={() => onHover(null)}
      className={`absolute top-0 left-0 flex flex-col overflow-hidden rounded-[var(--radius-panel)] border text-left outline-none select-none transition-[box-shadow,border-color,opacity] duration-150 focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)] ${
        selected ? 'border-[var(--accent-line)]' : 'border-[var(--line-strong)] hover:border-[var(--muted)]'
      } ${dragging ? 'cursor-grabbing' : 'cursor-pointer'}`}
      style={{
        transform: `translate3d(${x}px, ${y}px, 0)`,
        width: w,
        height: h,
        zIndex: dragging ? 4 : selected ? 3 : 2,
        opacity: dim ? 0.45 : 1,
        background: 'var(--panel-solid)',
        boxShadow: selected
          ? '0 0 0 4px color-mix(in srgb, var(--accent) 18%, transparent), var(--shadow-node-selected)'
          : dragging
            ? 'var(--shadow-node-hover)'
            : 'var(--shadow-node)',
      }}
    >
      {isJob(n) ? (
        <div className="flex h-full items-center gap-3 px-3.5">
          <span
            className="grid h-8 w-8 shrink-0 place-items-center rounded-[var(--radius-tile)] border border-[var(--line)] text-[var(--muted)]"
            style={{ background: 'var(--panel-2)' }}
          >
            <NodeIcon n={n} size={15} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-[13.5px] font-semibold">{n.name}</span>
              <span className="shrink-0 text-[10.5px] tracking-wide text-[var(--muted)] uppercase">
                {n.type === 'cron' ? 'cron' : 'worker'}
              </span>
            </span>
            <span className="block truncate font-mono text-[11.5px] text-[var(--muted)]">{sub}</span>
          </span>
          <span title={status}>
            <Dot color={STATUS[n.status].color} pulse={STATUS[n.status].pulse} size={7} />
          </span>
        </div>
      ) : (
        <>
          <div className="flex shrink-0 flex-col justify-between px-4 pt-3.5 pb-3" style={{ height: TOP_H }}>
            <div className="flex items-start gap-3">
              <span
                className="grid h-9 w-9 shrink-0 place-items-center rounded-[var(--radius-tile)] border border-[var(--line)]"
                style={{ background: 'var(--panel-2)' }}
              >
                <NodeIcon n={n} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14.5px] leading-5 font-semibold tracking-tight">{n.name}</span>
                <span
                  className={`block truncate text-[12px] text-[var(--muted)] ${n.type === 'app' && !n.domain ? 'italic' : ''}`}
                >
                  {sub}
                </span>
              </span>
              <span
                className="max-w-[84px] shrink-0 truncate rounded-[var(--radius-pill)] border border-[var(--line)] px-2 py-0.5 text-[10.5px] text-[var(--muted)]"
                title={fill(m.card.server, { name: n.server })}
              >
                {n.server}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 text-[12.5px]">
              <StatusLine status={n.status} m={m} />
              {mem && <span className="shrink-0 text-[var(--muted)] tabular-nums">{mem}</span>}
            </div>
          </div>
          {n.type === 'project' && (
            <div
              className="flex shrink-0 items-center gap-1 overflow-hidden border-t border-[var(--line)] px-4"
              style={{ height: CHIPS_H }}
            >
              {(n.components ?? []).map((c) => (
                <span
                  key={c}
                  className="rounded-[var(--radius-pill)] border border-[var(--line)] px-1.5 py-px text-[10.5px] text-[var(--muted)]"
                >
                  {COMPONENT_LABEL[c] ?? c}
                </span>
              ))}
            </div>
          )}
          {(n.volumes ?? []).map((v) => (
            <div
              key={v.name}
              className="flex shrink-0 items-center gap-2 border-t border-[var(--line)] px-4 text-[12px] text-[var(--muted)]"
              style={{ height: ROW_H }}
              title={`${v.name} · ${v.path}`}
            >
              <VolumeIcon />
              <span className="truncate">{v.name}</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
});

// ---------------------------------------------------------------- the canvas

/**
 * One group's canvas, filling its parent (the server map's frame). `saved`
 * holds the positions the visitor arranged, kept by the parent between
 * openings; `onBack` returns to the map (the back control, or Escape).
 */
export function GroupCanvas({
  m,
  slug,
  backLabel,
  onBack,
  saved: savedAll,
  onSaved,
  autoFocus,
}: {
  m: M;
  slug: string;
  backLabel: string;
  onBack: () => void;
  saved: Saved;
  onSaved: (s: Saved) => void;
  autoFocus?: boolean;
}) {
  const reduced = useReducedMotion();
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const pct = useRef<HTMLSpanElement>(null);
  const g = GROUPS.find((x) => x.slug === slug)!;
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const width = size?.w ?? null;
  const height = size?.h ?? 0;
  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; x: number; y: number } | null>(null);
  const [tween, setTween] = useState<Pos | null>(null);
  const [panning, setPanning] = useState(false);
  const [wheelHint, setWheelHint] = useState(false);
  const [announce, setAnnounce] = useState('');

  const fixed = width != null && width < NARROW;
  // Narrow stages use the automatic layout only.
  const saved = useMemo(() => (fixed ? {} : savedAll), [fixed, savedAll]);
  const savedRef = useRef(savedAll);
  savedRef.current = savedAll;
  const setSaved = useCallback((fn: (s: Saved) => Saved) => onSaved(fn(savedRef.current)), [onSaved]);

  // ---- layout (as in the panel; wrapped on narrow stages)
  const nodes = g.nodes;
  const lnodes: LNode[] = useMemo(
    () =>
      nodes.map((n) => ({
        id: n.id,
        ...sizeOf(n),
        data: (n.type === 'service' && !isReady(n)) || n.type === 'project',
        order: `${orderOf(n)}${n.name}`,
      })),
    [nodes],
  );
  const ledges: LEdge[] = useMemo(() => g.edges.map((e) => ({ id: e.id, from: e.from, to: e.to })), [g.edges]);
  const auto = useMemo(() => {
    const p = layered(lnodes, ledges);
    return fixed ? wrapRows(lnodes, p, NARROW_ROW) : p;
  }, [lnodes, ledges, fixed]);
  const placed = useMemo(() => place(lnodes, auto, saved), [lnodes, auto, saved]);
  const pos = useMemo(
    () => (drag ? { ...placed, [drag.id]: { x: drag.x, y: drag.y } } : (tween ?? placed)),
    [drag, tween, placed],
  );
  const rects = useMemo(() => {
    const r: Record<string, Rect> = {};
    for (const n of lnodes) if (pos[n.id]) r[n.id] = { ...pos[n.id], w: n.w, h: n.h };
    return r;
  }, [lnodes, pos]);
  const routed = useMemo(() => route(ledges, rects), [ledges, rects]);
  const edgeById = useMemo(() => new Map(g.edges.map((e) => [e.id, e])), [g.edges]);

  // ---- the view: kept in a ref and painted in an animation frame
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const frame = useRef(0);
  const glideFrame = useRef(0);
  const moved = useRef(false); // the user panned or zoomed: no refit on resize
  const [fitted, setFitted] = useState(false);
  const paint = useCallback(() => {
    frame.current = 0;
    const v = view.current;
    if (world.current) world.current.style.transform = `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.k})`;
    if (stage.current) {
      stage.current.style.backgroundSize = `${24 * v.k}px ${24 * v.k}px`;
      stage.current.style.backgroundPosition = `${v.x}px ${v.y}px`;
    }
    if (pct.current) pct.current.textContent = `${Math.round(v.k * 100)}%`;
  }, []);
  const setView = useCallback(
    (v: View) => {
      cancelAnimationFrame(glideFrame.current);
      view.current = v;
      if (!frame.current) frame.current = requestAnimationFrame(paint);
    },
    [paint],
  );
  // A short glide to a view; around a fixed point when zooming (it stays put).
  const glideTo = useCallback(
    (to: View, anchor?: { x: number; y: number }) => {
      if (reduced) return setView(to);
      cancelAnimationFrame(glideFrame.current);
      const from = view.current;
      const t0 = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - t0) / 320);
        const e = 1 - (1 - t) ** 3;
        const k = from.k * (to.k / from.k) ** e;
        view.current = anchor
          ? {
              k,
              x: anchor.x - ((anchor.x - from.x) / from.k) * k,
              y: anchor.y - ((anchor.y - from.y) / from.k) * k,
            }
          : { k, x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e };
        paint();
        if (t < 1) glideFrame.current = requestAnimationFrame(step);
      };
      glideFrame.current = requestAnimationFrame(step);
    },
    [reduced, setView, paint],
  );
  // The zoom label is written by paint(); fill it when the controls appear.
  useLayoutEffect(() => {
    if (!fixed) paint();
  }, [fixed, paint]);
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      cancelAnimationFrame(glideFrame.current);
    },
    [],
  );

  const box = useMemo(() => bounds(Object.values(rects)), [rects]);
  const PAD = fixed ? 14 : 48;
  // Narrow stages are fixed: the whole drawing, as large as it fits (no lower limit).
  const fitView = useCallback(
    (b: Rect | null): View | null => {
      if (!b || !width || !height) return null;
      const fitK = Math.min(1, (width - PAD * 2) / b.w, (height - TOP - PAD * 2) / b.h);
      const k = fixed ? fitK : Math.max(MIN_K, fitK);
      return { x: width / 2 - (b.x + b.w / 2) * k, y: TOP + (height - TOP) / 2 - (b.y + b.h / 2) * k, k };
    },
    [width, height, fixed, PAD],
  );
  const fit = useCallback(
    (b: Rect | null = box) => {
      const v = fitView(b);
      if (!v) return;
      moved.current = false;
      glideTo(v);
    },
    [box, fitView, glideTo],
  );

  // The frame's size (measured before the first paint); fit when it changes, unless the user moved the view.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => setSize({ w: Math.round(el.clientWidth), h: Math.round(el.clientHeight) });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const boxRef = useRef(box);
  boxRef.current = box;
  useLayoutEffect(() => {
    if (!width) return;
    if (moved.current && !fixed) return;
    const v = fitView(boxRef.current);
    if (v) {
      cancelAnimationFrame(glideFrame.current);
      view.current = v;
      paint();
    }
    setFitted(true);
  }, [width, height, fixed, fitView, paint]);
  // Opened from the keyboard: focus on the canvas.
  useEffect(() => {
    if (autoFocus) stage.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  const zoomAt = useCallback(
    (factor: number, cx?: number, cy?: number, smooth = false) => {
      if (!width) return;
      const v = view.current;
      const k = clampK(v.k * factor);
      const px = cx ?? width / 2;
      const py = cy ?? height / 2;
      moved.current = true;
      const to = { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
      if (smooth) glideTo(to, { x: px, y: py });
      else setView(to);
    },
    [width, height, glideTo, setView],
  );

  // Wheel: zooms around the pointer once the canvas was clicked (a pinch, which
  // comes with ctrlKey, at once); otherwise the page scrolls and a hint shows.
  const engaged = useRef(false);
  useEffect(() => {
    const el = stage.current;
    if (!el || fixed) return;
    let timer = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !engaged.current) {
        setWheelHint(true);
        window.clearTimeout(timer);
        timer = window.setTimeout(() => setWheelHint(false), 1600);
        return;
      }
      e.preventDefault();
      setWheelHint(false);
      const r = el.getBoundingClientRect();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
    };
    const leave = () => (engaged.current = false);
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('pointerleave', leave);
    return () => {
      window.clearTimeout(timer);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerleave', leave);
    };
  }, [zoomAt, fixed]);

  // Background: pan with one pointer, pinch to zoom with two (touch
  // screens); a click without moving closes the panel. (GroupCanvas.tsx)
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ d: number; mx: number; my: number; v: View } | null>(null);
  const onBgDown = (e: ReactPointerEvent) => {
    engaged.current = true;
    setWheelHint(false);
    if (fixed || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const el = stage.current;
    if (!el) return;
    const live = fingers.current;
    live.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const startPinch = () => {
      const [a, b] = [...live.values()];
      const r = el.getBoundingClientRect();
      pinch.current = {
        d: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        mx: (a.x + b.x) / 2 - r.left,
        my: (a.y + b.y) / 2 - r.top,
        v: view.current,
      };
    };
    // A second finger: the first one's listeners follow both.
    if (live.size > 1) {
      if (live.size === 2) startPinch();
      return;
    }
    let lead = e.pointerId;
    let start = { x: e.clientX, y: e.clientY, vx: view.current.x, vy: view.current.y };
    let didMove = false;
    const move = (ev: PointerEvent) => {
      if (live.has(ev.pointerId)) live.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      const p = pinch.current;
      if (p && live.size >= 2) {
        const [a, b] = [...live.values()];
        const r = el.getBoundingClientRect();
        const k = clampK((p.v.k * Math.hypot(a.x - b.x, a.y - b.y)) / p.d);
        const mx = (a.x + b.x) / 2 - r.left;
        const my = (a.y + b.y) / 2 - r.top;
        // The point that was under the fingers stays under them.
        setView({ k, x: mx - ((p.mx - p.v.x) / p.v.k) * k, y: my - ((p.my - p.v.y) / p.v.k) * k });
        didMove = moved.current = true;
        return;
      }
      if (ev.pointerId !== lead) return;
      const dx = ev.clientX - start.x;
      const dy = ev.clientY - start.y;
      if (!didMove && Math.hypot(dx, dy) < 3) return;
      if (!didMove) setPanning(true);
      didMove = moved.current = true;
      setView({ ...view.current, x: start.vx + dx, y: start.vy + dy });
    };
    const up = (ev: PointerEvent) => {
      live.delete(ev.pointerId);
      if (live.size < 2) pinch.current = null;
      if (live.size === 1) {
        // Back to one finger: pan from where it is now.
        const [[id, f]] = [...live.entries()];
        lead = id;
        start = { x: f.x, y: f.y, vx: view.current.x, vy: view.current.y };
        return;
      }
      if (live.size > 0) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      setPanning(false);
      if (!didMove) setSelected(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // Cards: drag to move (kept on release), click to select; one render per frame while dragging.
  const posRef = useRef(placed);
  posRef.current = placed;
  const onCardDown = useCallback(
    (e: ReactPointerEvent, id: string) => {
      engaged.current = true;
      if (fixed) return; // a tap: onClick
      if (e.button !== 0) return;
      e.stopPropagation();
      const p = posRef.current[id];
      if (!p) return;
      const d = { id, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y, moved: false };
      let raf = 0;
      let next: { id: string; x: number; y: number } | null = null;
      const at = (ev: PointerEvent) => ({
        id,
        x: Math.round(d.ox + (ev.clientX - d.sx) / view.current.k),
        y: Math.round(d.oy + (ev.clientY - d.sy) / view.current.k),
      });
      const move = (ev: PointerEvent) => {
        if (!d.moved && Math.hypot(ev.clientX - d.sx, ev.clientY - d.sy) < 4) return;
        d.moved = true;
        next = at(ev);
        if (!raf)
          raf = requestAnimationFrame(() => {
            raf = 0;
            setDrag(next);
          });
      };
      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        cancelAnimationFrame(raf);
        if (!d.moved) {
          if (ev.type === 'pointerup') setSelected((s) => (s === id ? null : id));
          return;
        }
        const q = at(ev);
        setSaved((s) => ({ ...s, [id]: [q.x, q.y] }));
        setDrag(null);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    },
    [fixed, setSaved],
  );
  const onSelect = useCallback((id: string) => setSelected((s) => (s === id ? null : id)), []);
  const nameOf = useCallback((id: string) => nodes.find((n) => n.id === id)?.name ?? id, [nodes]);
  // Enter / Space open the card; arrow keys move it (wide stages).
  const onCardKey = useCallback(
    (e: ReactKeyboardEvent, id: string) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setSelected(id);
        return;
      }
      const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!dir || fixed || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      const p = posRef.current[id];
      const step = e.shiftKey ? 64 : 16;
      setSaved((s) => ({ ...s, [id]: [p.x + dir[0] * step, p.y + dir[1] * step] }));
      setAnnounce(fill(m.moved, { name: nameOf(id) }));
    },
    [fixed, setSaved, m.moved, nameOf],
  );
  const onHover = useCallback((id: string | null) => setHover(id), []);

  // Keys while focus is in the canvas: Escape closes the panel (focus back on
  // the card), + / - zoom, 0 fits, arrow keys on the canvas itself pan.
  const focusCard = (id: string) =>
    requestAnimationFrame(() =>
      world.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }),
    );
  const onRootKey = (e: ReactKeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!selected) return onBack();
      const id = selected;
      setSelected(null);
      focusCard(id);
      return;
    }
    if (fixed) return;
    if (e.key === '+' || e.key === '=') zoomAt(1.2, undefined, undefined, true);
    else if (e.key === '-') zoomAt(1 / 1.2, undefined, undefined, true);
    else if (e.key === '0') fit();
    else if (e.target === stage.current) {
      const dir = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
      if (!dir) return;
      e.preventDefault();
      const step = e.shiftKey ? 240 : 60;
      moved.current = true;
      const v = view.current;
      glideTo({ ...v, x: v.x + dir[0] * step, y: v.y + dir[1] * step });
      return;
    } else return;
    e.preventDefault();
  };

  const sel = nodes.find((n) => n.id === selected) ?? null;
  useEffect(() => {
    if (sel) setAnnounce(`${sel.name}: ${m.type[typeKey(sel)]}, ${m.status[sel.status]}`);
  }, [sel, m]);

  const focus = hover ?? selected;
  const related = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    for (const e of g.edges)
      if (e.from === focus || e.to === focus) {
        s.add(e.from);
        s.add(e.to);
      }
    return s;
  }, [focus, g.edges]);

  // Reset layout: the cards glide back to the automatic layout, and the view fits it.
  const tweenFrame = useRef(0);
  const reset = () => {
    const from = placed;
    const to = place(lnodes, auto, {});
    setSaved(() => ({}));
    const toBox = bounds(lnodes.map((n) => ({ ...to[n.id], w: n.w, h: n.h })));
    fit(toBox);
    if (reduced) return;
    cancelAnimationFrame(tweenFrame.current);
    const t0 = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / 380);
      const e = 1 - (1 - t) ** 3;
      if (t >= 1) return setTween(null);
      const p: Pos = {};
      for (const id of Object.keys(to)) {
        const a = from[id] ?? to[id];
        p[id] = { x: a.x + (to[id].x - a.x) * e, y: a.y + (to[id].y - a.y) * e };
      }
      setTween(p);
      tweenFrame.current = requestAnimationFrame(step);
    };
    tweenFrame.current = requestAnimationFrame(step);
  };
  useEffect(() => () => cancelAnimationFrame(tweenFrame.current), []);

  const servers = new Set(nodes.filter((n) => !isJob(n)).map((n) => n.server));
  const members = nodes.filter((n) => !isJob(n)).length;
  const hasSaved = Object.keys(saved).length > 0;
  const keysId = 'gc-keys';

  return (
    <div ref={root} className="group-canvas absolute inset-0" onKeyDown={onRootKey}>
      <div
        className="absolute inset-0 overflow-hidden"
        style={{ background: 'color-mix(in srgb, var(--bg) 82%, transparent)' }}
      >
        <div
          ref={stage}
          tabIndex={fixed ? -1 : 0}
          role="group"
          aria-roledescription={m.label}
          aria-label={`${g.name}. ${m.description}`}
          aria-describedby={fixed ? undefined : keysId}
          className={`absolute inset-0 outline-none select-none focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-inset ${
            fixed ? '' : `touch-none ${panning ? 'cursor-grabbing' : 'cursor-grab'}`
          }`}
          onPointerDown={onBgDown}
          onClick={fixed ? (e) => e.target === e.currentTarget && setSelected(null) : undefined}
          style={{
            backgroundImage: 'radial-gradient(circle, var(--canvas-dot) 1px, transparent 1.3px)',
            backgroundSize: '24px 24px',
          }}
        >
          <div
            ref={world}
            className="absolute top-0 left-0 origin-top-left transition-opacity duration-300"
            style={{ opacity: fitted ? 1 : 0, willChange: 'transform' }}
          >
            <div>
              <svg className="absolute top-0 left-0 overflow-visible" width="1" height="1" aria-hidden>
                <defs>
                  {(['idle', 'on'] as const).map((k) => (
                    <marker
                      key={k}
                      id={`gc-arrow-${k}`}
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="9"
                      markerHeight="9"
                      markerUnits="userSpaceOnUse"
                      orient="auto"
                    >
                      <path d="M0,1 L9,5 L0,9 z" style={{ fill: k === 'on' ? 'var(--accent-line)' : 'var(--muted)' }} />
                    </marker>
                  ))}
                </defs>
                {routed.map((r) => {
                  const e = edgeById.get(r.id)!;
                  const on = !!focus && (e.from === focus || e.to === focus);
                  return (
                    <path
                      key={r.id}
                      d={r.d}
                      fill="none"
                      strokeWidth={on ? 1.8 : 1.4}
                      strokeDasharray="6 5"
                      strokeLinecap="round"
                      markerEnd={`url(#gc-arrow-${on ? 'on' : 'idle'})`}
                      className="gc-edge"
                      style={{
                        stroke: on ? 'var(--accent-line)' : 'var(--muted)',
                        opacity: focus && !on ? 0.3 : on ? 1 : 0.75,
                        transition: 'opacity .15s, stroke .15s',
                      }}
                    />
                  );
                })}
              </svg>
              {routed.map((r) => {
                const e = edgeById.get(r.id)!;
                if (!e.label || !r.label) return null;
                const on = !!focus && (e.from === focus || e.to === focus);
                return (
                  <div
                    key={`l:${r.id}`}
                    className={`pointer-events-none absolute top-0 left-0 rounded-[var(--radius-pill)] border px-2 py-0.5 text-[11px] whitespace-nowrap ${e.kind === 'route' ? 'font-mono' : ''}`}
                    style={{
                      transform: `translate3d(${r.label.x}px, ${r.label.y}px, 0) translate(-50%, -50%)`,
                      zIndex: 1,
                      background: 'var(--panel-solid)',
                      borderColor: on ? 'var(--accent-line)' : 'var(--line)',
                      color: on ? 'var(--text)' : 'var(--muted)',
                      opacity: focus && !on ? 0.4 : 1,
                      transition: 'opacity .15s, border-color .15s',
                    }}
                  >
                    {e.label}
                  </div>
                );
              })}
              {nodes.map((n) =>
                pos[n.id] ? (
                  <Card
                    key={n.id}
                    n={n}
                    m={m}
                    x={pos[n.id].x}
                    y={pos[n.id].y}
                    selected={selected === n.id}
                    dim={!!related && !related.has(n.id)}
                    dragging={drag?.id === n.id}
                    fixed={fixed}
                    onPointerDown={onCardDown}
                    onSelect={onSelect}
                    onKey={onCardKey}
                    onHover={onHover}
                  />
                ) : null,
              )}
            </div>
          </div>
        </div>

        {/* Toolbar: back to the map, the group, and the view's controls. */}
        <div className="pointer-events-none absolute inset-x-3 top-3 z-10 flex flex-wrap items-start justify-between gap-2 sm:gap-3">
          <div className="glass pointer-events-auto flex max-w-full min-w-0 items-center gap-2 rounded-[var(--radius-control)] py-1 pr-4 pl-1">
            <button
              type="button"
              onClick={onBack}
              aria-label={fill(m.backTo, { name: backLabel })}
              title={m.backTitle}
              className="flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--radius-control-sm)] px-2.5 text-[13px] text-[var(--muted)] transition hover:bg-[var(--panel-2)] hover:text-[var(--text)] focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)] focus-visible:outline-none"
            >
              <span aria-hidden>←</span>
              {backLabel}
            </button>
            <span className="h-4 w-px shrink-0 bg-[var(--line-strong)]" aria-hidden />
            <span className="shrink-0 text-[var(--group)]">
              <GroupIcon size={15} />
            </span>
            <span className="truncate text-[15px] font-semibold tracking-tight text-[var(--text-strong)]">
              {g.name}
            </span>
            <span className="hidden shrink-0 text-[12.5px] text-[var(--muted)] min-[420px]:inline">
              {fill(m.resources, { n: members })}
              {servers.size > 1 ? ` · ${fill(m.servers, { n: servers.size })}` : ''}
            </span>
          </div>
          {/* Left of the side panel while it is open. */}
          {!fixed && (
            <div
              className="pointer-events-auto flex shrink-0 flex-wrap items-center gap-2 transition-[margin] duration-200"
              style={{ marginRight: sel && (width ?? 0) > 900 ? 392 : 0 }}
            >
              <button
                type="button"
                onClick={reset}
                disabled={!hasSaved}
                className="glass rounded-[var(--radius-control)] px-3.5 py-2 text-[12.5px] text-[var(--muted)] transition hover:text-[var(--text)] disabled:opacity-40 disabled:hover:text-[var(--muted)]"
                title={hasSaved ? m.resetTitle : m.resetDisabled}
              >
                <span className="sm:hidden">{m.reset}</span>
                <span className="hidden sm:inline">{m.resetLayout}</span>
              </button>
              <div className="glass flex items-center rounded-[var(--radius-control)] p-1 text-[13px]">
                <ZoomBtn label={m.zoomOut} onClick={() => zoomAt(1 / 1.2, undefined, undefined, true)}>
                  −
                </ZoomBtn>
                <span
                  ref={pct}
                  className="hidden w-12 text-center text-[12px] text-[var(--muted)] tabular-nums sm:inline-block"
                />
                <ZoomBtn label={m.zoomIn} onClick={() => zoomAt(1.2, undefined, undefined, true)}>
                  +
                </ZoomBtn>
                <ZoomBtn label={m.fit} onClick={() => fit()}>
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden
                  >
                    <path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4" />
                  </svg>
                </ZoomBtn>
              </div>
            </div>
          )}
        </div>

        {wheelHint && (
          <div className="pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center px-3">
            <div className="glass-strong gc-rise rounded-[var(--radius-pill)] px-4 py-2 text-[12.5px] text-[var(--text)]">
              {m.wheel}
            </div>
          </div>
        )}

        {sel && (
          <Inspector
            key={sel.id}
            n={sel}
            g={g}
            m={m}
            onSelect={(id) => {
              setSelected(id);
              focusCard(id);
            }}
            onClose={() => {
              setSelected(null);
              focusCard(sel.id);
            }}
          />
        )}
        <p id={keysId} className="sr-only">
          {m.keys}
        </p>
        <p className="sr-only" aria-live="polite">
          {announce}
        </p>
      </div>
    </div>
  );
}

function ZoomBtn({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="grid h-7 w-7 place-items-center rounded-[var(--radius-control-sm)] text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-[var(--text)]"
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------- side panel (GroupCanvas.tsx's Inspector)

function Inspector({
  n,
  g,
  m,
  onSelect,
  onClose,
}: {
  n: GNode;
  g: Group;
  m: M;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const i = m.inspector;
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => close.current?.focus({ preventScroll: true }), []);
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const out = g.edges.filter((e) => e.from === n.id);
  const inc = g.edges.filter((e) => e.to === n.id);
  const routesIn = inc
    .filter((e) => e.kind === 'route')
    .flatMap((e) => e.label.split(', ').map((p) => `${byId.get(e.from)?.domain ?? byId.get(e.from)?.name}${p}`));
  const domains = n.domain ? [n.domain] : [];
  const deploy = n.lastDeploy;

  return (
    <aside
      role="dialog"
      aria-label={fill(i.label, { name: n.name })}
      className="glass-strong gc-rise absolute top-3 right-3 bottom-3 z-20 flex w-[min(380px,calc(100%-24px))] flex-col overflow-hidden rounded-[var(--radius-panel)]"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-start gap-3 border-b border-[var(--line)] p-4">
        <span
          className="grid h-10 w-10 shrink-0 place-items-center rounded-[var(--radius-tile)] border border-[var(--line)] text-[var(--muted)]"
          style={{ background: 'var(--panel-2)' }}
        >
          <NodeIcon n={n} size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="eyebrow">
            {n.type === 'service'
              ? isReady(n)
                ? fill(i.readyEyebrow, { name: n.templateName ?? '' })
                : n.templateName
              : m.type[n.type]}
          </div>
          <div className="truncate text-[19px] leading-tight font-semibold tracking-tight text-[var(--text-strong)]">
            {n.name}
          </div>
          <div className="truncate text-[12px] text-[var(--muted)]">{fill(i.server, { name: n.server })}</div>
        </div>
        <button
          ref={close}
          type="button"
          onClick={onClose}
          className="grid h-8 w-8 shrink-0 place-items-center rounded-[var(--radius-control-sm)] text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-[var(--text)]"
          aria-label={i.close}
        >
          ✕
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-[13px]">
        <div className="flex items-center justify-between gap-3">
          <span className="text-[14px]">
            <StatusLine status={n.status} m={m} size={8} />
          </span>
          {n.workerStatus && <span className="truncate text-[12px] text-[var(--muted)]">{n.workerStatus}</span>}
        </div>

        {!isJob(n) && (
          <div className="grid grid-cols-2 gap-2">
            <Stat
              label={i.memory}
              value={fmtMem(n.mem)}
              hint={n.memoryLimit ? fill(i.memoryLimit, { limit: n.memoryLimit }) : undefined}
            />
            <Stat label={i.cpu} value={fmtCpu(n.cpu)} />
          </div>
        )}

        {isJob(n) && (
          <Section title={n.type === 'cron' ? i.schedule : i.command}>
            {n.type === 'cron' && (
              <div className="font-mono text-[12.5px]">
                {n.schedule} <span className="text-[var(--muted)]">({n.tz})</span>
              </div>
            )}
            <div
              className="rounded-[var(--radius-row)] border border-[var(--line)] px-2.5 py-1.5 font-mono text-[12px] break-all"
              style={{ background: 'var(--panel-2)' }}
            >
              {n.command}
            </div>
            {n.type === 'cron' && (
              <div className="text-[12px] text-[var(--muted)]">
                {[
                  fill(i.lastRun, { when: n.lastRun ?? '—' }),
                  ...(n.lastStatus ? [n.lastStatus] : []),
                  ...(n.nextRun ? [fill(i.nextRun, { when: n.nextRun })] : []),
                ].join(' · ')}
              </div>
            )}
          </Section>
        )}

        {(domains.length > 0 || routesIn.length > 0 || n.type === 'app') && !isJob(n) && (
          <Section title={i.domains}>
            {domains.length === 0 && routesIn.length === 0 && <div className="text-[var(--muted)]">{i.noDomain}</div>}
            {domains.map((d) => (
              <div key={d} className="truncate">
                {d}
              </div>
            ))}
            {routesIn.map((r) => (
              <div key={r} className="truncate font-mono text-[12px] text-[var(--muted)]" title={i.routeTitle}>
                {r}
              </div>
            ))}
          </Section>
        )}

        {deploy && (
          <Section title={i.lastDeploy}>
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <span className="font-medium">#{deploy.id}</span>
                <span className="text-[var(--muted)]">{m.deploy[deploy.status]}</span>
                <span className="ml-auto text-[12px] text-[var(--muted)]">{deploy.when}</span>
              </div>
              <div className="truncate text-[12px] text-[var(--muted)]">
                {deploy.commit} · {deploy.message}
              </div>
            </div>
          </Section>
        )}

        {!isJob(n) && n.containers && (
          <Section title={i.containers}>
            {n.containers.map((c) => (
              <div key={c.name} className="flex items-center gap-2">
                <Dot color="var(--ok)" size={6} />
                <span className="truncate">{c.name}</span>
                <span className="ml-auto shrink-0 text-[12px] text-[var(--muted)] tabular-nums">{fmtMem(c.mem)}</span>
              </div>
            ))}
          </Section>
        )}

        {(n.volumes?.length ?? 0) > 0 && (
          <Section title={i.data}>
            {n.volumes!.map((v) => (
              <div key={v.name} className="flex items-center gap-2 text-[var(--muted)]">
                <VolumeIcon />
                <span className="truncate text-[var(--text)]">{v.name}</span>
                <span className="ml-auto truncate font-mono text-[11.5px]">{v.path}</span>
              </div>
            ))}
          </Section>
        )}

        {(out.length > 0 || inc.length > 0) && (
          <Section title={i.links}>
            {[
              ...out.map((e) => ({ e, other: e.to, dir: '→' })),
              ...inc.map((e) => ({ e, other: e.from, dir: '←' })),
            ].map(({ e, other, dir }) => {
              const o = byId.get(other);
              if (!o) return null;
              const what =
                e.kind === 'route'
                  ? fill(m.link.route, { path: e.label })
                  : e.kind === 'job'
                    ? dir === '→'
                      ? m.link.jobApp
                      : o.type === 'cron'
                        ? m.link.cron
                        : m.link.worker
                    : e.kind === 'supabase'
                      ? m.link.supabase
                      : dir === '→'
                        ? m.link.uses
                        : m.link.usedBy;
              return (
                <button
                  key={`${e.id}:${dir}`}
                  type="button"
                  onClick={() => onSelect(other)}
                  className="flex w-full items-center gap-2 rounded-[var(--radius-row)] px-1 py-0.5 text-left hover:bg-[var(--panel-2)]"
                >
                  <span className="w-3 text-[var(--muted)]" aria-hidden>
                    {dir}
                  </span>
                  <span className="inline-flex text-[var(--muted)]">
                    <NodeIcon n={o} size={13} />
                  </span>
                  <span className="truncate">{o.name}</span>
                  <span
                    className={`ml-auto shrink-0 text-[11.5px] text-[var(--muted)] ${e.kind === 'route' ? 'font-mono' : ''}`}
                  >
                    {what}
                  </span>
                </button>
              );
            })}
          </Section>
        )}
      </div>
    </aside>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-[var(--radius-inner)] border border-[var(--line)] px-3 py-2">
      <div className="eyebrow">{label}</div>
      <div className="num text-[22px] leading-tight text-[var(--text-strong)]">{value}</div>
      {hint && <div className="text-[11px] text-[var(--muted)]">{hint}</div>}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="eyebrow">{title}</div>
      {children}
    </div>
  );
}
