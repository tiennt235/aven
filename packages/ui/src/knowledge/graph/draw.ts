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
  const many = s.nodes.length > 400;
  const all = view.k >= (many ? 2.2 : 1.1);
  for (const n of s.nodes) {
    // Neighbours' labels only once there is room for them; the focus and matches always.
    const featured = n.id === s.active || n.id === s.selected || (view.k >= 0.7 && (s.focus?.has(n.id) ?? false)) || s.matches.has(n.id);
    if (!(featured || (all && bright(n.id))) || !inView(n)) continue;
    const sx = n.x * view.k + view.x;
    const sy = (n.y + n.r) * view.k + view.y + 3;
    ctx.globalAlpha = featured || !s.focus ? 1 : DIM;
    ctx.fillStyle = n.id === s.active || n.id === s.selected ? t.foreground : t.muted;
    ctx.fillText(truncate(n.node.label), sx, sy);
  }
  ctx.globalAlpha = 1;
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
