// The map itself: the servers, what runs on them and the lines between.

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { fmtMem } from '../../lib/api.ts';
import { glowColor } from '../../lib/theme.tsx';
import { statusColor } from '../../components/ui/index.ts';
import { Core } from './Core.tsx';
import { linkCurve, spoke, type Place } from './layout.ts';
import { KIND, pct, type Hub, type Node } from './model.ts';
import { NodeGlyph } from './NodeIcon.tsx';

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

const GLIDE = '.85s cubic-bezier(.2,.8,.2,1)';

export function OverviewMap({
  hubs,
  nodes: visible,
  placeOf: L,
  zoomable,
  selected,
  onSelect,
  onZoom,
}: {
  hubs: Hub[];
  nodes: Node[];
  placeOf: (hub: number) => Place;
  /** All servers are shown: a click on one goes to it. */
  zoomable: boolean;
  selected: string | null;
  onSelect: (id: string | null) => void;
  onZoom: (hub: number) => void;
}) {
  const { t } = useTranslation(['overview', 'common']);
  const navigate = useNavigate();
  const [hover, setHover] = useState<string | null>(null);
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

  return (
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
        const path = spoke(L(n.hub), n);
        const off = !L(n.hub).on;
        return (
          <g key={`s-${n.id}`} opacity={off ? 0 : dim ? 0.15 : 1} style={{ transition: 'opacity .35s' }}>
            <path d={path} fill="none" stroke="var(--map-line)" strokeWidth={1} style={{ transition: `d ${GLIDE}` }} />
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
                  d={linkCurve(L(n.hub), n, t)}
                  fill="none"
                  stroke="var(--cyan)"
                  strokeOpacity={on ? 0.85 : 0.32}
                  strokeWidth={on ? 2 : 1.3}
                  style={{ transition: `d ${GLIDE}` }}
                />
                <path
                  className="flow"
                  d={linkCurve(L(n.hub), n, t)}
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
              onZoom(hb.id);
            }}
          >
            {hubs.length > 1 && <title>{zoomable ? t('hub.zoomIn', { name: hubLabel }) : hubLabel}</title>}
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
              onSelect(n.id === selected ? null : n.id);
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
  );
}
