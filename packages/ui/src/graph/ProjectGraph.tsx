import { ArrowUpRight, ListTree, Maximize, Minus, Plus, ScanText, Sparkles, Square, UserRound, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { AgentStatus, SessionState, type Project, type Worktree } from "@aven/protocol";
import { IconButton } from "../primitives/IconButton.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import { Icon, ICON } from "../icons.js";
import { BrandMark, KindIcon } from "../kinds/kindIcons.js";
import { age, sessionLabel, worktreeLabel, worktreeOrder } from "../model.js";
import type { Store, StoreState } from "../store.js";
import { useAction } from "../useAction.js";
import { buildGraph, isSource, relationWords, stateWords, type Graph, type GraphEdge, type GraphNode } from "./model.js";
import { edgeEntries, edgeMid, edgePath, layout, type Rect } from "./layout.js";
import { MorphLayer, MORPH_MS, type MorphPair } from "./morph.js";
import type { GraphPrefs } from "./viewMode.js";
import "./graph.css";

const REDUCED = "(prefers-reduced-motion: reduce)";
const MIN_K = 0.3;
const MAX_K = 2;
const FIT_PAD = 32;
/** Fit to view (the button, 0) shrinks to this at most; the opening view is always at 100%. */
const FIT_MIN_K = 0.5;
/** How long an interaction's pulse and highlight last. */
const PULSE_MS = 900;
const HIGHLIGHT_MS = 1200;
/** A node closed on purpose stays muted this long, then leaves. */
const LEAVE_MS = 2400;

interface View {
  x: number;
  y: number;
  k: number;
}

export interface ProjectGraphProps {
  store: Store;
  state: StoreState;
  project: Project | undefined;
  /** The worktree the view belongs to (the scope filter's "this worktree"). */
  worktree: Worktree;
  prefs: GraphPrefs;
  onPrefs: (patch: Partial<GraphPrefs>) => void;
  /** Pane rects (by session id, relative to the graph's root) to morph from; set on a switch from Terminals. */
  morphFrom?: ReadonlyMap<string, Rect>;
  /** Open a node's terminal: back to Terminals with its tab in front. */
  onOpen: (node: GraphNode) => void;
  /** The Terminals | Graph switch: the bar's end on a desktop, its second row's start on a phone. */
  switcher: ReactNode;
  /** The worktree details toggle, at the bar's end. */
  panelToggle: ReactNode;
  narrow: boolean;
}

/**
 * The project graph (DESIGN.md, Project graph): the project's worktrees as
 * bands, its terminals and agents as nodes placed by who opened whom, the
 * sources that act on them on the left, typed edges, a pulse per live
 * interaction, and the focused node's details beside it.
 */
export function ProjectGraph({ store, state, project, worktree, prefs, onPrefs, morphFrom, onOpen, switcher, panelToggle, narrow }: ProjectGraphProps) {
  const reduced = useMediaQuery(REDUCED);
  const wts = useMemo(() => [...state.worktrees.values()].filter((w) => w.projectId === worktree.projectId).sort(worktreeOrder), [state.worktrees, worktree.projectId]);
  const graph = useMemo(
    () =>
      buildGraph({
        worktrees: wts,
        sessions: state.sessions.values(),
        agents: state.agents.values(),
        dispatches: state.dispatches.values(),
        messages: state.messages.values(),
        interactions: state.interactions,
        only: prefs.scope === "worktree" ? worktree.id : undefined,
      }),
    [wts, state.sessions, state.agents, state.dispatches, state.messages, state.interactions, prefs.scope, worktree.id],
  );
  const leaving = useLeaving(graph, prefs.scope);
  const shown = useMemo(() => [...graph.nodes, ...leaving.map((l) => l.node)], [graph.nodes, leaving]);
  const placed = useMemo(
    () => layout(shown, graph.edges, wts.map((w) => w.id)),
    [shown, graph.edges, wts],
  );
  const byId = useMemo(() => new Map(shown.map((n) => [n.id, n])), [shown]);
  const entries = useMemo(() => edgeEntries(graph.edges, placed.nodes), [graph.edges, placed.nodes]);
  const nameOf = useCallback((id: string) => byId.get(id)?.title ?? "", [byId]);
  const wtName = (id?: string) => {
    const w = id ? state.worktrees.get(id) : undefined;
    return w ? worktreeLabel(w, project?.name) : "";
  };

  // --- selection, focus and the details ---
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [sheetOpen, setSheetOpen] = useState(false);
  const firstPick = useMemo(() => {
    const content = graph.nodes.filter((n) => !isSource(n.id));
    return (content.find((n) => n.state === "needs-input") ?? content.find((n) => !n.parent) ?? content[0])?.id;
  }, [graph.nodes]);
  const sel = selected && byId.has(selected) ? selected : narrow ? undefined : firstPick;
  const focusFirst = firstPick;
  const [focusId, setFocusId] = useState<string | undefined>(undefined);
  const tabStop = focusId && byId.has(focusId) ? focusId : (sel ?? shown[0]?.id);

  // --- pan and zoom ---
  const canvas = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const userMoved = useRef(false);
  const fitView = useCallback((): View | null => {
    const el = canvas.current;
    if (!el) return null;
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    const b = placed.bounds;
    if (cw === 0 || ch === 0 || b.w === 0) return null;
    const k = clamp(Math.min(1, (cw - 2 * FIT_PAD) / b.w, (ch - 2 * FIT_PAD) / b.h), FIT_MIN_K, MAX_K);
    const x = Math.max(FIT_PAD, (cw - b.w * k) / 2) - b.x * k;
    const y = Math.max(FIT_PAD, (ch - b.h * k) / 2) - b.y * k;
    return { x, y, k };
  }, [placed.bounds]);
  /**
   * The opening view, at 100% so text keeps the type scale: the graph centred
   * when it fits, else from its top left; on a phone, framed on the node that
   * needs you (else the first) with its band, from the top.
   */
  const homeView = useCallback((): View | null => {
    const el = canvas.current;
    if (!el) return null;
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    const b = placed.bounds;
    if (cw === 0 || ch === 0 || b.w === 0) return null;
    if (narrow && focusFirst) {
      const r = placed.nodes.get(focusFirst);
      const band = placed.bands.find((x) => x.worktreeId === byId.get(focusFirst)?.worktreeId);
      if (r) {
        const left = band ? band.x : r.x;
        let x = 12 - left;
        if (r.x + r.w + x > cw - 12) x = cw - 12 - (r.x + r.w);
        return { k: 1, x, y: 12 - (band ? band.y : r.y) };
      }
    }
    const x = b.w <= cw - 2 * FIT_PAD ? (cw - b.w) / 2 - b.x : FIT_PAD - b.x;
    const y = b.h <= ch - 2 * FIT_PAD ? Math.min((ch - b.h) / 2, 96) - b.y : FIT_PAD - b.y;
    return { k: 1, x, y };
  }, [placed, narrow, focusFirst, byId]);
  const home = useCallback(() => {
    const v = homeView();
    if (v) setView((o) => (Math.abs(o.x - v.x) < 0.5 && Math.abs(o.y - v.y) < 0.5 && Math.abs(o.k - v.k) < 1e-3 ? o : v));
    userMoved.current = false;
  }, [homeView]);
  const fit = useCallback(() => {
    userMoved.current = true;
    const v = fitView();
    if (v) setView(v);
  }, [fitView]);
  // Until the user moves it, the view keeps the whole graph in frame.
  useLayoutEffect(() => {
    if (!userMoved.current) home();
  }, [home]);
  useEffect(() => {
    const el = canvas.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!userMoved.current) home();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [home]);
  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    const el = canvas.current;
    const v = viewRef.current;
    const k = clamp(v.k * factor, MIN_K, MAX_K);
    const px = cx ?? (el ? el.clientWidth / 2 : 0);
    const py = cy ?? (el ? el.clientHeight / 2 : 0);
    userMoved.current = true;
    setView({ k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k });
  }, []);
  const panBy = useCallback((dx: number, dy: number) => {
    userMoved.current = true;
    setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
  }, []);
  // Wheel: pan; a pinch on a trackpad (ctrl) or Cmd/Ctrl+wheel zooms at the pointer.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
      else panBy(-e.deltaX, -e.deltaY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt, panBy]);
  // Drag the background to pan; two fingers pinch.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ d: number } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest(".pg-node, .pg-legend, button")) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y) };
    }
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const next = { x: e.clientX, y: e.clientY };
    pointers.current.set(e.pointerId, next);
    if (pointers.current.size === 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const r = e.currentTarget.getBoundingClientRect();
      if (pinch.current.d > 0) zoomAt(d / pinch.current.d, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
      pinch.current = { d };
      return;
    }
    panBy(next.x - prev.x, next.y - prev.y);
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
  };

  // --- the switch's morph, pane → node ---
  const [morph, setMorph] = useState<MorphPair[] | null>(null);
  const [entering, setEntering] = useState(Boolean(morphFrom && morphFrom.size > 0 && !reduced && !prefs.list));
  useLayoutEffect(() => {
    if (!morphFrom || morphFrom.size === 0 || reduced || prefs.list) {
      setEntering(false);
      return;
    }
    // Where each node lands once the view is fitted (the transform is not on screen yet).
    const v = homeView() ?? viewRef.current;
    const base = root.current?.getBoundingClientRect();
    const cb = canvas.current?.getBoundingClientRect();
    const ox = base && cb ? cb.left - base.left : 0;
    const oy = base && cb ? cb.top - base.top : 0;
    const pairs: MorphPair[] = [];
    for (const [id, from] of morphFrom) {
      const n = shown.find((x) => x.sessionId === id);
      const r = n && placed.nodes.get(n.id);
      const sess = state.sessions.get(id);
      // The tab's label, as on the way back: one name for the pane in both directions.
      const label = sess ? sessionLabel(sess, sess.agentId ? state.agents.get(sess.agentId) : undefined) : n?.title;
      if (n && r) pairs.push({ key: id, from, to: { x: ox + v.x + r.x * v.k, y: oy + v.y + r.y * v.k, w: r.w * v.k, h: r.h * v.k }, label: label ?? n.title });
    }
    setMorph(pairs);
    // One run per switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- live: pulses along edges, new nodes growing from their parent ---
  const pulses = usePulses(graph, reduced);
  const known = useRef<Set<string> | null>(null);
  const nodeEls = useRef(new Map<string, HTMLButtonElement>());
  useLayoutEffect(() => {
    const prev = known.current;
    known.current = new Set(graph.nodes.map((n) => n.id));
    if (!prev || reduced) return;
    for (const n of graph.nodes) {
      if (prev.has(n.id)) continue;
      const el = nodeEls.current.get(n.id);
      const r = placed.nodes.get(n.id);
      const p = placed.nodes.get(n.parent ?? n.openedBy.node);
      if (!el || !r || typeof el.animate !== "function") continue;
      const dx = p ? p.x + p.w / 2 - (r.x + r.w / 2) : 0;
      const dy = p ? p.y + p.h / 2 - (r.y + r.h / 2) : 0;
      el.animate([{ transform: `translate(${dx}px, ${dy}px) scale(0.6)`, opacity: 0 }, { transform: "none", opacity: 1 }], { duration: MORPH_MS, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    }
  }, [graph.nodes, placed.nodes, reduced]);

  // --- keyboard ---
  const focusNode = (id: string | undefined) => {
    if (!id) return;
    setFocusId(id);
    nodeEls.current.get(id)?.focus({ preventScroll: true });
    keepInView(id);
  };
  const keepInView = (id: string, bottomInset = 0) => {
    const r = placed.nodes.get(id);
    const el = canvas.current;
    if (!r || !el) return;
    const v = viewRef.current;
    const sx = r.x * v.k + v.x;
    const sy = r.y * v.k + v.y;
    let dx = 0;
    let dy = 0;
    if (sx < 16) dx = 16 - sx;
    else if (sx + r.w * v.k > el.clientWidth - 16) dx = el.clientWidth - 16 - (sx + r.w * v.k);
    if (sy < 16) dy = 16 - sy;
    else if (sy + r.h * v.k > el.clientHeight - bottomInset - 16) dy = el.clientHeight - bottomInset - 16 - (sy + r.h * v.k);
    if (dx || dy) panBy(dx, dy);
  };
  const choose = (id: string) => {
    setSelected(id);
    setFocusId(id);
    if (narrow) {
      setSheetOpen(true);
      // The sheet takes the canvas's lower part: the node moves above it.
      keepInView(id, Math.round((canvas.current?.clientHeight ?? 0) * 0.62));
    }
  };
  const open = (n: GraphNode) => {
    if (n.sessionId) onOpen(n);
  };
  const onNodeKey = (e: ReactKeyboardEvent<HTMLButtonElement>, n: GraphNode) => {
    const next = step(n.id, e.key, placed.nodes, graph.edges);
    if (next !== null) {
      e.preventDefault();
      focusNode(next);
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (sel === n.id && e.key === "Enter") open(n);
      else choose(n.id);
    }
  };
  const onCanvasKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "+" || e.key === "=") (e.preventDefault(), zoomAt(1.2));
    else if (e.key === "-" || e.key === "_") (e.preventDefault(), zoomAt(1 / 1.2));
    else if (e.key === "0") (e.preventDefault(), fit());
    else if (e.target === canvas.current) {
      const d = 48;
      const pan: Record<string, [number, number]> = { ArrowLeft: [d, 0], ArrowRight: [-d, 0], ArrowUp: [0, d], ArrowDown: [0, -d] };
      const p = pan[e.key];
      if (p) (e.preventDefault(), panBy(p[0], p[1]));
    } else if (e.key === "Escape" && narrow && sheetOpen) {
      e.preventDefault();
      setSheetOpen(false);
      if (sel) nodeEls.current.get(sel)?.focus({ preventScroll: true });
    }
  };

  const selNode = sel ? byId.get(sel) : undefined;
  const live = graph.nodes.filter((n) => n.state === "working" || n.state === "needs-input" || n.state === "running" || n.state === "starting" || n.state === "idle").length;
  const waiting = graph.nodes.filter((n) => n.state === "needs-input").length;
  const contentCount = graph.nodes.filter((n) => !isSource(n.id)).length;
  const summary = `${project?.name ?? "Project"}: ${contentCount} ${contentCount === 1 ? "terminal or agent" : "terminals and agents"} in ${graph.worktrees.length} ${graph.worktrees.length === 1 ? "worktree" : "worktrees"}${waiting ? `, ${waiting} ${waiting === 1 ? "needs" : "need"} input` : ""}.`;
  const highlight = new Set(sel ? graph.edges.filter((e) => e.from === sel || e.to === sel).map((e) => e.id) : []);
  const pulseEdges = new Set(pulses.map((p) => p.edge));
  /** Nodes an interaction just reached: a brief ring (the whole cue under reduced motion). */
  const hit = new Set(
    pulses.map((p) => {
      const e = graph.edges.find((x) => x.id === p.edge);
      return e ? (p.reverse ? e.from : e.to) : "";
    }),
  );

  const relations = (n: GraphNode) => [
    ...graph.edges.filter((e) => e.to === n.id).map((e) => relationWords(e, nameOf, "to")),
    ...graph.edges.filter((e) => e.from === n.id).map((e) => relationWords(e, nameOf, "from")),
  ];
  const nodeName = (n: GraphNode) =>
    [n.title, n.kindName, isSource(n.id) ? "" : stateWords(n), n.worktreeId ? `in ${wtName(n.worktreeId)}` : "", ...relations(n)].filter(Boolean).join(", ");

  return (
    <section className={`pg ${narrow ? "narrow" : ""} ${entering ? "entering" : ""}`} ref={root} aria-label="Project graph" onKeyDown={onCanvasKey}>
      <h2 className="visually-hidden">Graph of {project?.name ?? "the project"}</h2>
      <div className="pg-bar">
        <span className="pg-scope ellipsis" title={summary}>
          <strong>{prefs.scope === "worktree" ? wtName(worktree.id) : (project?.name ?? "Project")}</strong>
          <span className="pg-scope-counts">
            {" · "}
            {prefs.scope === "project" ? `${graph.worktrees.length} ${graph.worktrees.length === 1 ? "worktree" : "worktrees"} · ` : ""}
            {live} live
          </span>
          {waiting ? <span className="pg-waiting"> · {waiting} {waiting === 1 ? "needs" : "need"} input</span> : null}
        </span>
        <span className="segmented pg-scope-switch" role="radiogroup" aria-label="Show">
          {(
            [
              ["project", "Project"],
              ["worktree", narrow ? "Here" : "This worktree"],
            ] as const
          ).map(([v, label]) => (
            <label key={v} className={prefs.scope === v ? "on" : ""} title={v === "worktree" ? "Only this worktree" : "Every worktree of the project"}>
              <input type="radio" name={`pg-scope-${worktree.id}`} checked={prefs.scope === v} onChange={() => onPrefs({ scope: v })} />
              {label}
            </label>
          ))}
        </span>
        {narrow ? <span className="pg-bar-break" aria-hidden /> : null}
        {narrow ? switcher : null}
        <span className="grow" />
        {prefs.list ? null : (
          <span className="pg-zoom" role="group" aria-label="Zoom">
            {narrow ? null : (
              <>
                <IconButton icon={Minus} label="Zoom out" shortcut="−" onClick={() => zoomAt(1 / 1.2)} disabled={view.k <= MIN_K + 1e-3} />
                <span className="pg-zoom-value" aria-live="off">
                  {Math.round(view.k * 100)}%
                </span>
                <IconButton icon={Plus} label="Zoom in" shortcut="+" onClick={() => zoomAt(1.2)} disabled={view.k >= MAX_K - 1e-3} />
              </>
            )}
            <IconButton icon={Maximize} label="Fit to view" shortcut="0" onClick={fit} />
          </span>
        )}
        <IconButton icon={ListTree} label={prefs.list ? "Show the drawing" : "Show as a list"} aria-pressed={prefs.list} onClick={() => onPrefs({ list: !prefs.list })} />
        {narrow ? null : <span className="pg-bar-rule" aria-hidden />}
        {narrow ? null : switcher}
        {panelToggle}
      </div>

      <div className="pg-body">
        {prefs.list ? (
          <GraphList graph={graph} byId={byId} selected={sel} onSelect={choose} onOpen={open} wtName={wtName} nameOf={nameOf} />
        ) : (
          <div
            className={`pg-canvas ${entering ? "entering" : ""}`}
            ref={canvas}
            tabIndex={0}
            role="group"
            aria-roledescription="graph"
            aria-label={`${summary} Arrow keys move between nodes; the list view has the same in text.`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onScroll={(e) => {
              // Focus can scroll the canvas (it clips); turn that into a pan.
              const el = e.currentTarget;
              if (el.scrollLeft || el.scrollTop) {
                panBy(-el.scrollLeft, -el.scrollTop);
                el.scrollLeft = 0;
                el.scrollTop = 0;
              }
            }}
            onDoubleClick={(e) => {
              if (!(e.target as HTMLElement).closest(".pg-node")) fit();
            }}
          >
            <div className="pg-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
              {placed.bands.map((b) => (
                <div key={b.worktreeId} className={`pg-band ${b.worktreeId === worktree.id ? "current" : ""}`} style={{ left: b.x, top: b.y, width: b.w, height: b.h }} aria-hidden>
                  <span className="pg-band-label">
                    {wtName(b.worktreeId)}
                    {b.worktreeId === worktree.id && prefs.scope === "project" ? <span className="pg-band-here"> · this worktree</span> : null}
                  </span>
                </div>
              ))}
              {placed.nodes.size > 0 && graph.nodes.some((n) => isSource(n.id)) ? (
                <span className="pg-col-label" aria-hidden>
                  Acting on this project
                </span>
              ) : null}
              <svg className="pg-edges" width={placed.bounds.w + 400} height={placed.bounds.h + 200} aria-hidden>
                <defs>
                  <marker id="pg-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M1,1 L7,4 L1,7" className="pg-arrow" />
                  </marker>
                  <marker id="pg-arrow-on" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M1,1 L7,4 L1,7" className="pg-arrow on" />
                  </marker>
                  <marker id="pg-cross" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="8" markerHeight="8" orient="auto">
                    <path d="M1.5,1.5 L6.5,6.5 M6.5,1.5 L1.5,6.5" className="pg-arrow" />
                  </marker>
                </defs>
                {graph.edges.map((e) => {
                  const a = placed.nodes.get(e.from);
                  const b = placed.nodes.get(e.to);
                  if (!a || !b) return null;
                  const on = highlight.has(e.id) || pulseEdges.has(e.id);
                  return (
                    <path
                      key={e.id}
                      d={edgePath(a, b, entries.get(e.id))}
                      className={`pg-edge ${e.type} ${e.muted ? "muted" : ""} ${on ? "on" : ""} ${pulseEdges.has(e.id) ? "pulsing" : ""}`}
                      markerEnd={e.type === "closed" ? "url(#pg-cross)" : on ? "url(#pg-arrow-on)" : "url(#pg-arrow)"}
                    />
                  );
                })}
              </svg>
              {reduced
                ? null
                : pulses.map((p) => {
                    const e = graph.edges.find((x) => x.id === p.edge);
                    const a = e && placed.nodes.get(e.from);
                    const b = e && placed.nodes.get(e.to);
                    if (!a || !b) return null;
                    return <span key={p.key} className={`pg-pulse-dot ${p.reverse ? "reverse" : ""}`} style={{ offsetPath: `path("${edgePath(a, b, entries.get(p.edge))}")` }} aria-hidden />;
                  })}
              {graph.edges.map((e) => {
                if (!e.label) return null;
                const a = placed.nodes.get(e.from);
                const b = placed.nodes.get(e.to);
                if (!a || !b) return null;
                const m = edgeMid(a, b, entries.get(e.id));
                return (
                  <span key={`l:${e.id}`} className={`pg-edge-label ${e.muted ? "muted" : ""}`} style={{ left: m.x, top: m.y }} aria-hidden>
                    {e.label}
                  </span>
                );
              })}
              {shown.map((n) => {
                const r = placed.nodes.get(n.id);
                if (!r) return null;
                const leavingNow = leaving.some((l) => l.node.id === n.id);
                return (
                  <button
                    key={n.id}
                    ref={(el) => {
                      if (el) nodeEls.current.set(n.id, el);
                      else nodeEls.current.delete(n.id);
                    }}
                    type="button"
                    className={`pg-node ${n.kind} state-${n.state} ${n.ended ? "ended" : ""} ${sel === n.id ? "selected" : ""} ${leavingNow ? "leaving" : ""} ${hit.has(n.id) ? "hit" : ""}`}
                    style={{ left: r.x, top: r.y, width: r.w, height: r.h }}
                    data-node={n.id}
                    data-node-session={n.sessionId}
                    tabIndex={tabStop === n.id ? 0 : -1}
                    aria-label={nodeName(n)}
                    aria-pressed={sel === n.id}
                    onFocus={() => setFocusId(n.id)}
                    onClick={() => choose(n.id)}
                    onDoubleClick={() => open(n)}
                    onKeyDown={(e) => onNodeKey(e, n)}
                  >
                    <NodeMark node={n} />
                    <span className="pg-node-text">
                      <span className="pg-node-title">{n.title}</span>
                      <span className="pg-node-state">
                        <StateMark node={n} />
                        <span className="pg-node-words">{isSource(n.id) ? n.kindName : stateWords(n)}</span>
                      </span>
                    </span>
                    {n.lastMessage ? <span className="pg-peek">{n.lastMessage}</span> : null}
                  </button>
                );
              })}
            </div>
            {contentCount === 0 ? (
              <p className="pg-empty">
                {prefs.scope === "worktree" ? "Nothing runs in this worktree. Open a shell with + in Terminals, or show the whole project." : "Nothing runs in this project yet. Open a shell or start an agent in Terminals."}
              </p>
            ) : null}
            <Legend edges={graph.edges} narrow={narrow} />
          </div>
        )}
        {selNode && (!narrow || sheetOpen) ? (
          <Details
            key={selNode.id}
            store={store}
            state={state}
            node={selNode}
            graph={graph}
            nameOf={nameOf}
            wtName={wtName}
            sheet={narrow}
            onClose={() => {
              setSheetOpen(false);
              nodeEls.current.get(selNode.id)?.focus();
            }}
            onOpen={() => open(selNode)}
          />
        ) : null}
        {narrow && sheetOpen ? <div className="pg-scrim" aria-hidden onClick={() => setSheetOpen(false)} /> : null}
      </div>
      {morph ? (
        <MorphLayer
          pairs={morph}
          onDone={() => {
            setMorph(null);
            setEntering(false);
          }}
        />
      ) : null}
      <div className="visually-hidden" role="status" aria-live="polite">
        {pulses.at(-1)?.text ?? ""}
      </div>
    </section>
  );
}

/** The kind's mark: the agent CLI's product mark, a terminal glyph, or the source's. */
function NodeMark({ node }: { node: GraphNode }) {
  let mark: ReactNode;
  if (node.kind === "you") mark = <Icon icon={UserRound} size={ICON.md} />;
  else if (node.kind === "telegram") mark = <BrandMark brand="telegram" size={ICON.md} />;
  else if (node.kind === "assistant") mark = <Icon icon={Sparkles} size={ICON.md} />;
  else mark = <KindIcon kind={node.mark} size={ICON.md} />;
  return (
    <span className="pg-node-mark" aria-hidden>
      {mark}
    </span>
  );
}

/** The state mark, the app's own (DESIGN.md Agent status); terminals show one only when they failed. Cross-fades on change (keyed by state). */
function StateMark({ node }: { node: GraphNode }) {
  if (isSource(node.id)) return null;
  const status = node.status ?? (node.failed ? AgentStatus.ERROR : undefined);
  if (status === undefined) return null;
  return (
    <span key={status} className="pg-mark-fade">
      <StatusMark status={status} small decorative />
    </span>
  );
}

function Legend({ edges, narrow }: { edges: readonly GraphEdge[]; narrow: boolean }) {
  const [open, setOpen] = useState(!narrow);
  const items: [GraphEdge["type"], string][] = [
    ["coordinates", "coordinates"],
    ["opened", "opened"],
    ["typed", "typed into"],
    ["messaged", "messaged"],
    ["read", "read screen"],
    ["closed", "closed or stopped"],
  ];
  const present = new Set(edges.map((e) => e.type));
  return (
    <div className={`pg-legend ${open ? "open" : ""}`}>
      {narrow ? (
        <button type="button" className="btn small pg-legend-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          Key
        </button>
      ) : null}
      {open ? (
        <ul aria-label="Edge types">
          {items.map(([t, label]) => (
            <li key={t} className={present.has(t) ? "" : "absent"}>
              <svg width="32" height="10" aria-hidden>
                <path d="M2,5 L30,5" className={`pg-edge ${t}`} markerEnd={t === "closed" ? "url(#pg-cross)" : t === "typed" ? "url(#pg-arrow)" : undefined} />
              </svg>
              {label}
            </li>
          ))}
          <li>
            <svg width="10" height="10" aria-hidden>
              <circle cx="5" cy="5" r="4" className="pg-pulse" />
            </svg>
            message in flight
          </li>
        </ul>
      ) : null}
    </div>
  );
}

/** The selected node: who it is, what it last said, its actions and what happened to it. */
function Details({
  store,
  state,
  node,
  graph,
  nameOf,
  wtName,
  sheet,
  onClose,
  onOpen,
}: {
  store: Store;
  state: StoreState;
  node: GraphNode;
  graph: Graph;
  nameOf: (id: string) => string;
  wtName: (id?: string) => string;
  sheet: boolean;
  onClose: () => void;
  onOpen: () => void;
}) {
  const action = useAction();
  const [screen, setScreen] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (sheet) heading.current?.focus();
  }, [sheet]);
  const session = node.sessionId ? state.sessions.get(node.sessionId) : undefined;
  const running = Boolean(session && session.state !== SessionState.EXITED) || node.state === "starting";
  const exitCode = session && session.state === SessionState.EXITED ? session.exitCode : undefined;
  const opener =
    node.openedBy.how === "coordinates"
      ? `Worker of ${nameOf(node.openedBy.node)}`
      : isSource(node.openedBy.node)
        ? node.openedBy.node === "src:you"
          ? "Started by you"
          : `Started from ${nameOf(node.openedBy.node)}`
        : `Opened by ${nameOf(node.openedBy.node)}`;
  const activity = (graph.activity.get(node.id) ?? []).slice(0, 8);
  const readScreen = async () => {
    const c = state.client;
    if (!c || !node.sessionId) return;
    const out = await action.run(() => c.readSessionTail(node.sessionId!, 0, { screen: true, scrollbackLines: 0 }));
    if (out) setScreen((out.rendered ? out.text : stripEscapes(new TextDecoder().decode(out.data))).replace(/\s+$/, "") || "(The screen is empty.)");
  };
  const stop = async () => {
    setConfirmStop(false);
    await action.run(async () => {
      if (node.agentId) await store.stopAgent(node.agentId);
      else if (node.sessionId) await store.killSession(node.sessionId, false);
      return true;
    });
  };
  const src = isSource(node.id);
  return (
    <aside className={`pg-details ${sheet ? "sheet" : ""}`} aria-label={`${node.title} details`} role={sheet ? "dialog" : undefined} aria-modal={sheet || undefined}>
      <div className="pg-details-head">
        <NodeMark node={node} />
        <h3 ref={heading} tabIndex={-1} className="ellipsis" title={node.title}>
          {node.title}
        </h3>
        {sheet ? <IconButton icon={X} label="Close details" onClick={onClose} /> : null}
      </div>
      <p className="pg-details-meta">
        {src ? (
          node.kindName
        ) : (
          <>
            <span className={`pg-details-state state-${node.state}`}>
              <StateMark node={node} />
              {stateWords(node, exitCode)}
            </span>
            {" · "}
            {node.kindName}
            {node.worktreeId ? (
              <>
                {" · "}
                <code>{wtName(node.worktreeId)}</code>
              </>
            ) : null}
          </>
        )}
      </p>
      {!src ? (
        <p className="pg-details-opener">
          {opener}
          {node.dispatch && node.dispatch.summary ? <span className="muted"> · {node.dispatch.summary}</span> : null}
        </p>
      ) : null}
      {node.lastMessage ? <p className={`pg-details-last ${node.state === "needs-input" ? "attention" : ""} ${node.failed ? "failed" : ""}`}>{node.lastMessage}</p> : null}
      {!src && node.sessionId ? (
        <div className="pg-details-actions">
          <button type="button" className="btn" onClick={onOpen}>
            <Icon icon={ArrowUpRight} size={ICON.sm} /> Open terminal
          </button>
          <button type="button" className="btn" onClick={() => void readScreen()} disabled={!state.client || action.busy}>
            <Icon icon={ScanText} size={ICON.sm} /> Read screen
          </button>
          {running ? (
            <IconButton icon={Square} label={`Stop ${node.title}`} onClick={() => setConfirmStop(true)} disabled={!state.client || action.busy} aria-expanded={confirmStop} />
          ) : null}
        </div>
      ) : null}
      {confirmStop ? (
        <div className="confirm slim pg-confirm" role="alertdialog" aria-label="Stop" onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setConfirmStop(false))}>
          <p>Stop {node.title}? {node.agentId ? "The agent ends; its terminal closes." : "The terminal closes."}</p>
          <div className="row">
            <button type="button" className="btn danger" onClick={() => void stop()}>
              Stop it
            </button>
            <button type="button" className="btn ghost" autoFocus onClick={() => setConfirmStop(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      {action.error ? <p className="form-error">{action.error}</p> : null}
      {screen !== null ? (
        <pre className="pg-screen" tabIndex={0} aria-label={`Screen of ${node.title}`}>
          {screen}
        </pre>
      ) : null}
      <h4 className="pg-details-sub">Activity</h4>
      {activity.length > 0 ? (
        <ul className="pg-activity">
          {activity.map((a) => (
            <li key={a.id}>
              <span className="grow">{a.text}</span>
              <time className="muted" dateTime={new Date(a.at).toISOString()} title={new Date(a.at).toLocaleString()}>
                {age(BigInt(a.at))}
              </time>
            </li>
          ))}
        </ul>
      ) : (
        <p className="quiet">No interactions recorded since the daemon started.</p>
      )}
    </aside>
  );
}

/** The list alternative: an aria tree, one group per worktree, each node with its relations in words. */
function GraphList({
  graph,
  byId,
  selected,
  onSelect,
  onOpen,
  wtName,
  nameOf,
}: {
  graph: Graph;
  byId: ReadonlyMap<string, GraphNode>;
  selected?: string;
  onSelect: (id: string) => void;
  onOpen: (n: GraphNode) => void;
  wtName: (id?: string) => string;
  nameOf: (id: string) => string;
}) {
  const groups: { id: string; label: string; nodes: GraphNode[] }[] = [];
  const sources = graph.nodes.filter((n) => isSource(n.id));
  if (sources.length) groups.push({ id: "", label: "Acting on this project", nodes: sources });
  for (const w of graph.worktrees) groups.push({ id: w.id, label: wtName(w.id), nodes: graph.nodes.filter((n) => n.worktreeId === w.id) });
  const order = groups.flatMap((g) => g.nodes.map((n) => n.id));
  const [active, setActive] = useState<string | undefined>(selected ?? order[0]);
  const refs = useRef(new Map<string, HTMLLIElement>());
  const move = (id: string | undefined) => {
    if (!id) return;
    setActive(id);
    refs.current.get(id)?.focus();
  };
  const onKey = (e: ReactKeyboardEvent<HTMLLIElement>, n: GraphNode) => {
    const i = order.indexOf(n.id);
    const keys: Record<string, () => void> = {
      ArrowDown: () => move(order[Math.min(order.length - 1, i + 1)]),
      ArrowUp: () => move(order[Math.max(0, i - 1)]),
      Home: () => move(order[0]),
      End: () => move(order.at(-1)),
      ArrowLeft: () => move(n.parent ?? (isSource(n.openedBy.node) ? n.openedBy.node : undefined)),
      ArrowRight: () => move(graph.edges.find((x) => x.from === n.id)?.to),
      Enter: () => (selected === n.id ? onOpen(n) : onSelect(n.id)),
      " ": () => onSelect(n.id),
    };
    const fn = keys[e.key];
    if (fn) {
      e.preventDefault();
      fn();
    }
  };
  return (
    <div className="pg-list">
      <ul role="tree" aria-label="Terminals, agents and sources of the project">
        {groups.map((g) => (
          <li key={g.id} role="treeitem" aria-expanded aria-selected={false} className="pg-list-group">
            <span className={`pg-list-group-label ${g.id ? "" : "sources"}`}>{g.label}</span>
            <ul role="group">
              {g.nodes.map((n) => {
                const rel = [
                  ...graph.edges.filter((e) => e.to === n.id).map((e) => relationWords(e, nameOf, "to")),
                  ...graph.edges.filter((e) => e.from === n.id).map((e) => relationWords(e, nameOf, "from")),
                ];
                return (
                  <li
                    key={n.id}
                    ref={(el) => {
                      if (el) refs.current.set(n.id, el);
                      else refs.current.delete(n.id);
                    }}
                    role="treeitem"
                    aria-selected={selected === n.id}
                    tabIndex={active === n.id ? 0 : -1}
                    className={`pg-list-row ${selected === n.id ? "selected" : ""} ${n.ended ? "ended" : ""}`}
                    onClick={() => (setActive(n.id), onSelect(n.id))}
                    onDoubleClick={() => onOpen(n)}
                    onKeyDown={(e) => onKey(e, n)}
                    aria-description={rel.join("; ")}
                  >
                    <NodeMark node={n} />
                    <span className="pg-list-title">{n.title}</span>
                    {isSource(n.id) ? (
                      <span className="pg-list-state" />
                    ) : (
                      <span className={`pg-list-state state-${n.state}`}>
                        <StateMark node={n} />
                        {stateWords(n)}
                      </span>
                    )}
                    <span className="pg-list-rel muted ellipsis">{rel.join(" · ")}</span>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ul>
      {byId.size === 0 ? <p className="quiet">Nothing runs in this project yet.</p> : null}
    </div>
  );
}

/** Arrow keys along the graph: Right and Left follow edges first, then the nearest node that side; Up and Down stay in the column. */
export function step(from: string, key: string, rects: ReadonlyMap<string, Rect>, edges: readonly GraphEdge[]): string | null {
  const r = rects.get(from);
  if (!r) return null;
  const all = [...rects.entries()].filter(([id]) => id !== from);
  const cx = (x: Rect) => x.x + x.w / 2;
  const cy = (x: Rect) => x.y + x.h / 2;
  const linked = new Set(edges.filter((e) => e.from === from || e.to === from).map((e) => (e.from === from ? e.to : e.from)));
  const best = (cands: [string, Rect][], cost: (x: Rect) => number) => {
    let out: string | null = null;
    let c = Infinity;
    for (const [id, x] of cands) {
      const v = cost(x);
      if (v < c) (c = v), (out = id);
    }
    return out;
  };
  switch (key) {
    case "ArrowRight":
    case "ArrowLeft": {
      const right = key === "ArrowRight";
      const side = all.filter(([, x]) => (right ? cx(x) > cx(r) + 8 : cx(x) < cx(r) - 8));
      const cost = (x: Rect) => Math.abs(cx(x) - cx(r)) + 2 * Math.abs(cy(x) - cy(r));
      return best(side.filter(([id]) => linked.has(id)), cost) ?? best(side, cost);
    }
    case "ArrowUp":
    case "ArrowDown": {
      const down = key === "ArrowDown";
      const side = all.filter(([, x]) => (down ? cy(x) > cy(r) + 8 : cy(x) < cy(r) - 8));
      const same = side.filter(([, x]) => Math.abs(cx(x) - cx(r)) < 8);
      const cost = (x: Rect) => Math.abs(cy(x) - cy(r)) + 3 * Math.abs(cx(x) - cx(r));
      return best(same, cost) ?? best(side, cost);
    }
    case "Home":
      return best(all.concat([[from, r]]), (x) => x.y * 10000 + x.x);
    case "End":
      return best(all.concat([[from, r]]), (x) => -(x.y * 10000 + x.x));
  }
  return null;
}

/** Interactions that arrived since the graph opened, each pulsing along its edge for a moment. */
function usePulses(graph: Graph, reduced: boolean) {
  const seen = useRef<Set<string> | null>(null);
  const [pulses, setPulses] = useState<{ key: string; edge: string; reverse: boolean; text: string }[]>([]);
  useEffect(() => {
    const ids = [...graph.pulses.keys()];
    if (!seen.current) {
      seen.current = new Set(ids);
      return;
    }
    const fresh = ids.filter((id) => !seen.current!.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) seen.current.add(id);
    const add = fresh.map((id) => {
      const p = graph.pulses.get(id)!;
      const text = [...graph.activity.values()].flat().find((a) => a.id === id)?.text ?? "";
      return { key: `${id}:${Date.now()}`, edge: p.edge, reverse: p.reverse, text };
    });
    setPulses((ps) => [...ps, ...add]);
    const t = setTimeout(() => setPulses((ps) => ps.filter((p) => !add.includes(p))), reduced ? HIGHLIGHT_MS : Math.max(PULSE_MS, HIGHLIGHT_MS));
    return () => clearTimeout(t);
  }, [graph.pulses, graph.activity, reduced]);
  return pulses;
}

/** Nodes that left the graph after someone closed or stopped them on purpose: kept muted for a moment, then gone. */
function useLeaving(graph: Graph, scope: string) {
  const last = useRef(new Map<string, GraphNode>());
  const lastScope = useRef(scope);
  const [leaving, setLeaving] = useState<{ node: GraphNode; until: number }[]>([]);
  useEffect(() => {
    const now = new Map(graph.nodes.map((n) => [n.id, n]));
    // A filter change is not an ending: nothing lingers.
    if (lastScope.current !== scope) {
      lastScope.current = scope;
      last.current = now;
      setLeaving([]);
      return;
    }
    const gone = [...last.current.values()].filter((n) => !now.has(n.id) && !isSource(n.id) && n.ended);
    last.current = now;
    if (gone.length === 0) return;
    const until = Date.now() + LEAVE_MS;
    setLeaving((l) => [...l.filter((x) => !now.has(x.node.id)), ...gone.map((node) => ({ node, until }))]);
    const t = setTimeout(() => setLeaving((l) => l.filter((x) => x.until > Date.now())), LEAVE_MS + 20);
    return () => clearTimeout(t);
  }, [graph.nodes, scope]);
  return useMemo(() => {
    const now = new Set(graph.nodes.map((n) => n.id));
    return leaving.filter((l) => !now.has(l.node.id));
  }, [leaving, graph.nodes]);
}

function useMediaQuery(q: string): boolean {
  const get = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(q).matches : false);
  const [v, setV] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const m = window.matchMedia(q);
    const on = () => setV(m.matches);
    m.addEventListener?.("change", on);
    return () => m.removeEventListener?.("change", on);
  }, [q]);
  return v;
}

/** A daemon without screen reads sends raw output: drop its escape sequences and carriage returns. */
function stripEscapes(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\r/g, "");
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}
