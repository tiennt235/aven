import { quadtree, type Quadtree } from "d3-quadtree";
import type { Simulation } from "d3-force";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { BIG_GRAPH, createSimulation, settleInSlices, simData, type SimLink, type SimNode } from "./layout.js";
import { draw, LABEL_FONT_PX, LABEL_INSET, placeLabels, readTheme, type View } from "./draw.js";
import { fitView } from "./fit.js";
import { neighbours, type Graph } from "./model.js";

export interface GraphCanvasHandle {
  /** Pans so the node is in the middle (zooming in if far out). */
  centerOn(id: string): void;
  zoomBy(factor: number): void;
  /** Zooms and pans so every node is in view. */
  fit(): void;
  /** Where each note sits in the layout now (world units), for Export to Canvas. */
  notePositions(): { path: string; x: number; y: number }[];
}

export interface GraphCanvasProps {
  graph: Graph;
  /** Accessible name of the canvas (role=img): a summary of what it shows. */
  label: string;
  selected: string | null;
  onSelect: (id: string | null) => void;
  matches?: Set<string>;
  /** Hover and focus changes, e.g. for a status line. */
  onHover?: (id: string | null) => void;
  /** A node to pin at the middle of the layout and keep near the middle of the frame (a local graph's centre). */
  centre?: string | undefined;
  className?: string;
}

const MIN_K = 0.05;
const MAX_K = 8;
/** Up to this many nodes the view refits on every layout tick. */
const FOLLOW_MAX = 300;

function throttle(fn: () => void, ms: number): () => void {
  let last = 0;
  return () => {
    const now = performance.now();
    if (now - last >= ms) {
      last = now;
      fn();
    }
  };
}

function reducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/**
 * The graph on a Canvas 2D: a d3-force layout, drawn with the theme's
 * tokens. Wheel or +/− zoom, drag or arrow keys pan, drag a dot to move it,
 * click a dot to select it. With reduced motion the layout runs to rest off
 * screen and is painted once.
 */
export const GraphCanvas = forwardRef<GraphCanvasHandle, GraphCanvasProps>(function GraphCanvas(
  { graph, label, selected, onSelect, matches, onHover, centre, className = "" },
  ref,
) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const size = useRef({ width: 0, height: 0, dpr: 1 });
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const sim = useRef<Simulation<SimNode, SimLink> | null>(null);
  const data = useRef<{ nodes: SimNode[]; links: SimLink[]; byId: Map<string, SimNode> }>({ nodes: [], links: [], byId: new Map() });
  const placed = useRef(new Map<string, { x: number; y: number }>());
  const tree = useRef<Quadtree<SimNode> | null>(null);
  const touched = useRef(false); // the user zoomed or panned: stop fitting
  const frame = useRef(0);
  const [hover, setHover] = useState<string | null>(null);
  const [layingOut, setLayingOut] = useState(false);
  const animate = useRef(true);
  const state = useRef({ graph, selected, hover, matches: matches ?? new Set<string>() });
  state.current = { graph, selected, hover, matches: matches ?? new Set<string>() };

  const paint = useCallback(() => {
    frame.current = 0;
    const c = canvas.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    const { width, height, dpr } = size.current;
    if (!width || !height) return;
    const { graph: g, selected: sel, hover: hov, matches: m } = state.current;
    const active = hov ?? sel;
    const t0 = performance.now();
    draw(
      ctx,
      {
        nodes: data.current.nodes,
        links: data.current.links,
        view: view.current,
        width,
        height,
        dpr,
        active,
        focus: active ? new Set([active, ...neighbours(g, active)]) : null,
        selected: sel,
        matches: m,
      },
      readTheme(c),
    );
    // Frame time, read by the harness's performance check.
    c.dataset.drawMs = (performance.now() - t0).toFixed(2);
  }, []);
  const schedule = useCallback(() => {
    if (!frame.current) frame.current = requestAnimationFrame(paint);
  }, [paint]);

  const fit = useCallback(() => {
    const { width, height } = size.current;
    const c = canvas.current;
    const { graph: g, selected: sel, hover: hov, matches: m } = state.current;
    const active = hov ?? sel;
    const scene = { nodes: data.current.nodes, active, focus: active ? new Set([active, ...neighbours(g, active)]) : null, selected: sel, matches: m };
    // Labels as draw() places them; without a 2D context (tests) an estimate.
    const ctx = c?.getContext("2d") ?? null;
    if (ctx && c) ctx.font = `${LABEL_FONT_PX}px ${readTheme(c).font}`;
    const measured = new Map<string, number>();
    const measure = {
      measureText: (t: string) => {
        let w = measured.get(t);
        if (w === undefined) measured.set(t, (w = ctx ? ctx.measureText(t).width : t.length * 6.5));
        return { width: w };
      },
    };
    const labels = (k: number) => new Map(placeLabels({ ...scene, width }, k, measure).map((l) => [l.n.id, l.w + LABEL_INSET * 2]));
    const v = fitView({ nodes: data.current.nodes, width, height, labels, centre: centre ? data.current.byId.get(centre) : undefined, minK: MIN_K });
    if (!v) return;
    view.current = v;
    schedule();
  }, [schedule, centre]);

  const zoomAt = useCallback(
    (factor: number, sx: number, sy: number) => {
      const v = view.current;
      const k = Math.min(MAX_K, Math.max(MIN_K, v.k * factor));
      const wx = (sx - v.x) / v.k;
      const wy = (sy - v.y) / v.k;
      view.current = { k, x: sx - wx * k, y: sy - wy * k };
      touched.current = true;
      schedule();
    },
    [schedule],
  );

  useImperativeHandle(
    ref,
    () => ({
      centerOn(id) {
        const n = data.current.byId.get(id);
        if (!n) return;
        const k = Math.max(view.current.k, 1.2);
        view.current = { k, x: size.current.width / 2 - n.x * k, y: size.current.height / 2 - n.y * k };
        touched.current = true;
        schedule();
      },
      zoomBy: (f) => zoomAt(f, size.current.width / 2, size.current.height / 2),
      fit: () => {
        touched.current = false;
        fit();
      },
      notePositions: () =>
        data.current.nodes.flatMap((n) => (n.node.kind === "note" && n.node.note ? [{ path: n.node.note.path, x: n.x, y: n.y }] : [])),
    }),
    [fit, schedule, zoomAt],
  );

  // Size the canvas to its box, in device pixels.
  useEffect(() => {
    const el = wrap.current;
    const c = canvas.current;
    if (!el || !c) return;
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const width = el.clientWidth;
      const height = el.clientHeight;
      const first = !size.current.width;
      size.current = { width, height, dpr };
      c.width = Math.round(width * dpr);
      c.height = Math.round(height * dpr);
      c.style.width = `${width}px`;
      c.style.height = `${height}px`;
      if (first || !touched.current) fit();
      else schedule();
    };
    resize();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit, schedule]);

  // Rebuild the layout when the graph changes, keeping known positions.
  useEffect(() => {
    const fresh = placed.current.size === 0;
    const { nodes, links } = simData(graph, placed.current);
    data.current = { nodes, links, byId: new Map(nodes.map((n) => [n.id, n])) };
    tree.current = null;
    // The centre stays put while the rest settles around it.
    const pin = centre ? data.current.byId.get(centre) : undefined;
    if (pin) {
      if (fresh) pin.x = pin.y = 0;
      pin.fx = pin.x;
      pin.fy = pin.y;
    }
    const s = createSimulation(nodes, links);
    sim.current = s;
    const remember = () => {
      for (const n of nodes) placed.current.set(n.id, { x: n.x, y: n.y });
      tree.current = null;
    };
    let cancel = () => {};
    if (!fresh) s.alpha(0.3); // a filter changed: settle gently from where things are
    animate.current = !reducedMotion() && nodes.length <= BIG_GRAPH;
    if (!animate.current) {
      // Reduced motion: lay out off screen, then paint once. A large vault:
      // the same in slices that keep the page responsive, with a paint
      // every few hundred ms to show progress.
      const progress = reducedMotion() ? undefined : throttle(() => {
        tree.current = null;
        if (!touched.current) fit();
        else schedule();
      }, 300);
      setLayingOut(true);
      cancel = settleInSlices(
        s,
        () => {
          remember();
          setLayingOut(false);
          if (!touched.current) fit();
          schedule();
        },
        progress,
      );
    } else {
      if (fresh && !touched.current) fit();
      // A small graph stays framed while it settles; a large one is framed at rest.
      const follow = nodes.length <= FOLLOW_MAX;
      s.on("tick", () => {
        tree.current = null;
        if (follow && !touched.current) fit();
        else schedule();
      });
      s.on("end", () => {
        remember();
        if (!touched.current) fit();
      });
    }
    return () => {
      cancel();
      s.stop();
      remember();
    };
  }, [graph, fit, schedule, centre]);

  // Repaint on selection, hover or search changes, and when the theme flips.
  useEffect(schedule, [selected, hover, matches, schedule]);
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    mq?.addEventListener("change", schedule);
    return () => {
      mq?.removeEventListener("change", schedule);
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [schedule]);

  // Wheel zoom needs a non-passive listener to keep the page from scrolling.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
    };
    c.addEventListener("wheel", wheel, { passive: false });
    return () => c.removeEventListener("wheel", wheel);
  }, [zoomAt]);

  const hit = (sx: number, sy: number): SimNode | undefined => {
    if (!tree.current)
      tree.current = quadtree<SimNode>()
        .x((n) => n.x)
        .y((n) => n.y)
        .addAll(data.current.nodes);
    const v = view.current;
    const wx = (sx - v.x) / v.k;
    const wy = (sy - v.y) / v.k;
    const n = tree.current.find(wx, wy, 16 / v.k + 8);
    return n && Math.hypot(n.x - wx, n.y - wy) <= n.r + 6 / v.k ? n : undefined;
  };

  const drag = useRef<{ node?: SimNode; x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  const local = (e: PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };
  const setHovered = (id: string | null) => {
    if (id === state.current.hover) return;
    setHover(id);
    onHover?.(id);
  };

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const [sx, sy] = local(e);
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { node: hit(sx, sy), x: sx, y: sy, vx: view.current.x, vy: view.current.y, moved: false };
  };
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const [sx, sy] = local(e);
    const d = drag.current;
    if (!d) return setHovered(hit(sx, sy)?.id ?? null);
    if (!d.moved && Math.hypot(sx - d.x, sy - d.y) < 3) return;
    d.moved = true;
    if (d.node) {
      const v = view.current;
      d.node.fx = d.node.x = (sx - v.x) / v.k;
      d.node.fy = d.node.y = (sy - v.y) / v.k;
      placed.current.set(d.node.id, { x: d.node.x, y: d.node.y });
      tree.current = null;
      if (animate.current) sim.current?.alphaTarget(0.25).restart();
      schedule();
    } else {
      view.current = { ...view.current, x: d.vx + sx - d.x, y: d.vy + sy - d.y };
      touched.current = true;
      schedule();
    }
  };
  const onPointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.node) {
      // The centre stays where it was dropped; other dots rejoin the layout.
      if (d.node.id === centre) {
        d.node.fx = d.node.x;
        d.node.fy = d.node.y;
      } else d.node.fx = d.node.fy = null;
      sim.current?.alphaTarget(0);
    }
    if (!d.moved) {
      const [sx, sy] = local(e);
      onSelect(hit(sx, sy)?.id ?? null);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const { width, height } = size.current;
    const pan = (dx: number, dy: number) => {
      view.current = { ...view.current, x: view.current.x + dx, y: view.current.y + dy };
      touched.current = true;
      schedule();
    };
    switch (e.key) {
      case "+":
      case "=":
        zoomAt(1.25, width / 2, height / 2);
        break;
      case "-":
      case "_":
        zoomAt(0.8, width / 2, height / 2);
        break;
      case "0":
        touched.current = false;
        fit();
        break;
      case "ArrowLeft":
        pan(48, 0);
        break;
      case "ArrowRight":
        pan(-48, 0);
        break;
      case "ArrowUp":
        pan(0, 48);
        break;
      case "ArrowDown":
        pan(0, -48);
        break;
      case "Escape":
        if (!state.current.selected) return;
        onSelect(null);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  return (
    <div ref={wrap} className={`kg-canvas ${className}`.trim()}>
      <canvas
        ref={canvas}
        role="img"
        aria-label={label}
        tabIndex={0}
        data-hover={hover ?? undefined}
        style={{ cursor: hover ? "pointer" : "grab" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => (drag.current = null)}
        onPointerLeave={() => !drag.current && setHovered(null)}
        onKeyDown={onKeyDown}
      />
      {layingOut ? (
        <p className="kg-layout-status" role="status">
          Laying out {data.current.nodes.length.toLocaleString()} nodes…
        </p>
      ) : null}
    </div>
  );
});
