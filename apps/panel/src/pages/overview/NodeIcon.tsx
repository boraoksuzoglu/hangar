// The icons on the map.

import { BrandGlyph, BrandLogo } from '../../components/brands.tsx';
import { GroupIcon } from '../../components/groups/index.ts';
import { type Kind, type Node, KIND } from './model.ts';

export function Icon({ kind, size = 14, color = 'currentColor' }: { kind: Kind; size?: number; color?: string }) {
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

export const HANGAR_PATH = 'M6.5 24V17a9.5 9.5 0 0 1 19 0v7M12 24v-5h8v5';

// Logo inside the map (centred on the node).
export function NodeGlyph({ n, size }: { n: Node; size: number }) {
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

export function NodeIcon({ n, size }: { n: Node; size: number }) {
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
