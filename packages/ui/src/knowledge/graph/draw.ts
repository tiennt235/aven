import type { SimLink, SimNode } from "./layout.js";
import type { EdgeKind, NodeKind } from "./model.js";

/** Colors and font of the current theme, read from the CSS tokens at draw time. */
export interface Theme {
  background: string;
  foreground: string;
  muted: string;
  subtle: string;
  border: string;
  borderStrong: string;
  accent: string;
  surface: string;
  font: string;
}

export function readTheme(el: Element): Theme {
  const s = getComputedStyle(el);
  const v = (name: string, fallback: string) => s.getPropertyValue(name).trim() || fallback;
  return {
    background: v("--background", "#111513"),
    foreground: v("--foreground", "#edf1eb"),
    muted: v("--muted-foreground", "#a1aca2"),
    subtle: v("--subtle-foreground", "#869288"),
    border: v("--border", "#303a32"),
    borderStrong: v("--border-strong", "#414d43"),
    accent: v("--aven-accent", "#a3b99b"),
    surface: v("--surface-elevated", "#222a24"),
    font: v("--font-ui", "sans-serif"),
  };
}

/** Pan and zoom: screen = world × k + (x, y), in CSS pixels. */
export interface View {
  x: number;
  y: number;
  k: number;
}

export interface Scene {
  nodes: SimNode[];
  links: SimLink[];
  view: View;
  width: number;
  height: number;
  dpr: number;
  /** The hovered or selected node: it and its neighbours stay bright, the rest dims. */
  active: string | null;
  focus: Set<string> | null;
  selected: string | null;
  /** Search matches: ringed; the rest dims while there are any. */
  matches: Set<string>;
}

const DIM = 0.16;

/**
 * Paints the scene. Shapes say what a node is without color: notes are
 * filled dots, tags rings, projects squares, sources diamonds, unresolved
 * targets small faint rings. Edges: links solid, tags dotted, sources dashed.
 */
export function draw(ctx: CanvasRenderingContext2D, s: Scene, t: Theme): void {
  const { view, dpr } = s;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, s.width, s.height);
  ctx.setTransform(dpr * view.k, 0, 0, dpr * view.k, dpr * view.x, dpr * view.y);

  // World rectangle on screen, for culling.
  const x0 = -view.x / view.k - 20;
  const y0 = -view.y / view.k - 20;
  const x1 = (s.width - view.x) / view.k + 20;
  const y1 = (s.height - view.y) / view.k + 20;
  const inView = (n: SimNode) => n.x >= x0 && n.x <= x1 && n.y >= y0 && n.y <= y1;

  const searching = s.matches.size > 0;
  const bright = (id: string) => (s.focus ? s.focus.has(id) : searching ? s.matches.has(id) : true);

  // Edges, batched by kind and brightness: one stroke per batch.
  const lineWidth = 1 / view.k;
  const dash: Record<EdgeKind, number[]> = { link: [], unresolved: [], tag: [1.5, 3], source: [5, 3] };
  const batches = new Map<string, SimLink[]>();
  for (const l of s.links) {
    if (!inView(l.source) && !inView(l.target)) continue;
    const hot = s.active !== null && (l.source.id === s.active || l.target.id === s.active);
    const lit = s.focus ? hot : bright(l.source.id) && bright(l.target.id);
    const key = `${l.kind}|${hot ? "hot" : lit ? "on" : "dim"}`;
    let b = batches.get(key);
    if (!b) batches.set(key, (b = []));
    b.push(l);
  }
  for (const [key, ls] of batches) {
    const [kind, level] = key.split("|") as [EdgeKind, string];
    ctx.beginPath();
    for (const l of ls) {
      ctx.moveTo(l.source.x, l.source.y);
      ctx.lineTo(l.target.x, l.target.y);
    }
    ctx.setLineDash(dash[kind].map((d) => d / view.k));
    ctx.lineWidth = level === "hot" ? lineWidth * 1.5 : lineWidth;
    ctx.strokeStyle = level === "hot" ? t.accent : kind === "unresolved" ? t.border : t.borderStrong;
    ctx.globalAlpha = level === "dim" ? DIM : 1;
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // Nodes, batched by shape and brightness.
  const groups = new Map<string, SimNode[]>();
  for (const n of s.nodes) {
    if (!inView(n)) continue;
    const accent = n.id === s.active || n.id === s.selected;
    const key = `${n.node.kind}|${accent ? "accent" : bright(n.id) ? "on" : "dim"}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push(n);
  }
  for (const [key, ns] of groups) {
    const [kind, level] = key.split("|") as [NodeKind, string];
    const color = level === "accent" ? t.accent : kind === "ghost" ? t.subtle : t.muted;
    ctx.globalAlpha = level === "dim" ? DIM : kind === "ghost" ? 0.7 : 1;
    ctx.beginPath();
    for (const n of ns) shape(ctx, kind, n.x, n.y, n.r);
    if (kind === "note" || kind === "project") {
      ctx.fillStyle = color;
      ctx.fill();
    } else {
      ctx.fillStyle = t.background;
      ctx.fill();
      ctx.lineWidth = 1.5 / view.k;
      ctx.strokeStyle = color;
      ctx.stroke();
    }
  }

  // Search matches: a ring outside the dot.
  if (searching) {
    ctx.globalAlpha = 1;
    ctx.beginPath();
    for (const n of s.nodes) {
      if (!s.matches.has(n.id) || !inView(n)) continue;
      const r = n.r + 3 / view.k;
      ctx.moveTo(n.x + r, n.y);
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
    }
    ctx.lineWidth = 1.5 / view.k;
    ctx.strokeStyle = t.accent;
    ctx.stroke();
  }

  // Labels in screen space, so text stays crisp at any zoom. All labels
  // once zoomed in; otherwise only the focus and the matches.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.font = `12px ${t.font}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (const l of placeLabels(s, view.k, ctx, inView)) {
    // Kept inside the canvas: a dot near an edge must not cut its label.
    const sx = Math.min(Math.max(l.cx + view.x, LABEL_INSET + l.w / 2), s.width - LABEL_INSET - l.w / 2);
    ctx.globalAlpha = l.featured || !s.focus ? 1 : DIM;
    ctx.fillStyle = l.rank === 0 ? t.foreground : t.muted;
    ctx.fillText(l.text, sx, l.top + view.y);
  }
  ctx.globalAlpha = 1;
}

export interface PlacedLabel {
  n: SimNode;
  text: string;
  /** Width in px. */
  w: number;
  /** Centre x and top y at zoom k, before the pan: screen = this + (view.x, view.y). */
  cx: number;
  top: number;
  /** 0 hovered or selected, 1 a search match, 2 the focus's neighbours, 3 the rest. */
  rank: number;
  featured: boolean;
}

type LabelScene = Pick<Scene, "nodes" | "active" | "focus" | "selected" | "matches" | "width">;

/**
 * The labels drawn at zoom k, shared by draw and the fit. One that would
 * overlap a label already placed is skipped, the most important first: the
 * hovered or selected node (always drawn), matches, the focus's
 * neighbours, then the rest by degree; so is one that would cross another
 * dot. Hovering a dot shows its label. Overlaps do not depend on the pan, so the fit can place them before it
 * knows where the frame goes.
 */
export function placeLabels(s: LabelScene, k: number, ctx: { measureText(t: string): { width: number } }, include: (n: SimNode) => boolean = () => true): PlacedLabel[] {
  const queue: { n: SimNode; rank: number; featured: boolean }[] = [];
  for (const n of s.nodes) {
    const shown = labelShown(s, n, k);
    if (!shown || !include(n)) continue;
    const rank = n.id === s.active || n.id === s.selected ? 0 : s.matches.has(n.id) ? 1 : shown === "featured" ? 2 : 3;
    queue.push({ n, rank, featured: shown === "featured" });
  }
  queue.sort((a, b) => a.rank - b.rank || b.n.node.degree - a.n.node.degree || a.n.id.localeCompare(b.n.id));
  const taken = new LabelGrid();
  // Dots, so a label does not run through another node.
  const dots = new LabelGrid();
  for (const n of s.nodes) if (include(n)) dots.add({ x0: (n.x - n.r) * k, y0: (n.y - n.r) * k, x1: (n.x + n.r) * k, y1: (n.y + n.r) * k, id: n.id });
  const out: PlacedLabel[] = [];
  for (const { n, rank, featured } of queue) {
    const text = fitText(ctx, n.node.label, s.width - LABEL_INSET * 2);
    const w = ctx.measureText(text).width;
    const cx = n.x * k;
    const top = (n.y + n.r) * k + LABEL_GAP;
    const box = { x0: cx - w / 2 - 2, y0: top, x1: cx + w / 2 + 2, y1: top + LABEL_LINE };
    if (rank > 0 && (taken.hits(box) || dots.hits(box, n.id))) continue;
    taken.add(box);
    out.push({ n, text, w, cx, top, rank, featured });
  }
  return out;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** The node a dot's box belongs to. */
  id?: string;
}

/** Drawn label boxes in 64px cells, so the overlap test stays cheap with many labels. */
class LabelGrid {
  private cells = new Map<string, Box[]>();
  private keys(b: Box): string[] {
    const out: string[] = [];
    for (let i = Math.floor(b.x0 / 64); i <= Math.floor(b.x1 / 64); i++) for (let j = Math.floor(b.y0 / 64); j <= Math.floor(b.y1 / 64); j++) out.push(`${i},${j}`);
    return out;
  }
  /** Whether b overlaps a box, other than those of node `except`. */
  hits(b: Box, except?: string): boolean {
    return this.keys(b).some((k) => this.cells.get(k)?.some((o) => (except === undefined || o.id !== except) && b.x0 < o.x1 && b.x1 > o.x0 && b.y0 < o.y1 && b.y1 > o.y0));
  }
  add(b: Box): void {
    for (const k of this.keys(b)) {
      let c = this.cells.get(k);
      if (!c) this.cells.set(k, (c = []));
      c.push(b);
    }
  }
}

/** Label metrics, shared by draw and the fit: 12px text, 3px under the dot, kept 4px inside the canvas. */
export const LABEL_FONT_PX = 12;
export const LABEL_GAP = 3;
export const LABEL_LINE = 15;
export const LABEL_INSET = 4;

/**
 * Whether n's label is drawn at zoom k: "featured" (the focus, its
 * neighbours once there is room, search matches), "all" (every bright node,
 * once zoomed in), or false.
 */
export function labelShown(s: Pick<Scene, "nodes" | "active" | "focus" | "selected" | "matches">, n: SimNode, k: number): "featured" | "all" | false {
  if (n.id === s.active || n.id === s.selected || (k >= 0.7 && (s.focus?.has(n.id) ?? false)) || s.matches.has(n.id)) return "featured";
  const all = k >= (s.nodes.length > 400 ? 2.2 : 1.1);
  const bright = s.focus ? s.focus.has(n.id) : s.matches.size > 0 ? s.matches.has(n.id) : true;
  return all && bright ? "all" : false;
}

/** The label as drawn: at most 32 characters, and no wider than max px. */
export function fitText(ctx: { measureText(t: string): { width: number } }, label: string, max: number): string {
  let t = truncate(label);
  while (t.length > 2 && ctx.measureText(t).width > max) t = `${t.slice(0, -2)}…`;
  return t;
}

function shape(ctx: CanvasRenderingContext2D, kind: NodeKind, x: number, y: number, r: number): void {
  switch (kind) {
    case "project": {
      const h = r * 0.9;
      ctx.rect(x - h, y - h, h * 2, h * 2);
      return;
    }
    case "source": {
      const h = r * 1.25;
      ctx.moveTo(x, y - h);
      ctx.lineTo(x + h, y);
      ctx.lineTo(x, y + h);
      ctx.lineTo(x - h, y);
      ctx.closePath();
      return;
    }
    default:
      ctx.moveTo(x + r, y);
      ctx.arc(x, y, r, 0, Math.PI * 2);
  }
}

function truncate(s: string): string {
  return s.length > 32 ? `${s.slice(0, 31)}…` : s;
}
