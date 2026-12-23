// Copied unchanged from apps/panel/src/pages/groups/canvas-layout.ts for the landing
// page's group canvas (components/landing/group-canvas.tsx); keep the two in
// step. Below this header the file is the panel's.
//
// Layout and edge routing for the group canvas (pages/groups/GroupCanvas.tsx).
//
// Layout: layers on the dependency graph (edges go from a consumer to what it
// uses). A node's layer is the longest path from a source; sources move down
// to sit right above what they use; data (services, Supabase projects) is the
// bottom layer. Each layer is ordered by the barycenter of its neighbours (a
// few sweeps against crossings), then placed: every node wants to be centred
// over its neighbours, and overlaps are resolved by merging blocks (the
// average of what the block's nodes want). The drawing is centred on 0, 0.
//
// Edges: orthogonal with rounded corners. Between layers: down from the
// source's bottom, across in the gap next to the source or the target
// (whichever keeps the vertical line off other cards), down into the
// target's top. Cards side by side: from side to side. Several edges on one
// side of a card get their own ports, sorted by where the other end is.

export type LNode = { id: string; w: number; h: number; data: boolean; order: string };
export type LEdge = { id: string; from: string; to: string };
export type Rect = { x: number; y: number; w: number; h: number };
export type Pos = Record<string, { x: number; y: number }>;

export const GAP_X = 64;
export const GAP_Y = 104;

export function layered(nodes: LNode[], edges: LEdge[]): Pos {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const valid = edges.filter((e) => e.from !== e.to && byId.has(e.from) && byId.has(e.to));
  const succ = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of valid) succ.get(e.from)!.push(e.to);

  // Break cycles: drop back edges found by a depth-first search.
  const state = new Map<string, 1 | 2>();
  const dag: LEdge[] = [];
  const visit = (id: string) => {
    state.set(id, 1);
    for (const e of valid.filter((x) => x.from === id)) {
      const s = state.get(e.to);
      if (s === 1) continue;
      dag.push(e);
      if (!s) visit(e.to);
    }
    state.set(id, 2);
  };
  for (const n of [...nodes].sort((a, b) => a.order.localeCompare(b.order))) if (!state.get(n.id)) visit(n.id);
  const preds = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  const succs = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of dag) {
    if (!preds.get(e.to)!.includes(e.from)) preds.get(e.to)!.push(e.from);
    if (!succs.get(e.from)!.includes(e.to)) succs.get(e.from)!.push(e.to);
  }

  // Longest path from the sources (topological order).
  const layer = new Map<string, number>();
  const indeg = new Map(nodes.map((n) => [n.id, preds.get(n.id)!.length]));
  const queue = nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  const topo: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    topo.push(id);
    layer.set(id, Math.max(0, ...preds.get(id)!.map((p) => layer.get(p)! + 1)));
    for (const s of succs.get(id)!) {
      indeg.set(s, indeg.get(s)! - 1);
      if (indeg.get(s) === 0) queue.push(s);
    }
  }
  // Data at the bottom.
  const nonData = nodes.filter((n) => !n.data).map((n) => layer.get(n.id)!);
  const bottom = nonData.length ? Math.max(...nonData) + 1 : 0;
  for (const n of nodes) if (n.data) layer.set(n.id, bottom);
  // Sources sit right above the highest thing they use (e.g. a worker above its app).
  for (const id of [...topo].reverse()) {
    const n = byId.get(id)!;
    if (n.data || preds.get(id)!.length || !succs.get(id)!.length) continue;
    layer.set(id, Math.max(0, Math.min(...succs.get(id)!.map((s) => layer.get(s)!)) - 1));
  }

  // Rows, ordered by barycenter sweeps.
  const count = Math.max(0, ...layer.values()) + 1;
  const rows: string[][] = Array.from({ length: count }, () => []);
  for (const n of [...nodes].sort((a, b) => a.order.localeCompare(b.order))) rows[layer.get(n.id)!].push(n.id);
  const neighbours = new Map<string, string[]>(nodes.map((n) => [n.id, [...preds.get(n.id)!, ...succs.get(n.id)!]]));
  const rank = () => {
    const r = new Map<string, number>();
    for (const row of rows) row.forEach((id, i) => r.set(id, i - (row.length - 1) / 2));
    return r;
  };
  for (let sweep = 0; sweep < 8; sweep++) {
    const down = sweep % 2 === 0;
    const order = down ? rows.map((_, i) => i) : rows.map((_, i) => rows.length - 1 - i);
    for (const li of order) {
      const r = rank();
      const key = (id: string) => {
        const ns = neighbours.get(id)!.filter((x) => (down ? layer.get(x)! < li : layer.get(x)! > li));
        const all = ns.length ? ns : neighbours.get(id)!;
        return all.length ? all.reduce((a, x) => a + r.get(x)!, 0) / all.length : r.get(id)!;
      };
      const keys = new Map(rows[li].map((id) => [id, key(id)]));
      rows[li].sort((a, b) => keys.get(a)! - keys.get(b)! || 0);
    }
  }

  // x: packed rows first, then each node pulled over its neighbours.
  const cx = new Map<string, number>();
  for (const row of rows) {
    const width = row.reduce((a, id) => a + byId.get(id)!.w, 0) + GAP_X * Math.max(0, row.length - 1);
    let x = -width / 2;
    for (const id of row) {
      cx.set(id, x + byId.get(id)!.w / 2);
      x += byId.get(id)!.w + GAP_X;
    }
  }
  for (let it = 0; it < 6; it++) {
    const order = it % 2 === 0 ? rows.map((_, i) => i) : rows.map((_, i) => rows.length - 1 - i);
    for (const li of order) {
      const row = rows[li];
      const want = row.map((id) => {
        const ns = neighbours.get(id)!;
        return ns.length ? ns.reduce((a, x) => a + cx.get(x)!, 0) / ns.length : cx.get(id)!;
      });
      const placed = resolve(
        row.map((id, i) => ({ w: byId.get(id)!.w, left: want[i] - byId.get(id)!.w / 2 })),
        GAP_X,
      );
      row.forEach((id, i) => cx.set(id, placed[i] + byId.get(id)!.w / 2));
    }
  }

  // y: rows stacked, tops aligned.
  const pos: Pos = {};
  let y = 0;
  for (const row of rows) {
    const h = Math.max(0, ...row.map((id) => byId.get(id)!.h));
    for (const id of row) pos[id] = { x: cx.get(id)! - byId.get(id)!.w / 2, y };
    y += h + GAP_Y;
  }
  // Centre on 0, 0.
  const b = bounds(nodes.map((n) => ({ ...pos[n.id], w: n.w, h: n.h })));
  if (b)
    for (const id of Object.keys(pos))
      pos[id] = { x: Math.round(pos[id].x - (b.x + b.w / 2)), y: Math.round(pos[id].y - (b.y + b.h / 2)) };
  return pos;
}

/** Left edges for items in a fixed order, as close as possible to what each wants, at least `gap` apart. */
function resolve(items: { w: number; left: number }[], gap: number): number[] {
  type Block = { start: number; end: number; sum: number; n: number; width: number; x: number };
  const blocks: Block[] = [];
  items.forEach((it, i) => {
    let cur: Block = { start: i, end: i, sum: it.left, n: 1, width: it.w, x: it.left };
    while (blocks.length) {
      const prev = blocks[blocks.length - 1];
      if (prev.x + prev.width + gap <= cur.x) break;
      blocks.pop();
      const sum = prev.sum + cur.sum - cur.n * (prev.width + gap);
      const n = prev.n + cur.n;
      cur = { start: prev.start, end: cur.end, sum, n, width: prev.width + gap + cur.width, x: sum / n };
    }
    blocks.push(cur);
  });
  const out: number[] = [];
  for (const b of blocks) {
    let x = b.x;
    for (let i = b.start; i <= b.end; i++) {
      out[i] = x;
      x += items[i].w + gap;
    }
  }
  return out;
}

export function bounds(rects: Rect[]): Rect | null {
  if (!rects.length) return null;
  const x0 = Math.min(...rects.map((r) => r.x));
  const y0 = Math.min(...rects.map((r) => r.y));
  const x1 = Math.max(...rects.map((r) => r.x + r.w));
  const y1 = Math.max(...rects.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

const overlaps = (a: Rect, b: Rect, m: number) =>
  a.x < b.x + b.w + m && b.x < a.x + a.w + m && a.y < b.y + b.h + m && b.y < a.y + a.h + m;

/**
 * Saved positions win; the others come from the layout, moved right until
 * they no longer cover a card (new members next to an arranged canvas).
 */
export function place(nodes: LNode[], auto: Pos, saved: Record<string, [number, number]>): Pos {
  const out: Pos = {};
  const fixed: Rect[] = [];
  for (const n of nodes) {
    const s = saved[n.id];
    if (s) {
      out[n.id] = { x: s[0], y: s[1] };
      fixed.push({ x: s[0], y: s[1], w: n.w, h: n.h });
    }
  }
  if (!fixed.length) {
    for (const n of nodes) out[n.id] = auto[n.id] ?? { x: 0, y: 0 };
    return out;
  }
  for (const n of nodes) {
    if (out[n.id]) continue;
    const r: Rect = { ...(auto[n.id] ?? { x: 0, y: 0 }), w: n.w, h: n.h };
    for (let i = 0; i < 200; i++) {
      const hit = fixed.find((f) => overlaps(r, f, 24));
      if (!hit) break;
      r.x = hit.x + hit.w + 32;
    }
    out[n.id] = { x: r.x, y: r.y };
    fixed.push(r);
  }
  return out;
}

// label: null when there is no room for it (cards close together).
export type Routed = { id: string; d: string; label: { x: number; y: number } | null };

type Side = 'top' | 'bottom' | 'left' | 'right';

export function route(edges: LEdge[], rects: Record<string, Rect>): Routed[] {
  // Which sides each edge uses.
  const plan = edges
    .filter((e) => rects[e.from] && rects[e.to] && e.from !== e.to)
    .map((e) => {
      const a = rects[e.from];
      const b = rects[e.to];
      let sa: Side;
      let sb: Side;
      if (b.y >= a.y + a.h + 24) [sa, sb] = ['bottom', 'top'];
      else if (a.y >= b.y + b.h + 24) [sa, sb] = ['top', 'bottom'];
      else if (b.x + b.w / 2 >= a.x + a.w / 2) [sa, sb] = ['right', 'left'];
      else [sa, sb] = ['left', 'right'];
      return { e, a, b, sa, sb };
    });
  // Ports: several edges on one side are spread along it, sorted by the other end.
  const port = new Map<string, number>(); // `${edge}:${end}` -> offset from the side's middle
  const groups = new Map<string, { key: string; other: number }[]>();
  for (const p of plan) {
    const center = (r: Rect, s: Side) => (s === 'top' || s === 'bottom' ? r.x + r.w / 2 : r.y + r.h / 2);
    const push = (node: string, side: Side, key: string, other: number) =>
      groups.set(`${node}:${side}`, [...(groups.get(`${node}:${side}`) ?? []), { key, other }]);
    push(p.e.from, p.sa, `${p.e.id}:a`, center(p.b, p.sb));
    push(p.e.to, p.sb, `${p.e.id}:b`, center(p.a, p.sa));
  }
  for (const [k, list] of groups) {
    const [node, side] = [k.slice(0, k.lastIndexOf(':')), k.slice(k.lastIndexOf(':') + 1) as Side];
    const r = rects[node];
    const span = side === 'top' || side === 'bottom' ? r.w : r.h;
    const step = Math.min(20, (span - 40) / Math.max(1, list.length - 1));
    list.sort((x, y) => x.other - y.other).forEach((it, i) => port.set(it.key, (i - (list.length - 1) / 2) * step));
  }
  const at = (r: Rect, s: Side, off: number): [number, number] =>
    s === 'top'
      ? [r.x + r.w / 2 + off, r.y]
      : s === 'bottom'
        ? [r.x + r.w / 2 + off, r.y + r.h]
        : s === 'left'
          ? [r.x, r.y + r.h / 2 + off]
          : [r.x + r.w, r.y + r.h / 2 + off];
  const all = Object.entries(rects);
  const blocked = (x: number, y0: number, y1: number, skip: string[]) =>
    all.some(
      ([id, r]) =>
        !skip.includes(id) &&
        x > r.x - 6 &&
        x < r.x + r.w + 6 &&
        Math.max(y0, y1) > r.y &&
        Math.min(y0, y1) < r.y + r.h,
    );

  return plan.map(({ e, a, b, sa, sb }) => {
    const [sx, sy] = at(a, sa, port.get(`${e.id}:a`) ?? 0);
    const [ex, ey] = at(b, sb, port.get(`${e.id}:b`) ?? 0);
    let pts: [number, number][];
    let label: { x: number; y: number } | null;
    if (sa === 'bottom' || sa === 'top') {
      const dir = sa === 'bottom' ? 1 : -1;
      // Across next to the target, unless the source's vertical line would cross a card.
      const nearTarget = ey - dir * 28;
      const nearSource = sy + dir * 28;
      const viaTarget = !blocked(sx, sy, nearTarget, [e.from, e.to]);
      const viaSource = !blocked(ex, nearSource, ey, [e.from, e.to]);
      const my = viaTarget || !viaSource ? nearTarget : nearSource;
      const straight = Math.abs(sx - ex) < 1;
      pts = straight
        ? [
            [sx, sy],
            [ex, ey],
          ]
        : [
            [sx, sy],
            [sx, my],
            [ex, my],
            [ex, ey],
          ];
      // On the crossing segment when it is long enough, else on the long vertical one.
      label = straight
        ? { x: sx, y: (sy + ey) / 2 }
        : Math.abs(sx - ex) >= 70
          ? { x: (sx + ex) / 2, y: my }
          : my === nearTarget
            ? { x: sx, y: (sy + my) / 2 }
            : { x: ex, y: (my + ey) / 2 };
    } else {
      const mx = (sx + ex) / 2;
      pts =
        Math.abs(sy - ey) < 1
          ? [
              [sx, sy],
              [ex, ey],
            ]
          : [
              [sx, sy],
              [mx, sy],
              [mx, ey],
              [ex, ey],
            ];
      label = Math.abs(ex - sx) >= 80 ? { x: mx, y: (sy + ey) / 2 } : null;
    }
    if (label && (sa === 'bottom' || sa === 'top') && Math.abs(ey - sy) < 44) label = null;
    return { id: e.id, d: rounded(pts, 12), label };
  });
}

function rounded(pts: [number, number][], r: number): string {
  const p = pts.filter((q, i) => i === 0 || q[0] !== pts[i - 1][0] || q[1] !== pts[i - 1][1]);
  let d = `M${p[0][0]},${p[0][1]}`;
  for (let i = 1; i < p.length - 1; i++) {
    const [px, py] = p[i - 1];
    const [cx, cy] = p[i];
    const [nx, ny] = p[i + 1];
    const l1 = Math.hypot(cx - px, cy - py);
    const l2 = Math.hypot(nx - cx, ny - cy);
    const k = Math.min(r, l1 / 2, l2 / 2);
    const ax = cx - ((cx - px) / (l1 || 1)) * k;
    const ay = cy - ((cy - py) / (l1 || 1)) * k;
    const bx = cx + ((nx - cx) / (l2 || 1)) * k;
    const by = cy + ((ny - cy) / (l2 || 1)) * k;
    d += ` L${ax},${ay} Q${cx},${cy} ${bx},${by}`;
  }
  const last = p[p.length - 1];
  return `${d} L${last[0]},${last[1]}`;
}
