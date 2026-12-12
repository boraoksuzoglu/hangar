// A group as an architecture canvas (/groups/:slug): one card per member
// (apps, services with their volumes, Supabase projects; a ready-made web app
// such as Umami is a service shown as an app) and per worker or
// cron job, dashed arrows for how they depend on each other (from the
// consumer to what it uses), laid out in layers (canvas-layout.ts). Pan by
// dragging the background, zoom with the wheel or the buttons, drag cards to
// arrange them; positions are kept on the group for everyone ("Reset
// layout" goes back to the automatic layout). A card opens a side panel with
// details and actions (also "Remove from group"); "Add members" adds resources.
// Loaded on demand (lazy) so the main bundle stays small.

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import { api, ApiError, errorText, fmtMem } from '../api.ts';
import { formatDate, formatNumber, formatPercent, formatRelativeTime, toDate } from '../i18n/format.ts';
import { BrandLogo, hasBrand } from '../brands.tsx';
import { AddMembersModal, GroupIcon } from '../Groups.tsx';
import {
  Button,
  Dot,
  EmptyState,
  ErrorBox,
  ErrorState,
  KIND_COLOR,
  KindIcon,
  Loading,
  usePoll,
  isReadyApp,
  readyAppPath,
} from '../ui.tsx';
import { bounds, layered, place, route, type LEdge, type LNode, type Rect } from '../canvas-layout.ts';

type NodeType = 'app' | 'service' | 'project' | 'worker' | 'cron';
type GNode = {
  id: string;
  type: NodeType;
  slug: string;
  name: string;
  status: string;
  server: number | null;
  serverName: string | null;
  memBytes: number | null;
  cpu: number | null;
  containers: { name: string; memBytes: number | null; cpu: number | null }[];
  domain?: string | null;
  framework?: string | null;
  buildType?: string;
  static?: boolean;
  memoryLimit?: string;
  lastDeploy?: {
    id: number;
    status: string;
    trigger: string;
    createdAt: string;
    finishedAt: string | null;
    commit: string;
    message: string;
  } | null;
  template?: string;
  templateName?: string;
  category?: string;
  volumes?: { name: string; path: string; container?: string }[];
  components?: string[];
  app?: string;
  jobId?: number;
  command?: string;
  schedule?: string;
  tz?: string;
  enabled?: boolean;
  lastRun?: string | null;
  lastStatus?: string;
};
type GEdge = { id: string; from: string; to: string; kind: 'service' | 'supabase' | 'route' | 'job'; label: string };
type Graph = {
  group: { slug: string; name: string; canEdit: boolean };
  nodes: GNode[];
  edges: GEdge[];
  layout: Record<string, [number, number]>;
};
type View = { x: number; y: number; k: number };

// ---------------- sizes and looks ----------------

const W = 272;
const JOB_W = 224;
const TOP_H = 104;
const ROW_H = 34;
const CHIPS_H = 34;
const JOB_H = 68;
const MIN_K = 0.25;
const MAX_K = 2;

const isJob = (n: GNode) => n.type === 'worker' || n.type === 'cron';
const sizeOf = (n: GNode) => {
  if (isJob(n)) return { w: JOB_W, h: JOB_H };
  const vols = n.volumes?.length ?? 0;
  return { w: W, h: TOP_H + (n.type === 'project' ? CHIPS_H : 0) + vols * ROW_H };
};
// Initial order inside a layer: apps, jobs, projects, services; then by name.
const ORDER: Record<NodeType, number> = { app: 0, worker: 1, cron: 2, project: 3, service: 4 };
// A ready-made web app (template service with category "app").
const isReady = (n: GNode) => n.type === 'service' && isReadyApp(n);
const orderOf = (n: GNode) => (isReady(n) ? ORDER.app : ORDER[n.type]);

// The label is groups:status.<state>; an unknown state is shown as it is.
const STATUS = {
  live: { color: 'var(--ok)' },
  running: { color: 'var(--ok)' },
  stopped: { color: 'var(--muted)' },
  failed: { color: 'var(--bad)' },
  error: { color: 'var(--bad)' },
  building: { color: 'var(--warn)', pulse: true },
  new: { color: 'var(--muted)' },
  creating: { color: 'var(--warn)', pulse: true },
  starting: { color: 'var(--warn)', pulse: true },
  stopping: { color: 'var(--warn)', pulse: true },
  restoring: { color: 'var(--warn)', pulse: true },
  upgrading: { color: 'var(--warn)', pulse: true },
  deleting: { color: 'var(--bad)', pulse: true },
  scheduled: { color: 'var(--cyan)' },
  disabled: { color: 'var(--muted)' },
  unknown: { color: 'var(--muted)' },
} satisfies Record<string, { color: string; pulse?: boolean }>;
type KnownStatus = keyof typeof STATUS;
const isKnownStatus = (s: string): s is KnownStatus => Object.hasOwn(STATUS, s);
function useStatusOf() {
  const { t } = useTranslation('groups');
  return (s: string): { label: string; color: string; pulse?: boolean } =>
    isKnownStatus(s) ? { label: t(`status.${s}`), ...STATUS[s] } : { label: s, color: 'var(--muted)' };
}

// Same name in every language (Supabase component names).
const COMPONENT_LABEL: Record<string, string> = {
  auth: 'Auth',
  rest: 'REST',
  storage: 'Storage',
  realtime: 'Realtime',
  imgproxy: 'imgproxy',
};
// The type's label: groups:type.<type> (a ready-made app: type.ready).
const typeKey = (n: GNode) => (isReady(n) ? 'ready' : n.type);
// pathOf: the API path (and the page of most kinds); pageOf: the panel page.
const pathOf = (n: GNode) =>
  n.type === 'app'
    ? `/apps/${n.slug}`
    : n.type === 'service'
      ? `/services/${n.slug}`
      : n.type === 'project'
        ? `/projects/${n.slug}`
        : `/apps/${n.app}/jobs`;
const pageOf = (n: GNode) => (isReady(n) ? readyAppPath(n.slug) : pathOf(n));
const appBrand = (n: GNode) =>
  hasBrand(n.framework)
    ? n.framework
    : (({ dockerfile: 'docker', node: 'node', static: 'html' } as Record<string, string>)[n.buildType ?? ''] ?? null);

// "just now", "5 minutes ago", "3 hours ago"; older: the day and time.
function useWhen() {
  const { t } = useTranslation('common');
  return (s: string | null | undefined) => {
    const d = toDate(s);
    if (!d) return '—';
    const sec = Math.round((Date.now() - d.getTime()) / 1000);
    if (sec < 60) return t('values.justNow');
    if (sec < 86400) return formatRelativeTime(d, { style: 'short' });
    return formatDate(d, 'dayTime');
  };
}

function NodeIcon({ n, size = 18 }: { n: GNode; size?: number }) {
  if (n.type === 'project') return <BrandLogo id="supabase" size={size} />;
  if (n.type === 'service') {
    const kind = isReady(n) ? 'app' : 'service';
    return hasBrand(n.template) ? (
      <BrandLogo id={n.template} size={size} />
    ) : (
      <span style={{ color: KIND_COLOR[kind] }} className="inline-flex">
        <KindIcon kind={kind} size={size} />
      </span>
    );
  }
  if (n.type === 'app') {
    const b = appBrand(n);
    return b ? (
      <BrandLogo id={b} size={size} />
    ) : (
      <span style={{ color: KIND_COLOR.app }} className="inline-flex">
        <KindIcon kind="app" size={size} />
      </span>
    );
  }
  const p = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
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

function StatusLine({ status, size = 7 }: { status: string; size?: number }) {
  const s = useStatusOf()(status);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Dot color={s.color} pulse={s.pulse} size={size} />
      <span className="truncate">{s.label}</span>
    </span>
  );
}

// ---------------- cards ----------------

type CardProps = {
  n: GNode;
  x: number;
  y: number;
  selected: boolean;
  dim: boolean;
  dragging: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
  onKey: (e: ReactKeyboardEvent, id: string) => void;
  onHover: (id: string | null) => void;
};

const Card = memo(function Card({ n, x, y, selected, dim, dragging, onPointerDown, onKey, onHover }: CardProps) {
  const { t } = useTranslation('groups');
  const status = useStatusOf()(n.status);
  const { w, h } = sizeOf(n);
  const mem =
    n.type === 'app' && n.static ? t('card.static') : n.memBytes != null && n.memBytes > 0 ? fmtMem(n.memBytes) : null;
  const sub =
    n.type === 'app'
      ? n.domain || t('card.noDomain')
      : n.type === 'service'
        ? n.domain || (n.templateName && n.templateName !== n.name ? n.templateName : n.slug)
        : n.type === 'project'
          ? n.domain || t('card.supabaseProject')
          : n.type === 'cron'
            ? n.schedule
            : n.command;
  return (
    <div
      data-card={n.id}
      role="button"
      tabIndex={0}
      aria-label={t('card.label', { type: t(`type.${typeKey(n)}`), name: n.name, status: status.label })}
      aria-pressed={selected}
      onPointerDown={(e) => onPointerDown(e, n.id)}
      onKeyDown={(e) => onKey(e, n.id)}
      onPointerEnter={() => onHover(n.id)}
      onPointerLeave={() => onHover(null)}
      className={`absolute flex flex-col overflow-hidden rounded-panel border text-left outline-none select-none transition-[box-shadow,border-color,opacity] duration-150 focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)] ${
        selected ? 'border-[var(--accent-line)]' : 'border-[var(--line-strong)] hover:border-[var(--muted)]'
      } ${dragging ? 'cursor-grabbing' : 'cursor-pointer'}`}
      style={{
        left: x,
        top: y,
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
            className="grid h-8 w-8 shrink-0 place-items-center rounded-tile border border-[var(--line)] text-[var(--muted)]"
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
          <span title={status.label}>
            <Dot color={status.color} pulse={status.pulse} size={7} />
          </span>
        </div>
      ) : (
        <>
          <div className="flex shrink-0 flex-col justify-between px-4 pt-3.5 pb-3" style={{ height: TOP_H }}>
            <div className="flex items-start gap-3">
              <span
                className="grid h-9 w-9 shrink-0 place-items-center rounded-tile border border-[var(--line)]"
                style={{ background: 'var(--panel-2)' }}
              >
                <NodeIcon n={n} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14.5px] leading-5 font-semibold tracking-tight">{n.name}</span>
                <span
                  className={`block truncate text-[12px] ${n.type === 'app' && !n.domain ? 'text-[var(--muted)] italic' : 'text-[var(--muted)]'}`}
                >
                  {sub}
                </span>
              </span>
              {n.serverName && (
                <span
                  className="max-w-[84px] shrink-0 truncate rounded-pill border border-[var(--line)] px-2 py-0.5 text-[10.5px] text-[var(--muted)]"
                  title={t('card.server', { name: n.serverName })}
                >
                  {n.serverName}
                </span>
              )}
            </div>
            <div className="flex items-center justify-between gap-2 text-[12.5px]">
              <StatusLine status={n.status} />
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
                  className="rounded-pill border border-[var(--line)] px-1.5 py-px text-[10.5px] text-[var(--muted)]"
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

// ---------------- the page ----------------

export default function GroupCanvasPage() {
  const { t } = useTranslation('groups');
  const { slug = '' } = useParams();
  const navigate = useNavigate();
  const { data, error, reload } = usePoll(() => api<Graph>(`/groups/${slug}/graph`), 10_000, [slug]);
  const [notFound, setNotFound] = useState(false);
  useEffect(() => {
    setNotFound(false);
  }, [slug]);
  useEffect(() => {
    if (error && !data)
      api(`/groups/${slug}/graph`).catch((e) => setNotFound(e instanceof ApiError && e.status === 404));
  }, [error, data, slug]);

  const back = () => (window.history.length > 1 ? navigate(-1) : navigate('/apps'));
  return (
    <div
      className="relative h-[calc(100dvh-96px)] min-h-[480px] overflow-hidden rounded-card border border-[var(--line)]"
      style={{ background: 'color-mix(in srgb, var(--bg) 82%, transparent)' }}
    >
      {data ? (
        <Canvas key={slug} graph={data} reload={reload} onBack={back} />
      ) : notFound ? (
        <div className="grid h-full place-items-center p-6">
          <EmptyState
            className="w-full max-w-sm"
            icon={<GroupIcon size={20} />}
            title={t('canvas.notFound')}
            description={t('canvas.notFoundHint')}
            action={{ label: t('canvas.goBack'), onClick: back }}
          />
        </div>
      ) : error ? (
        <div className="grid h-full place-items-center p-6">
          <ErrorState className="w-full max-w-sm" error={error} onRetry={reload} />
        </div>
      ) : (
        <div className="grid h-full place-items-center">
          <Loading />
        </div>
      )}
    </div>
  );
}

function Canvas({ graph, reload, onBack }: { graph: Graph; reload: () => void; onBack: () => void }) {
  const { t } = useTranslation(['groups', 'common']);
  const viewport = useRef<HTMLDivElement>(null);
  const [adding, setAdding] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [saved, setSaved] = useState(graph.layout);
  const [drag, setDrag] = useState<{ id: string; x: number; y: number } | null>(null);
  const [panning, setPanning] = useState(false);
  const pending = useRef(0);
  const dragRef = useRef<{ id: string; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  // The server's positions (someone may have arranged or reset), unless we are saving or dragging.
  useEffect(() => {
    if (!pending.current && !dragRef.current) setSaved(graph.layout);
  }, [graph.layout]);

  const nodes = graph.nodes;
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
  const ledges: LEdge[] = useMemo(() => graph.edges.map((e) => ({ id: e.id, from: e.from, to: e.to })), [graph.edges]);
  // The automatic layout changes only when the structure does (not on every refresh).
  const shape = JSON.stringify([lnodes.map((n) => [n.id, n.w, n.h]), ledges.map((e) => e.id)]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const auto = useMemo(() => layered(lnodes, ledges), [shape]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const placed = useMemo(() => place(lnodes, auto, saved), [auto, saved, shape]);
  const pos = drag ? { ...placed, [drag.id]: { x: drag.x, y: drag.y } } : placed;
  const rects: Record<string, Rect> = {};
  for (const n of lnodes) if (pos[n.id]) rects[n.id] = { ...pos[n.id], w: n.w, h: n.h };
  const routed = useMemo(() => route(ledges, rects), [ledges, JSON.stringify(rects)]); // eslint-disable-line react-hooks/exhaustive-deps

  // Size of the viewport.
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const fit = useCallback(
    (r: Record<string, Rect> = rects) => {
      const el = viewport.current;
      if (!el) return;
      const b = bounds(Object.values(r));
      const vw = el.clientWidth;
      const vh = el.clientHeight;
      if (!b) return setView({ x: vw / 2, y: vh / 2, k: 1 });
      // Phones: less margin, and the toolbar takes two rows.
      const pad = vw < 640 ? 20 : 72;
      const top = vw < 640 ? 104 : 64; // the toolbar
      const k = Math.max(MIN_K, Math.min(1, (vw - pad * 2) / b.w, (vh - top - pad * 2) / b.h));
      setView({ x: vw / 2 - (b.x + b.w / 2) * k, y: top + (vh - top) / 2 - (b.y + b.h / 2) * k, k });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(rects)],
  );
  // Fit once the viewport has a size.
  const fitted = useRef(false);
  useEffect(() => {
    if (!fitted.current && size.w > 0) {
      fitted.current = true;
      fit();
    }
  }, [size.w, fit]);

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    const el = viewport.current;
    if (!el) return;
    const v = viewRef.current;
    const k = Math.min(MAX_K, Math.max(MIN_K, v.k * factor));
    const px = cx ?? el.clientWidth / 2;
    const py = cy ?? el.clientHeight / 2;
    setView({ k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k });
  }, []);

  // Wheel zooms around the pointer (pinch on a trackpad too); not passive, the page must not scroll.
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  const saveLayout = useCallback(
    async (positions: Record<string, [number, number]> | null) => {
      pending.current++;
      setSaveError(null);
      try {
        const r = await api<{ layout: Record<string, [number, number]> }>(`/groups/${graph.group.slug}/layout`, {
          method: 'PUT',
          body: { positions },
        });
        setSaved(r.layout);
        return r.layout;
      } catch (e) {
        setSaveError(errorText(e));
        return null;
      } finally {
        pending.current--;
      }
    },
    [graph.group.slug],
  );

  // Background: pan with one pointer, pinch to zoom with two (touch
  // screens); a click without moving closes the panel.
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ d: number; mx: number; my: number; v: { x: number; y: number; k: number } } | null>(null);
  const onBgDown = (e: ReactPointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const el = viewport.current;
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
        v: viewRef.current,
      };
    };
    // A second finger: the first one's listeners follow both.
    if (live.size > 1) {
      if (live.size === 2) startPinch();
      return;
    }
    let lead = e.pointerId;
    let start = { x: e.clientX, y: e.clientY, vx: viewRef.current.x, vy: viewRef.current.y };
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (live.has(ev.pointerId)) live.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      const p = pinch.current;
      if (p && live.size >= 2) {
        const [a, b] = [...live.values()];
        const r = el.getBoundingClientRect();
        const k = Math.min(MAX_K, Math.max(MIN_K, (p.v.k * Math.hypot(a.x - b.x, a.y - b.y)) / p.d));
        const mx = (a.x + b.x) / 2 - r.left;
        const my = (a.y + b.y) / 2 - r.top;
        // The point that was under the fingers stays under them.
        setView({ k, x: mx - ((p.mx - p.v.x) / p.v.k) * k, y: my - ((p.my - p.v.y) / p.v.k) * k });
        moved = true;
        return;
      }
      if (ev.pointerId !== lead) return;
      const dx = ev.clientX - start.x;
      const dy = ev.clientY - start.y;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      if (!moved) setPanning(true);
      moved = true;
      setView((v) => ({ ...v, x: start.vx + dx, y: start.vy + dy }));
    };
    const up = (ev: PointerEvent) => {
      live.delete(ev.pointerId);
      if (live.size < 2) pinch.current = null;
      if (live.size === 1) {
        // Back to one finger: pan from where it is now.
        const [[id, f]] = [...live.entries()];
        lead = id;
        start = { x: f.x, y: f.y, vx: viewRef.current.x, vy: viewRef.current.y };
        return;
      }
      if (live.size > 0) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      setPanning(false);
      if (!moved) setSelected(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // Cards: drag to move (saved on release), click to select.
  const posRef = useRef(placed);
  posRef.current = placed;
  const onCardDown = useCallback(
    (e: ReactPointerEvent, id: string) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      const p = posRef.current[id];
      if (!p) return;
      dragRef.current = { id, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y, moved: false };
      const move = (ev: PointerEvent) => {
        const d = dragRef.current;
        if (!d) return;
        const dx = (ev.clientX - d.sx) / viewRef.current.k;
        const dy = (ev.clientY - d.sy) / viewRef.current.k;
        if (!d.moved && Math.hypot(ev.clientX - d.sx, ev.clientY - d.sy) < 4) return;
        d.moved = true;
        setDrag({ id: d.id, x: Math.round(d.ox + dx), y: Math.round(d.oy + dy) });
      };
      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        const d = dragRef.current;
        dragRef.current = null;
        if (!d) return;
        if (!d.moved) {
          setSelected((s) => (s === d.id ? null : d.id));
          return;
        }
        const x = Math.round(d.ox + (ev.clientX - d.sx) / viewRef.current.k);
        const y = Math.round(d.oy + (ev.clientY - d.sy) / viewRef.current.k);
        setSaved((s) => ({ ...s, [d.id]: [x, y] }));
        setDrag(null);
        void saveLayout({ [d.id]: [x, y] });
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    },
    [saveLayout],
  );
  const onCardKey = useCallback((e: ReactKeyboardEvent, id: string) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setSelected(id);
    }
  }, []);
  const onHover = useCallback((id: string | null) => setHover(id), []);

  // Keys: Escape closes the panel (focus back on the card), + / - zoom, 0 fits.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape' && selected) {
        const id = selected;
        setSelected(null);
        requestAnimationFrame(() =>
          viewport.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(id)}"]`)?.focus(),
        );
      } else if (e.key === '+' || e.key === '=') zoomAt(1.2);
      else if (e.key === '-') zoomAt(1 / 1.2);
      else if (e.key === '0') fit();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, zoomAt, fit]);

  // The selected card was removed from the group.
  const sel = nodes.find((n) => n.id === selected) ?? null;
  useEffect(() => {
    if (selected && !nodes.some((n) => n.id === selected)) setSelected(null);
  }, [nodes, selected]);

  const focus = hover ?? selected;
  const related = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    for (const e of graph.edges)
      if (e.from === focus || e.to === focus) {
        s.add(e.from);
        s.add(e.to);
      }
    return s;
  }, [focus, graph.edges]);

  const reset = async () => {
    const layout = await saveLayout(null);
    if (layout) {
      // Fit to the automatic layout.
      const r: Record<string, Rect> = {};
      const p = place(lnodes, auto, layout);
      for (const n of lnodes) r[n.id] = { ...p[n.id], w: n.w, h: n.h };
      fit(r);
    }
  };

  const servers = new Set(nodes.filter((n) => !isJob(n)).map((n) => n.server ?? 0));
  const members = nodes.filter((n) => !isJob(n)).length;
  const hasSaved = Object.keys(saved).length > 0;
  const k = view.k;
  const grid = 24 * k;

  return (
    <>
      <div
        ref={viewport}
        className={`absolute inset-0 touch-none ${panning ? 'cursor-grabbing' : 'cursor-grab'}`}
        onPointerDown={onBgDown}
        style={{
          backgroundImage: 'radial-gradient(circle, var(--canvas-dot) 1px, transparent 1.3px)',
          backgroundSize: `${grid}px ${grid}px`,
          backgroundPosition: `${view.x}px ${view.y}px`,
        }}
      >
        <div
          className="absolute top-0 left-0 origin-top-left"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${k})` }}
        >
          <svg className="absolute top-0 left-0 overflow-visible" width="1" height="1" aria-hidden>
            <defs>
              {(['idle', 'on'] as const).map((m) => (
                <marker
                  key={m}
                  id={`gc-arrow-${m}`}
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="9"
                  markerHeight="9"
                  markerUnits="userSpaceOnUse"
                  orient="auto"
                >
                  <path d="M0,1 L9,5 L0,9 z" style={{ fill: m === 'on' ? 'var(--accent-line)' : 'var(--muted)' }} />
                </marker>
              ))}
            </defs>
            {routed.map((r) => {
              const e = graph.edges.find((x) => x.id === r.id)!;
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
                  style={{
                    stroke: on ? 'var(--accent-line)' : 'var(--muted)',
                    opacity: focus && !on ? 0.3 : on ? 1 : 0.75,
                  }}
                />
              );
            })}
          </svg>
          {routed.map((r) => {
            const e = graph.edges.find((x) => x.id === r.id)!;
            if (!e.label || !r.label) return null;
            const on = !!focus && (e.from === focus || e.to === focus);
            return (
              <div
                key={`l:${r.id}`}
                className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-pill border px-2 py-0.5 text-[11px] whitespace-nowrap ${e.kind === 'route' ? 'font-mono' : ''}`}
                style={{
                  left: r.label.x,
                  top: r.label.y,
                  zIndex: 1,
                  background: 'var(--panel-solid)',
                  borderColor: on ? 'var(--accent-line)' : 'var(--line)',
                  color: on ? 'var(--text)' : 'var(--muted)',
                  opacity: focus && !on ? 0.4 : 1,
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
                x={pos[n.id].x}
                y={pos[n.id].y}
                selected={selected === n.id}
                dim={!!related && !related.has(n.id)}
                dragging={drag?.id === n.id}
                onPointerDown={onCardDown}
                onKey={onCardKey}
                onHover={onHover}
              />
            ) : null,
          )}
        </div>
        {nodes.length === 0 && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center p-6">
            <EmptyState
              className="pointer-events-auto w-full max-w-sm"
              icon={<GroupIcon size={20} />}
              title={t('canvas.empty')}
              description={t('canvas.emptyHint')}
              action={{ label: t('canvas.addMembers'), onClick: () => setAdding(true) }}
            />
          </div>
        )}
      </div>

      {/* Toolbar */}
      <div className="pointer-events-none absolute inset-x-3 top-3 z-10 flex flex-wrap items-start justify-between gap-2 sm:gap-3">
        <div className="glass pointer-events-auto flex max-w-full min-w-0 items-center gap-2.5 rounded-control py-1.5 pr-4 pl-1.5">
          <button
            onClick={onBack}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-[var(--text)]"
            aria-label={t('common:actions.back')}
          >
            ←
          </button>
          <GroupIcon size={15} />
          <span className="truncate text-[15px] font-semibold tracking-tight">{graph.group.name}</span>
          <span className="shrink-0 text-[12.5px] text-[var(--muted)]">
            {t('resources', { count: members })}
            {servers.size > 1 ? ` · ${t('common:counts.server', { count: servers.size })}` : ''}
          </span>
        </div>
        {/* Left of the side panel while it is open. */}
        <div
          className="pointer-events-auto flex shrink-0 flex-wrap items-center gap-2 transition-[margin]"
          style={{ marginRight: sel && size.w > 900 ? 392 : 0 }}
        >
          <button
            onClick={() => setAdding(true)}
            className="glass rounded-control px-3.5 py-2 text-[12.5px] font-medium text-[var(--text)] transition hover:border-[var(--accent-line)]/50 hover:text-[var(--accent-text)]"
          >
            {t('canvas.addMembers')}
          </button>
          {nodes.length > 0 && (
            <>
              <button
                onClick={reset}
                disabled={!hasSaved}
                className="glass rounded-control px-3.5 py-2 text-[12.5px] text-[var(--muted)] transition hover:text-[var(--text)] disabled:opacity-40 disabled:hover:text-[var(--muted)]"
                title={hasSaved ? t('canvas.resetTitle') : t('canvas.resetDisabled')}
              >
                <span className="sm:hidden">{t('canvas.reset')}</span>
                <span className="hidden sm:inline">{t('canvas.resetLayout')}</span>
              </button>
              <div className="glass flex items-center rounded-control p-1 text-[13px]">
                <ZoomBtn label={t('canvas.zoomOut')} onClick={() => zoomAt(1 / 1.2)}>
                  −
                </ZoomBtn>
                <span className="hidden w-12 text-center text-[12px] text-[var(--muted)] tabular-nums sm:inline-block">
                  {formatPercent(k)}
                </span>
                <ZoomBtn label={t('canvas.zoomIn')} onClick={() => zoomAt(1.2)}>
                  +
                </ZoomBtn>
                <ZoomBtn label={t('canvas.fit')} onClick={() => fit()}>
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4" />
                  </svg>
                </ZoomBtn>
              </div>
            </>
          )}
        </div>
      </div>
      <AddMembersModal open={adding} onClose={() => setAdding(false)} group={graph.group} onAdded={reload} />
      {saveError && (
        <div className="absolute bottom-3 left-3 z-10 max-w-md">
          <ErrorBox error={t('canvas.saveFailed', { error: saveError })} />
        </div>
      )}

      {sel && (
        <Inspector
          key={sel.id}
          n={sel}
          graph={graph}
          reload={reload}
          onSelect={setSelected}
          onClose={() => setSelected(null)}
        />
      )}
    </>
  );
}

function ZoomBtn({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      title={label}
      className="grid h-7 w-7 place-items-center rounded-control-sm text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-[var(--text)]"
    >
      {children}
    </button>
  );
}

// ---------------- side panel ----------------

type AppDetail = {
  app: { redirectDomains?: string[] };
  deployments: {
    id: number;
    status: string;
    trigger: string;
    commit_sha: string;
    commit_message: string;
    created_at: string;
    finished_at: string | null;
    error: string;
  }[];
};
type ContainerState = { service: string; state: string; health?: string; status: string; memBytes: number | null };
type ServiceDetail = { containers: ContainerState[] };
type ProjectDetail = { services: ContainerState[] };
type JobsDetail = {
  jobs: { id: number; next: string[] }[];
  workers: { name: string; state: string; status: string }[];
};

// A deploy's state: groups:deploy.<state>; an unknown one is shown as it is.
const DEPLOY_STATES = [
  'live',
  'failed',
  'building',
  'queued',
  'waiting',
  'superseded',
  'cancelled',
  'skipped',
] as const;
type DeployState = (typeof DEPLOY_STATES)[number];
const isDeployState = (s: string): s is DeployState => (DEPLOY_STATES as readonly string[]).includes(s);

function Inspector({
  n,
  graph,
  reload,
  onSelect,
  onClose,
}: {
  n: GNode;
  graph: Graph;
  reload: () => void;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(['groups', 'common']);
  const when = useWhen();
  const deployLabel = (s: string) => (isDeployState(s) ? t(`deploy.${s}`) : s);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => close.current?.focus(), []);
  const path =
    n.type === 'app'
      ? `/apps/${n.slug}`
      : n.type === 'service'
        ? `/services/${n.slug}`
        : n.type === 'project'
          ? `/projects/${n.slug}`
          : `/apps/${n.app}/jobs`;
  const { data, reload: again } = usePoll(
    () => api<AppDetail & ServiceDetail & ProjectDetail & JobsDetail>(path),
    15_000,
    [path],
  );
  const byId = new Map(graph.nodes.map((x) => [x.id, x]));
  const out = graph.edges.filter((e) => e.from === n.id);
  const inc = graph.edges.filter((e) => e.to === n.id);
  const routesIn = inc
    .filter((e) => e.kind === 'route')
    .flatMap((e) => e.label.split(', ').map((p) => `${byId.get(e.from)?.domain ?? byId.get(e.from)?.name}${p}`));
  const domains = [...(n.domain ? [n.domain] : []), ...((n.type === 'app' && data?.app?.redirectDomains) || [])];
  const refresh = () => {
    reload();
    again();
  };
  const containers: { name: string; state?: string; memBytes: number | null }[] =
    n.type === 'service' && data?.containers
      ? data.containers.map((c) => ({ name: c.service, state: c.state, memBytes: c.memBytes }))
      : n.type === 'project' && data?.services
        ? data.services.map((c) => ({ name: c.service, state: c.state, memBytes: c.memBytes }))
        : n.containers.map((c) => ({ name: c.name, state: 'running', memBytes: c.memBytes }));
  const deploy = n.type === 'app' ? data?.deployments?.[0] : undefined;
  const worker = n.type === 'worker' ? data?.workers?.find((w) => w.name === n.name) : undefined;
  const next = n.type === 'cron' ? (data?.jobs?.find((j) => j.id === n.jobId)?.next ?? []) : [];

  return (
    <aside
      role="dialog"
      aria-label={t('inspector.label', { name: n.name })}
      className="glass-strong rise absolute top-3 right-3 bottom-3 z-20 flex w-[min(380px,calc(100%-24px))] flex-col overflow-hidden rounded-panel"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-start gap-3 border-b border-[var(--line)] p-4">
        <span
          className="grid h-10 w-10 shrink-0 place-items-center rounded-tile border border-[var(--line)]"
          style={{ background: 'var(--panel-2)' }}
        >
          <NodeIcon n={n} size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="eyebrow">
            {n.type === 'service'
              ? isReady(n)
                ? t('inspector.readyEyebrow', { name: n.templateName })
                : n.templateName
              : t(`type.${n.type}`)}
          </div>
          <div className="truncate text-[19px] leading-tight font-semibold tracking-tight">{n.name}</div>
          {n.serverName && (
            <div className="truncate text-[12px] text-[var(--muted)]">
              {t('inspector.server', { name: n.serverName })}
            </div>
          )}
        </div>
        <button
          ref={close}
          onClick={onClose}
          className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-[var(--text)]"
          aria-label={t('inspector.close')}
        >
          ✕
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-[13px]">
        <div className="flex items-center justify-between gap-3">
          <span className="text-[14px]">
            <StatusLine status={n.status} size={8} />
          </span>
          {isJob(n) && worker && <span className="truncate text-[12px] text-[var(--muted)]">{worker.status}</span>}
        </div>

        {!isJob(n) && (
          <div className="grid grid-cols-2 gap-2">
            <Stat
              label={t('common:fields.memory')}
              value={n.type === 'app' && n.static ? t('card.static') : fmtMem(n.memBytes)}
              hint={n.memoryLimit ? t('inspector.memoryLimit', { limit: n.memoryLimit }) : undefined}
            />
            <Stat
              label="CPU"
              value={formatNumber(n.cpu != null ? n.cpu / 100 : null, {
                style: 'percent',
                minimumFractionDigits: 1,
                maximumFractionDigits: 1,
              })}
            />
          </div>
        )}

        {isJob(n) && (
          <Section title={t(n.type === 'cron' ? 'inspector.schedule' : 'inspector.command')}>
            {n.type === 'cron' && (
              <div className="font-mono text-[12.5px]">
                {n.schedule} <span className="text-[var(--muted)]">({n.tz})</span>
              </div>
            )}
            <div
              className="rounded-row border border-[var(--line)] px-2.5 py-1.5 font-mono text-[12px] break-all"
              style={{ background: 'var(--panel-2)' }}
            >
              {n.command}
            </div>
            {n.type === 'cron' && (
              <div className="text-[12px] text-[var(--muted)]">
                {[
                  t('inspector.lastRun', { when: when(n.lastRun) }),
                  ...(n.lastStatus ? [n.lastStatus] : []),
                  ...(next[0] ? [t('inspector.nextRun', { when: formatDate(next[0], 'dayTime') })] : []),
                ].join(' · ')}
              </div>
            )}
          </Section>
        )}

        {(domains.length > 0 || routesIn.length > 0 || n.type === 'app') && !isJob(n) && (
          <Section title={t('inspector.domains')}>
            {domains.length === 0 && routesIn.length === 0 && (
              <div className="text-[var(--muted)]">{t('inspector.noDomain')}</div>
            )}
            {domains.map((d) => (
              <a
                key={d}
                href={`https://${d}`}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1.5 truncate hover:text-[var(--accent-text)]"
              >
                <span className="truncate">{d}</span>
                <span className="text-[var(--cyan)]">↗</span>
              </a>
            ))}
            {routesIn.map((r) => (
              <div
                key={r}
                className="truncate font-mono text-[12px] text-[var(--muted)]"
                title={t('inspector.routeTitle')}
              >
                {r}
              </div>
            ))}
          </Section>
        )}

        {n.type === 'app' && (
          <Section title={t('inspector.lastDeploy')}>
            {deploy ? (
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="font-medium">#{deploy.id}</span>
                  <span className="text-[var(--muted)]">{deployLabel(deploy.status)}</span>
                  <span className="ml-auto text-[12px] text-[var(--muted)]">
                    {when(deploy.finished_at ?? deploy.created_at)}
                  </span>
                </div>
                {deploy.commit_message && (
                  <div className="truncate text-[12px] text-[var(--muted)]">
                    {deploy.commit_sha.slice(0, 7)} · {deploy.commit_message.split('\n')[0]}
                  </div>
                )}
                {deploy.status === 'failed' && deploy.error && (
                  <div className="line-clamp-2 text-[12px] text-[var(--bad)]">{deploy.error}</div>
                )}
              </div>
            ) : n.lastDeploy ? (
              <div className="text-[var(--muted)]">
                #{n.lastDeploy.id} · {deployLabel(n.lastDeploy.status)} ·{' '}
                {when(n.lastDeploy.finishedAt ?? n.lastDeploy.createdAt)}
              </div>
            ) : (
              <div className="text-[var(--muted)]">{t('inspector.noDeploys')}</div>
            )}
          </Section>
        )}

        {!isJob(n) && !(n.type === 'app' && n.static) && (
          <Section title={t('inspector.containers')}>
            {containers.length === 0 ? (
              <div className="text-[var(--muted)]">{t('inspector.noContainers')}</div>
            ) : (
              containers.map((c) => (
                <div key={c.name} className="flex items-center gap-2">
                  <Dot
                    color={
                      c.state === 'running' ? 'var(--ok)' : c.state === 'restarting' ? 'var(--warn)' : 'var(--muted)'
                    }
                    size={6}
                  />
                  <span className="truncate">{c.name}</span>
                  <span className="ml-auto shrink-0 text-[12px] text-[var(--muted)] tabular-nums">
                    {c.memBytes != null ? fmtMem(c.memBytes) : c.state}
                  </span>
                </div>
              ))
            )}
          </Section>
        )}

        {(n.volumes?.length ?? 0) > 0 && (
          <Section title={t('inspector.data')}>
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
          <Section title={t('inspector.links')}>
            {[
              ...out.map((e) => ({ e, other: e.to, dir: '→' })),
              ...inc.map((e) => ({ e, other: e.from, dir: '←' })),
            ].map(({ e, other, dir }) => {
              const o = byId.get(other);
              if (!o) return null;
              const what =
                e.kind === 'route'
                  ? t('link.route', { path: e.label })
                  : e.kind === 'job'
                    ? dir === '→'
                      ? t('link.jobApp')
                      : o.type === 'cron'
                        ? t('link.cron')
                        : t('link.worker')
                    : e.kind === 'supabase'
                      ? t('link.supabase')
                      : dir === '→'
                        ? t('link.uses')
                        : t('link.usedBy');
              return (
                <button
                  key={`${e.id}:${dir}`}
                  onClick={() => onSelect(other)}
                  className="flex w-full items-center gap-2 rounded-row px-1 py-0.5 text-left hover:bg-[var(--panel-2)]"
                >
                  <span className="w-3 text-[var(--muted)]">{dir}</span>
                  <NodeIcon n={o} size={13} />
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
      <Actions n={n} path={pathOf(n)} page={pageOf(n)} onDone={refresh} onRemoved={() => (onClose(), reload())} />
    </aside>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-inner border border-[var(--line)] px-3 py-2">
      <div className="eyebrow">{label}</div>
      <div className="num text-[22px] leading-tight">{value}</div>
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

// Open the resource; restart / redeploy / run now / remove from the group, each with a second click to confirm.
function Actions({
  n,
  path,
  page,
  onDone,
  onRemoved,
}: {
  n: GNode;
  path: string;
  page: string;
  onDone: () => void;
  onRemoved: () => void;
}) {
  const { t } = useTranslation(['groups', 'common']);
  const [armed, setArmed] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // What the last action did: a key of groups:actions.done (shown in the language of the moment).
  type Done = 'restarted' | 'restarting' | 'deployQueued' | 'ran' | 'ungrouped';
  const [ok, setOk] = useState<Done | null>(null);
  const acts: { id: string; label: string; done: Done; run: () => Promise<unknown> }[] = [];
  if (n.type === 'app') {
    if (!n.static && n.status !== 'new')
      acts.push({
        id: 'restart',
        label: t('common:actions.restart'),
        done: 'restarted',
        run: () => api(`/apps/${n.slug}/actions/restart`, { method: 'POST' }),
      });
    acts.push({
      id: 'deploy',
      label: t('actions.redeploy'),
      done: 'deployQueued',
      run: () => api(`/apps/${n.slug}/deploy`, { method: 'POST' }),
    });
  }
  if (n.type === 'service')
    acts.push({
      id: 'restart',
      label: t('common:actions.restart'),
      done: 'restarting',
      run: () => api(`/services/${n.slug}/actions/restart`, { method: 'POST' }),
    });
  if (n.type === 'project')
    acts.push({
      id: 'restart',
      label: t('common:actions.restart'),
      done: 'restarting',
      run: () => api(`/projects/${n.slug}/actions/restart`, { method: 'POST' }),
    });
  if (n.type === 'cron' && n.jobId)
    acts.push({
      id: 'run',
      label: t('actions.runNow'),
      done: 'ran',
      run: () => api(`/apps/${n.app}/jobs/${n.jobId}/run`, { method: 'POST' }),
    });
  // The resource stays as it is; only its group label goes.
  if (n.type === 'app' || n.type === 'service' || n.type === 'project')
    acts.push({
      id: 'ungroup',
      label: t('actions.ungroup'),
      done: 'ungrouped',
      run: () => api(`${path}/group`, { method: 'PUT', body: { group: null } }),
    });
  const go = async (a: (typeof acts)[number]) => {
    if (armed !== a.id) return setArmed(a.id);
    setArmed(null);
    setBusy(a.id);
    setErr(null);
    setOk(null);
    try {
      await a.run();
      if (a.id === 'ungroup') return onRemoved();
      setOk(a.done);
      onDone();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="space-y-2 border-t border-[var(--line)] p-4">
      <ErrorBox error={err} />
      {ok && <div className="text-[12.5px] text-[var(--ok)]">{t(`actions.done.${ok}`)}</div>}
      <div className="flex flex-wrap gap-2">
        <Link
          to={page}
          className="inline-flex items-center gap-1.5 rounded-control bg-[var(--accent)] px-4 py-1.5 text-sm font-semibold text-[var(--accent-ink)] hover:brightness-110"
        >
          {t(isJob(n) ? 'actions.openJobs' : 'actions.openPage')} <span aria-hidden>↗</span>
        </Link>
        {acts.map((a) => (
          <Button
            key={a.id}
            loading={busy === a.id}
            disabled={!!busy}
            onClick={() => go(a)}
            onBlur={() => setArmed((x) => (x === a.id ? null : x))}
            className={armed === a.id ? '!border-[var(--warn)] !text-[var(--warn)]' : ''}
          >
            {armed === a.id ? t('areYouSure') : a.label}
          </Button>
        ))}
      </div>
    </div>
  );
}
