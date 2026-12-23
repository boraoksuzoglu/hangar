// The canvas: moving, zooming, connections.

import {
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
import { api, errorText } from '../../lib/api.ts';
import { formatPercent } from '../../i18n/format.ts';
import { AddMembersModal, GroupIcon } from '../../components/groups/index.ts';
import { EmptyState, ErrorBox } from '../../components/ui/index.ts';
import { bounds, layered, place, route, type LEdge, type LNode, type Rect } from './canvas-layout.ts';
import { type NodeType, type GNode, isReady, type Graph, sizeOf, isJob } from './model.ts';
import { Card } from './Card.tsx';
import { Inspector } from './Inspector.tsx';

type View = { x: number; y: number; k: number };

const MIN_K = 0.25;

const MAX_K = 2;

// Initial order inside a layer: apps, jobs, projects, services; then by name.
const ORDER: Record<NodeType, number> = { app: 0, worker: 1, cron: 2, project: 3, service: 4 };

const orderOf = (n: GNode) => (isReady(n) ? ORDER.app : ORDER[n.type]);

export function Canvas({ graph, reload, onBack }: { graph: Graph; reload: () => void; onBack: () => void }) {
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
