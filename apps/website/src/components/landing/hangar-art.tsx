import { BrandGlyph, type BrandId } from '../brands';

// The hero picture: a hangar seen from its open door. The ribs are the
// Hangar mark's arch, repeated into the distance; the far door is the mark's
// door, lit from outside. Craft (a project, apps, services) stand in
// numbered bays on a dotted floor, and a runway line leads out. Pure SVG,
// coloured with the dashboard's tokens, so it follows the theme.

const W = 1200;
const H = 640;
const VP = { x: 600, y: 286 }; // vanishing point
const FLOOR = 612; // floor line of the front rib
const HALF = 540; // half-width of the front rib
const LEG = 150; // straight part of the front rib's legs
const RIBS = [1, 0.8, 0.64, 0.51, 0.41, 0.33, 0.27];
const BACK = RIBS[RIBS.length - 1];

const at = (x: number, y: number, k: number) => [VP.x + (x - VP.x) * k, VP.y + (y - VP.y) * k] as const;
const r = (n: number) => Math.round(n * 10) / 10;

/** One rib: two legs and an elliptical roof, scaled towards the vanishing point. */
function ribPath(k: number) {
  const [lx, ly] = at(VP.x - HALF, FLOOR, k);
  const [rx] = at(VP.x + HALF, FLOOR, k);
  const top = ly - LEG * k;
  const radX = HALF * k;
  const radY = (FLOOR - LEG - 70) * k * 0.9;
  return `M${r(lx)} ${r(ly)}V${r(top)}A${r(radX)} ${r(radY)} 0 0 1 ${r(rx)} ${r(top)}V${r(ly)}`;
}

type Craft = { brand: BrandId; name: string; kind: string; k: number; side: -1 | 1; bay: string };

const CRAFT: Craft[] = [
  { brand: 'umami', name: 'analytics', kind: 'Umami', k: 0.5, side: -1, bay: 'C1' },
  { brand: 'node', name: 'api', kind: 'Node', k: 0.5, side: 1, bay: 'C2' },
  { brand: 'postgres', name: 'orders', kind: 'Postgres', k: 0.68, side: -1, bay: 'B1' },
  { brand: 'redis', name: 'queue', kind: 'Redis', k: 0.68, side: 1, bay: 'B2' },
  { brand: 'supabase', name: 'shop-db', kind: 'Supabase', k: 0.9, side: -1, bay: 'A1' },
  { brand: 'nextjs', name: 'storefront', kind: 'Next.js', k: 0.9, side: 1, bay: 'A2' },
];

function CraftCard({ c, running, bayLabel, i }: { c: Craft; running: string; bayLabel: string; i: number }) {
  const [, floorY] = at(VP.x, FLOOR, c.k);
  const w = 236 * c.k;
  const h = 70 * c.k;
  const cx = VP.x + c.side * 300 * c.k;
  const x = cx - w / 2;
  const y = floorY - h - 22 * c.k;
  const s = c.k;
  // Bay marking on the floor: corner brackets around the craft's spot.
  const bx0 = cx - w / 2 - 10 * s;
  const bx1 = cx + w / 2 + 10 * s;
  const by = floorY - 8 * s;
  const tick = 16 * s;
  return (
    <g className="anim-door" style={{ animationDelay: `${0.25 + i * 0.08}s` }}>
      <ellipse cx={cx} cy={floorY - 10 * s} rx={w * 0.52} ry={10 * s} fill="var(--overlay)" opacity={0.55} />
      <path
        d={`M${r(bx0)} ${r(by - tick)}V${r(by)}H${r(bx0 + tick)}M${r(bx1 - tick)} ${r(by)}H${r(bx1)}V${r(by - tick)}`}
        fill="none"
        stroke="var(--accent-line)"
        strokeOpacity={0.55}
        strokeWidth={1.4 * s}
        strokeLinecap="round"
      />
      <text
        x={bx0 + tick + 6 * s}
        y={by + 3.5 * s}
        fontSize={10.5 * s}
        fontWeight={600}
        letterSpacing="0.14em"
        fill="var(--muted)"
      >
        {bayLabel.toUpperCase()} {c.bay}
      </text>
      <rect x={x} y={y} width={w} height={h} rx={18 * s} fill="var(--panel-solid)" fillOpacity={0.88} />
      <rect x={x} y={y} width={w} height={h} rx={18 * s} fill="url(#craft-glass)" stroke="var(--line-strong)" />
      <g transform={`translate(${x + 34 * s} ${y + h / 2})`}>
        <circle r={19 * s} fill="var(--surface-3)" stroke="var(--line)" />
        <BrandGlyph id={c.brand} size={20 * s} />
      </g>
      <text x={x + 62 * s} y={y + h / 2 - 3 * s} fontSize={17 * s} fontWeight={600} fill="var(--text-strong)">
        {c.name}
      </text>
      <text x={x + 62 * s} y={y + h / 2 + 15 * s} fontSize={12.5 * s} fill="var(--muted)">
        {c.kind}
      </text>
      <circle
        cx={x + w - 22 * s}
        cy={y + h / 2 - 7 * s}
        r={4 * s}
        fill="var(--ok)"
        className="anim-beacon"
        style={{ animationDelay: `${i * 0.37}s` }}
      />
      <text x={x + w - 22 * s} y={y + h / 2 + 15 * s} textAnchor="end" fontSize={11 * s} fill="var(--accent-text)">
        {running}
      </text>
    </g>
  );
}

export function HangarArt({ label, running, bay }: { label: string; running: string; bay: string }) {
  const [backLx, backY] = at(VP.x - HALF, FLOOR, BACK);
  const [backRx] = at(VP.x + HALF, FLOOR, BACK);
  // The far door: the mark's door, in the back rib.
  const doorW = 150 * BACK * 1.9;
  const doorH = 120 * BACK * 1.9;
  const floorLines = Array.from({ length: 13 }, (_, i) => VP.x - HALF + (i * 2 * HALF) / 12);
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={label}
      className="-ml-[30%] block h-auto w-[160%] max-w-none sm:ml-0 sm:w-full"
      style={{ fontFamily: 'var(--font-sans)' }}
    >
      <defs>
        <linearGradient id="rib-lime" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#e9ff9e" />
          <stop offset="1" stopColor="#9fd62a" />
        </linearGradient>
        <radialGradient id="door-light" cx="50%" cy="60%" r="60%">
          <stop offset="0" stopColor="var(--accent)" stopOpacity={0.42} />
          <stop offset="0.4" stopColor="var(--accent)" stopOpacity={0.1} />
          <stop offset="1" stopColor="var(--accent)" stopOpacity={0} />
        </radialGradient>
        <linearGradient id="craft-glass" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--text-strong)" stopOpacity={0.07} />
          <stop offset="0.5" stopColor="var(--text-strong)" stopOpacity={0.015} />
          <stop offset="1" stopColor="var(--text-strong)" stopOpacity={0.03} />
        </linearGradient>
        <pattern id="floor-dots" width="22" height="22" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1.1" fill="var(--bg-dots)" />
        </pattern>
        <clipPath id="floor-clip">
          <path d={`M${VP.x - HALF} ${FLOOR}L${r(backLx)} ${r(backY)}H${r(backRx)}L${VP.x + HALF} ${FLOOR}Z`} />
        </clipPath>
        <filter id="soft" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="26" />
        </filter>
      </defs>

      {/* light through the far door */}
      <ellipse cx={VP.x} cy={backY - 24} rx={250} ry={140} fill="url(#door-light)" />
      <circle cx={VP.x - 210} cy={VP.y - 40} r={120} fill="var(--cyan)" opacity={0.07} filter="url(#soft)" />

      {/* floor: dots, lines to the far door, one line per rib */}
      <g clipPath="url(#floor-clip)">
        <rect x={0} y={backY} width={W} height={FLOOR - backY} fill="url(#floor-dots)" />
        {floorLines.map((x) => {
          const [bx, by] = at(x, FLOOR, BACK);
          return <line key={x} x1={x} y1={FLOOR} x2={bx} y2={by} stroke="var(--map-line)" />;
        })}
        {RIBS.map((k) => {
          const [lx, y] = at(VP.x - HALF, FLOOR, k);
          const [rx] = at(VP.x + HALF, FLOOR, k);
          return <line key={k} x1={lx} y1={y} x2={rx} y2={y} stroke="var(--map-ring)" />;
        })}
      </g>

      {/* the far door */}
      <g>
        <rect x={VP.x - doorW / 2} y={backY - doorH} width={doorW} height={doorH} fill="var(--accent)" opacity={0.1} />
        <path
          d={`M${r(VP.x - doorW / 2)} ${r(backY)}V${r(backY - doorH)}H${r(VP.x + doorW / 2)}V${r(backY)}`}
          fill="none"
          stroke="url(#rib-lime)"
          strokeWidth={2.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>

      {/* ribs, back to front */}
      {[...RIBS].reverse().map((k, i, all) => {
        const front = i === all.length - 1;
        return (
          <path
            key={k}
            d={ribPath(k)}
            fill="none"
            stroke={front ? 'url(#rib-lime)' : 'var(--accent-line)'}
            strokeOpacity={front ? 1 : 0.16 + (k - BACK) * 0.42}
            strokeWidth={front ? 5 : 1.1 + k}
            strokeLinecap="round"
          />
        );
      })}

      {/* ceiling beacons on the ribs */}
      {RIBS.slice(1).map((k, i) => {
        const [, ly] = at(VP.x, FLOOR, k);
        const topY = ly - LEG * k - (FLOOR - LEG - 70) * k * 0.9;
        return (
          <circle
            key={k}
            cx={VP.x}
            cy={topY}
            r={2.6 * k + 0.8}
            fill="var(--map-satellite)"
            className="anim-beacon"
            style={{ animationDelay: `${i * 0.45}s` }}
          />
        );
      })}

      {/* runway centre line, out of the door */}
      <line
        x1={VP.x}
        y1={backY + 2}
        x2={VP.x}
        y2={H}
        stroke="var(--accent-line)"
        strokeOpacity={0.75}
        strokeWidth={3}
        strokeDasharray="22 42"
        className="anim-taxi"
      />

      {CRAFT.map((c, i) => (
        <CraftCard key={c.name} c={c} running={running} bayLabel={bay} i={i} />
      ))}
    </svg>
  );
}
