import type { GraphEdge, GraphNode } from "./model.js";

/**
 * A small layered layout for the project graph, no dependency: columns by
 * who opened whom (a node one column right of its opener), rows by
 * worktree band, "the child goes right, the sibling goes below" inside a
 * band (the tab-group placement rule, DESIGN.md Tab groups). Sources sit
 * in their own column on the left, beside the first node they act on.
 * Deterministic: the same nodes give the same places, and a new node only
 * adds a row or a column, so the rest stays where it was unless something
 * above it left.
 */

export const NODE_W = 184;
export const NODE_H = 56;
export const SRC_W = 148;
const COL_GAP = 64;
const ROW_GAP = 12;
const BAND_TOP = 28;
const BAND_PAD = 12;
const BAND_GAP = 16;
const SRC_GAP = 40;
/** Left edge of content column 0. */
const COL0 = SRC_W + SRC_GAP;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Band extends Rect {
  worktreeId: string;
}

export interface Placed {
  nodes: ReadonlyMap<string, Rect>;
  bands: Band[];
  /** Everything drawn, for fit-to-view. */
  bounds: Rect;
  /** Column and row of each content node, for keyboard moves. */
  cells: ReadonlyMap<string, { col: number; row: number }>;
}

export function layout(nodes: readonly GraphNode[], edges: readonly GraphEdge[], worktreeOrder: readonly string[]): Placed {
  const content = nodes.filter((n) => n.kind === "agent" || n.kind === "terminal");
  const SOURCE_ORDER = ["you", "telegram", "assistant"];
  const sources = nodes.filter((n) => n.kind !== "agent" && n.kind !== "terminal").sort((a, b) => SOURCE_ORDER.indexOf(a.kind) - SOURCE_ORDER.indexOf(b.kind));
  const byId = new Map(content.map((n) => [n.id, n]));
  const children = new Map<string, GraphNode[]>();
  const roots: GraphNode[] = [];
  for (const n of content) {
    if (n.parent && byId.has(n.parent)) {
      const list = children.get(n.parent) ?? [];
      list.push(n);
      children.set(n.parent, list);
    } else roots.push(n);
  }
  const older = (a: GraphNode, b: GraphNode) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  roots.sort((a, b) => worktreeRank(a) - worktreeRank(b) || older(a, b));
  for (const list of children.values()) list.sort(older);
  function worktreeRank(n: GraphNode) {
    const i = worktreeOrder.indexOf(n.worktreeId ?? "");
    return i < 0 ? worktreeOrder.length : i;
  }

  // Depth-first: columns, the order bands appear in, the order rows fill.
  const col = new Map<string, number>();
  const dfs: GraphNode[] = [];
  const visit = (n: GraphNode, depth: number) => {
    col.set(n.id, depth);
    dfs.push(n);
    for (const c of children.get(n.id) ?? []) visit(c, depth + 1);
  };
  for (const r of roots) visit(r, 0);

  const bandOrder: string[] = [];
  for (const n of dfs) {
    const wt = n.worktreeId ?? "";
    if (!bandOrder.includes(wt)) bandOrder.push(wt);
  }
  const rows = new Map<string, number>();
  const rowCount = new Map<string, number>();
  const taken = new Set<string>();
  const firstChildPlaced = new Set<string>();
  for (const n of dfs) {
    const wt = n.worktreeId ?? "";
    const c = col.get(n.id)!;
    const p = n.parent ? byId.get(n.parent) : undefined;
    let row: number | undefined;
    if (p && (p.worktreeId ?? "") === wt && !firstChildPlaced.has(p.id)) {
      const pr = rows.get(p.id)!;
      if (!taken.has(`${wt}|${pr}|${c}`)) row = pr;
    }
    if (p && (p.worktreeId ?? "") === wt) firstChildPlaced.add(p.id);
    if (row === undefined) {
      row = rowCount.get(wt) ?? 0;
    }
    rows.set(n.id, row);
    taken.add(`${wt}|${row}|${c}`);
    rowCount.set(wt, Math.max(rowCount.get(wt) ?? 0, row + 1));
  }

  // Bands, stacked; each spans the columns its nodes use.
  const rects = new Map<string, Rect>();
  const bands: Band[] = [];
  const cells = new Map<string, { col: number; row: number }>();
  let y = 0;
  let globalRow = 0;
  for (const wt of bandOrder) {
    const members = dfs.filter((n) => (n.worktreeId ?? "") === wt);
    const n = rowCount.get(wt) ?? 1;
    const minC = Math.min(...members.map((m) => col.get(m.id)!));
    const maxC = Math.max(...members.map((m) => col.get(m.id)!));
    const top = y + BAND_TOP;
    for (const m of members) {
      const c = col.get(m.id)!;
      const r = rows.get(m.id)!;
      rects.set(m.id, { x: COL0 + c * (NODE_W + COL_GAP), y: top + r * (NODE_H + ROW_GAP), w: NODE_W, h: NODE_H });
      cells.set(m.id, { col: c + 1, row: globalRow + r });
    }
    const h = BAND_TOP + n * NODE_H + (n - 1) * ROW_GAP + BAND_PAD;
    bands.push({ worktreeId: wt, x: COL0 + minC * (NODE_W + COL_GAP) - BAND_PAD, y, w: (maxC - minC) * (NODE_W + COL_GAP) + NODE_W + 2 * BAND_PAD, h });
    y += h + BAND_GAP;
    globalRow += n;
  }

  // Sources: beside the first node each acts on, in order, never overlapping.
  let nextY = BAND_TOP;
  sources.forEach((s, i) => {
    const targets = edges.filter((e) => e.from === s.id).map((e) => rects.get(e.to)?.y).filter((v): v is number => v !== undefined);
    const want = targets.length > 0 ? Math.min(...targets) : nextY;
    const sy = Math.max(want, nextY);
    rects.set(s.id, { x: 0, y: sy, w: SRC_W, h: NODE_H });
    cells.set(s.id, { col: 0, row: i });
    nextY = sy + NODE_H + ROW_GAP;
  });

  let maxX = 0;
  let maxY = 0;
  for (const r of rects.values()) {
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  for (const b of bands) {
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  const minX = Math.min(0, ...bands.map((b) => b.x));
  return { nodes: rects, bands, bounds: { x: minX, y: 0, w: maxX - minX, h: maxY }, cells };
}

/** How far right of its source a forward edge turns, and the corner radius there. */
const TURN = 16;
const CORNER = 8;
/** Gaps wider than this (an edge skipping columns) run at the source's height and turn just before the target. */
const NEAR = 80;

/** Where a forward edge turns: near its source, or near its target when it skips columns. */
function turnX(a: Rect, b: Rect): number {
  const x1 = a.x + a.w;
  return b.x - x1 > NEAR ? b.x - TURN - 8 : x1 + TURN;
}

/**
 * The SVG path of an edge between two node rects. Forward (right side to
 * left side): straight when level, else a trunk and branch with rounded
 * corners, so a coordinator's workers share one vertical trunk instead of a
 * fan of crossing curves. Backward: a curve. Same column: a loop on the left.
 */
export function edgePath(a: Rect, b: Rect, entry?: number): string {
  const ay = a.y + a.h / 2;
  const by = entry ?? b.y + b.h / 2;
  if (b.x >= a.x + a.w) {
    const x1 = a.x + a.w;
    const x2 = b.x;
    const dy = by - ay;
    if (Math.abs(dy) < 1) return `M${x1},${ay} H${x2}`;
    const tx = turnX(a, b);
    const r = Math.min(CORNER, Math.abs(dy) / 2, tx - x1, x2 - tx);
    const s = Math.sign(dy);
    return `M${x1},${ay} H${tx - r} Q${tx},${ay} ${tx},${ay + s * r} V${by - s * r} Q${tx},${by} ${tx + r},${by} H${x2}`;
  }
  if (a.x >= b.x + b.w) {
    const x1 = a.x;
    const x2 = b.x + b.w;
    const dx = Math.max(24, (x1 - x2) / 2);
    return `M${x1},${ay} C${x1 - dx},${ay} ${x2 + dx},${by} ${x2},${by}`;
  }
  // Same column: out of the left side and back in.
  const x = Math.min(a.x, b.x);
  const bulge = 28 + Math.min(40, Math.abs(by - ay) / 6);
  return `M${x},${ay} C${x - bulge},${ay} ${x - bulge},${by} ${x},${by}`;
}

/**
 * Where an edge's label sits (its centre; the label is drawn above that
 * point): on the horizontal run that belongs to this edge alone, the branch
 * into the target, or for an edge skipping columns the long run at its
 * source's height.
 */
export function edgeMid(a: Rect, b: Rect, entry?: number): { x: number; y: number } {
  const ay = a.y + a.h / 2;
  const by = entry ?? b.y + b.h / 2;
  if (b.x >= a.x + a.w) {
    const x1 = a.x + a.w;
    if (Math.abs(by - ay) < 1) return { x: (x1 + b.x) / 2, y: by };
    const tx = turnX(a, b);
    return b.x - x1 > NEAR ? { x: (x1 + tx) / 2, y: ay } : { x: (tx + b.x) / 2 + 2, y: by };
  }
  if (a.x >= b.x + b.w) return { x: (a.x + b.x + b.w) / 2, y: (ay + by) / 2 };
  return { x: Math.min(a.x, b.x) - 28, y: (ay + by) / 2 };
}

/**
 * Where edges enter their target from the left: spread down its left side,
 * in the order of their sources' heights, when several nodes lead into one
 * (a coordinator, Telegram and Ask Aven into the same worker), so their last
 * runs never lie on top of each other. Edges between the same two nodes
 * share an entry. Keyed by edge id; absent means the centre.
 */
export function edgeEntries(edges: readonly GraphEdge[], rects: ReadonlyMap<string, Rect>): Map<string, number> {
  const into = new Map<string, Set<string>>();
  for (const e of edges) {
    const a = rects.get(e.from);
    const b = rects.get(e.to);
    if (!a || !b || b.x < a.x + a.w) continue;
    const set = into.get(e.to) ?? new Set<string>();
    set.add(e.from);
    into.set(e.to, set);
  }
  const at = new Map<string, number>();
  for (const [to, froms] of into) {
    if (froms.size < 2) continue;
    const b = rects.get(to)!;
    const order = [...froms].sort((x, y) => rects.get(x)!.y - rects.get(y)!.y || (x < y ? -1 : 1));
    const step = Math.min(14, (b.h - 16) / (order.length - 1));
    const top = b.y + b.h / 2 - (step * (order.length - 1)) / 2;
    order.forEach((from, i) => at.set(`${from}>${to}`, top + i * step));
  }
  const out = new Map<string, number>();
  for (const e of edges) {
    const y = at.get(`${e.from}>${e.to}`);
    if (y !== undefined) out.set(e.id, y);
  }
  return out;
}
