// The server in the middle of the map.

import { useTranslation } from 'react-i18next';
import { formatPercent } from '../../i18n/format.ts';
import { type Host, uptimeParts } from './model.ts';
import { HANGAR_PATH } from './NodeIcon.tsx';

// The server: a glass orb inside three glowing gauges (CPU, RAM, disk) that
// are open at the bottom, where the values sit, and a bezel of ticks that
// light up with the CPU.
export function Core({
  cx,
  cy,
  host,
  memP,
  diskP,
}: {
  cx: number;
  cy: number;
  host: Host;
  memP: number;
  diskP: number;
}) {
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
