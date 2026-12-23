// Where everything on the map sits: the servers, what orbits them, and the
// curves between them.

import type { Hub, Kind, Node } from './model.ts';

/** A server's place, the radii of its orbit and its scale; `on`: in view. */
export type Place = { x: number; y: number; rx: number; ry: number; k: number; on: boolean };

// Around the orbit, clockwise from the top right: groups, apps (right),
// services (bottom), Supabase projects (left); other systems on top. Each kind gets
// an arc in proportion to how many it has; crowded arcs zigzag between two
// rings so labels do not collide.
export function place(nodes: Node[], cx: number, cy: number, rx: number, ry: number) {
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

/** The part of the page the map has between the panels. */
export type Room = {
  width: number;
  mapH: number;
  wide: boolean;
  leftPad: number;
  free: number;
  one: Omit<Place, 'on'>;
};

/** One server in the middle, or all of them side by side (busier ones get more room). */
export function placeHubs(hubs: Hub[], current: 'all' | number, nodes: Node[], room: Room) {
  const { mapH, wide, leftPad, free, one } = room;
  const m = new Map<number, Place>();
  if (current !== 'all') {
    const i = hubs.findIndex((x) => x.id === current);
    hubs.forEach((hb, j) => {
      const off = j === i ? 0 : j < i ? -1 : 1;
      m.set(hb.id, { ...one, x: one.x + off * room.width, on: j === i });
    });
    return m;
  }
  const n = hubs.length;
  const cols = wide ? Math.min(n, 3) : 1;
  const rows = Math.ceil(n / cols);
  const top = wide ? 56 : 40;
  const rowH = (mapH - top - (wide ? 70 : 20)) / rows;
  // Busier servers get wider columns (within a row).
  const count = (id: number) => nodes.filter((x) => x.hub === id).length;
  const width = wide ? free : room.width;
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
}

/** From the server to one of its nodes. */
export const spoke = ({ x: cx, y: cy }: Place, b: { x: number; y: number }) => {
  const mx = (cx + b.x) / 2;
  const my = (cy + b.y) / 2;
  return `M${cx},${cy} Q${mx - (b.y - cy) * 0.12},${my + (b.x - cx) * 0.12} ${b.x},${b.y}`;
};

// Links travel along the orbit, bulging outwards, never through the core.
export const linkCurve = (hub: Place, a: { x: number; y: number }, b: { x: number; y: number }) => {
  const { x: cx, y: cy, rx, ry } = hub;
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
