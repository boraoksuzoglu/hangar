// Overview: the Hangar map. The server sits in the middle; Supabase
// projects, apps, services and the other systems on the server orbit it.
// Lines show real links (an app -> its Supabase project and databases).
// Ready-made web apps (Umami… template services with category "app") are
// shown and counted as apps, and so is WireGuard; the other services are
// infrastructure.
// Grouped resources (a product made of several apps/services/projects) are
// one node per group per server; its members are listed when it is selected.
// Glass panels float over the map: server vitals on the left, the selected
// thing on the right, layers at the bottom.

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Project } from '../../lib/api.ts';
import { EmptyState, ErrorState, Loading, usePoll } from '../../components/ui/index.ts';
import { type Host, type Hub, type Kind, type Overview, type ServiceRow, problemNode, uptimeParts } from './model.ts';
import { place, placeHubs } from './layout.ts';
import type { VpnItem } from '../vpn/shared.ts';
import { type AppRow, buildNodes, resolveNode } from './nodes.ts';
import { GroupInspector } from './GroupInspector.tsx';
import { Inspector } from './Inspector.tsx';
import { Layers } from './Layers.tsx';
import { OverviewMap } from './Map.tsx';
import { ServerPanel } from './ServerPanel.tsx';
import { ServerSwitcher } from './ServerSwitcher.tsx';
import { Summary } from './Summary.tsx';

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

export function OverviewPage() {
  const { t } = useTranslation(['overview', 'common']);
  const [hours, setHours] = useState(24);
  const ov = usePoll(() => api<Overview>(`/overview?hours=${hours}`), 20_000, [hours]);
  const lists = usePoll(
    () =>
      Promise.all([
        api<{ projects: Project[] }>('/projects'),
        api<{ apps: AppRow[] }>('/apps'),
        api<{ services: ServiceRow[] }>('/services').catch(() => ({ services: [] as ServiceRow[] })),
        api<{ vpns: VpnItem[] }>('/vpns').catch(() => ({ vpns: [] as VpnItem[] })),
      ]),
    15_000,
  );
  const [ref, size] = useSize<HTMLDivElement>();
  const [selected, setSelected] = useState<string | null>(null);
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

  // As the classes below see it (lg:, min-[1360px]:): the window, not the map.
  const wide = window.innerWidth >= 1024;
  const roomy = window.innerWidth >= 1360;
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
    if (!ov.data) return [] as Hub[];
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
  const nodes = useMemo(
    () => (ov.data && lists.data ? buildNodes(ov.data, lists.data, t) : []),
    [ov.data, lists.data, t],
  );
  // The positions change with the view and everything glides there (CSS).
  const layout = useMemo(
    () =>
      placeHubs(
        hubs,
        current,
        nodes.filter((n) => !hidden.has(n.kind)),
        { width: size.w, mapH, wide, leftPad, free, one: { x: cx, y: cy, rx, ry, k: coreK } },
      ),
    [hubs, current, cx, cy, rx, ry, coreK, size.w, wide, free, mapH, leftPad, nodes, hidden],
  );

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
  const upt = uptimeParts(h.uptimeSeconds);
  const uptimeText = t(`uptime.${upt.unit}`, { count: upt.count });
  const sel = selected ? (nodes.find((n) => n.id === selected) ?? null) : null;
  const projectsAvg = (() => {
    const p = shown.groups.filter((x) => x.type === 'supabase');
    return p.length ? p.reduce((a, x) => a + x.memBytes, 0) / p.length : 0.75 * 1024 ** 3;
  })();
  const roomFor = Math.max(0, Math.floor((h.memAvailable - 1.5 * 1024 ** 3) / projectsAvg));

  const placeOf = (hub: number) => layout.get(hub) ?? { x: cx, y: cy, rx, ry, k: coreK, on: true };
  const between = wide ? { paddingLeft: leftPad, paddingRight: rightPad } : undefined;

  return (
    <div ref={ref} className="relative flex flex-col lg:block lg:h-[calc(100vh-104px)] lg:min-h-[700px]">
      {/* ---------- map ---------- */}
      <div className="relative order-2 h-[560px] lg:absolute lg:inset-0 lg:h-auto" onClick={back}>
        <OverviewMap
          hubs={hubs}
          nodes={visible}
          placeOf={placeOf}
          zoomable={multi && current === 'all'}
          selected={selected}
          onSelect={setSelected}
          onZoom={setView}
        />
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

      {multi && <ServerSwitcher hubs={hubs} current={current} onView={setView} style={between} />}

      {/* left: vitals */}
      <div className="order-1 px-1 lg:hidden">
        <h1 className="text-[38px] leading-[1.02] font-light tracking-tight">
          Hangar <span className="text-muted">{t('title')}</span>
        </h1>
        <div className="pt-1 text-[12px] text-muted">{uptimeText}</div>
      </div>
      <ServerPanel
        shown={shown}
        title={multi ? shown.name : t('common:fields.server')}
        uptimeText={uptimeText}
        hours={hours}
        setHours={setHours}
      />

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
            vpns={lists.data[3].vpns}
            onSelect={(id) => setSelected(resolveNode(nodes, id))}
            reload={lists.reload}
          />
        )}
      </div>

      {/* bottom: layers */}
      <Layers
        problems={d.problems}
        nodes={nodes}
        hidden={hidden}
        setHidden={setHidden}
        onProblem={(key) => {
          const id = resolveNode(nodes, problemNode(key));
          if (nodes.some((n) => n.id === id)) setSelected(id);
        }}
        style={between}
      />
    </div>
  );
}
