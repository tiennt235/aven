import { ChevronRight, ListTree, Maximize, Minus, Plus } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { AgentStatus, type Project } from "@aven/protocol";
import { IconButton } from "../primitives/IconButton.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import { Icon, ICON } from "../icons.js";
import { KindIcon } from "../kinds/kindIcons.js";
import { age, worktreeBranch, worktreeLabel } from "../model.js";
import type { StoreState } from "../store.js";
import { useSeenAgents, worktreeLead } from "../worktreeActivity.js";
import { WorktreeLeadMark } from "../WorktreeLeadMark.js";
import { stateWords, type GraphNode } from "./model.js";
import { CARD_HEAD, GAP_X, GAP_X_NARROW, ITEM_H, ITEM_H_NARROW, cardHeight, cardLayout, linkBranch, linkPath, type Point, type Rect } from "./layout.js";
import { cardCounts, buildWorktreeGraph, type Card, type Link, type LinkMessage } from "./worktreeGraph.js";
import { useGraphPrefs } from "./viewMode.js";
import "./graph.css";

const REDUCED = "(prefers-reduced-motion: reduce)";
const MIN_K = 0.3;
const MAX_K = 2;
const FIT_PAD = 32;
/** Fit to view (the button, 0) shrinks to this at most; the opening view is always at 100%. */
const FIT_MIN_K = 0.5;
/** The opening view shrinks to fit only this far; below it, it opens at 100% from the top left. */
const OPEN_MIN_K = 0.85;
/** A message's dot travels this long; the link and the message stay marked this long. */
const PULSE_MS = 900;
const HIGHLIGHT_MS = 1200;
/** Messages written along a link: the newest ones. */
const SHOWN_MESSAGES = 2;
/** A new card grows in this long. */
const GROW_MS = 300;

interface View {
  x: number;
  y: number;
  k: number;
}

export interface ProjectGraphProps {
  state: StoreState;
  project: Project;
  /** Where the view choices are kept: `<machine>/<project id>`. */
  prefsKey: string;
  narrow: boolean;
  /** A worktree's card was chosen: its view. */
  onOpenWorktree: (worktreeId: string) => void;
  /** An agent or terminal was chosen: its terminal, in its worktree. */
  onOpenSession: (worktreeId: string, sessionId: string) => void;
}

/** One thing that takes focus in the drawing: a card's header or one of its rows. */
type Stop = { card: string; node?: string };
const stopKey = (s: Stop) => (s.node ? `${s.card}|${s.node}` : s.card);

/**
 * The project graph (DESIGN.md, Project graph): the project's worktrees as
 * cards, each listing its agents and terminals (open or closed per card),
 * and between them the workers coordinators started, with each worker's task,
 * state and latest messages along its link; a dot travels a link when a
 * message is sent. The same from anywhere in the project.
 */
export function ProjectGraph({ state, project, prefsKey, narrow, onOpenWorktree, onOpenSession }: ProjectGraphProps) {
  const reduced = useMediaQuery(REDUCED);
  const [prefs, setPrefs] = useGraphPrefs(prefsKey);
  // Phones open on the list (the drawing needs panning to see who waits on whom) until the user picks.
  const listOn = prefs.list ?? narrow;
  const itemH = narrow ? ITEM_H_NARROW : ITEM_H;
  const seen = useSeenAgents();
  const graph = useMemo(() => buildWorktreeGraph(state, project.id), [state, project.id]);
  const closed = useMemo(() => new Set(prefs.closed), [prefs.closed]);
  const isOpen = useCallback((c: Card) => !closed.has(c.worktree.id), [closed]);
  const toggle = (wt: string) => setPrefs({ closed: closed.has(wt) ? prefs.closed.filter((x) => x !== wt) : [...prefs.closed, wt] });
  const placed = useMemo(
    () =>
      cardLayout(
        graph.cards.map((c) => ({ id: c.worktree.id, depth: c.depth, ...(c.parent ? { parent: c.parent } : {}), h: cardHeight(c.items.length, isOpen(c), itemH) })),
        narrow ? GAP_X_NARROW : GAP_X,
      ),
    [graph.cards, isOpen, narrow, itemH],
  );
  const cardOf = useMemo(() => new Map(graph.cards.map((c) => [c.worktree.id, c])), [graph.cards]);
  const name = (wt: string) => {
    const w = state.worktrees.get(wt);
    return w ? worktreeLabel(w, project.name) : "";
  };

  /** Where a link leaves (the coordinator's row while its card is open, else the card's header) and arrives. */
  const ends = (l: Link): { a: Point; b: Point } | null => {
    const from = placed.cards.get(l.from);
    const to = placed.cards.get(l.to);
    const fc = cardOf.get(l.from);
    if (!from || !to || !fc) return null;
    let ay = from.y + CARD_HEAD / 2;
    const i = l.fromNode && isOpen(fc) ? fc.items.findIndex((it) => it.node.id === l.fromNode) : -1;
    if (i >= 0) ay = from.y + CARD_HEAD + i * itemH + itemH / 2;
    return { a: { x: from.x + from.w, y: ay }, b: { x: to.x, y: to.y + CARD_HEAD / 2 } };
  };

  // --- pan and zoom ---
  const canvas = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const userMoved = useRef(false);
  const waiting = graph.cards.filter((c) => c.agents.some((a) => a.status === AgentStatus.NEEDS_INPUT));
  const firstNeed = waiting[0]?.worktree.id;
  /**
   * The opening view, at 100% so text keeps the type scale: the graph centred
   * when it fits, else from its top left; on a phone, the card that needs you
   * (else the first) at the left edge.
   */
  const homeView = useCallback((): View | null => {
    const el = canvas.current;
    if (!el) return null;
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    const b = placed.bounds;
    if (cw === 0 || ch === 0 || b.w === 0) return null;
    if (narrow) {
      const r = placed.cards.get(firstNeed ?? graph.cards[0]?.worktree.id ?? "");
      if (r) return { k: 1, x: 16 - r.x, y: 16 - Math.max(0, r.y - 8) };
    }
    // A graph a little too big opens shrunk to fit (down to 85%), so nothing is cut at the edge; a bigger one at 100%.
    const fitK = Math.min(1, (cw - 2 * FIT_PAD) / b.w, (ch - 2 * FIT_PAD) / b.h);
    const k = fitK >= OPEN_MIN_K ? fitK : 1;
    const x = b.w * k <= cw - 2 * FIT_PAD ? (cw - b.w * k) / 2 : FIT_PAD;
    const y = b.h * k <= ch - 2 * FIT_PAD ? Math.min((ch - b.h * k) / 2, 72) : FIT_PAD;
    return { k, x, y };
  }, [placed, narrow, firstNeed, graph.cards]);
  const home = useCallback(() => {
    const v = homeView();
    if (v) setView((o) => (Math.abs(o.x - v.x) < 0.5 && Math.abs(o.y - v.y) < 0.5 && Math.abs(o.k - v.k) < 1e-3 ? o : v));
  }, [homeView]);
  const fit = useCallback(() => {
    const el = canvas.current;
    if (!el) return;
    userMoved.current = true;
    const b = placed.bounds;
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    if (cw === 0 || ch === 0 || b.w === 0) return;
    const k = clamp(Math.min(1, (cw - 2 * FIT_PAD) / b.w, (ch - 2 * FIT_PAD) / b.h), FIT_MIN_K, MAX_K);
    setView({ k, x: Math.max(FIT_PAD, (cw - b.w * k) / 2), y: Math.max(FIT_PAD, (ch - b.h * k) / 2) });
  }, [placed.bounds]);
  // Until the user moves it, the view keeps to its opening frame (also when the window or the graph changes size).
  useLayoutEffect(() => {
    if (!userMoved.current) home();
  }, [home, listOn]);
  useEffect(() => {
    const el = canvas.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!userMoved.current) home();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [home, listOn]);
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
  }, [zoomAt, panBy, listOn]);
  // Drag the background to pan; two fingers pinch.
  const pointers = useRef(new Map<number, Point>());
  const pinch = useRef<{ d: number } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest(".pg-card, .pg-legend, button")) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()] as [Point, Point];
      pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y) };
    }
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const next = { x: e.clientX, y: e.clientY };
    pointers.current.set(e.pointerId, next);
    if (pointers.current.size === 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()] as [Point, Point];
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

  // --- live: a dot along a link per new message; new cards grow in ---
  const pulses = usePulses(graph.pulses, reduced);
  const pulseLinks = new Set(pulses.map((p) => p.link));
  const freshMessages = new Set(pulses.map((p) => p.id));
  const cardEls = useRef(new Map<string, HTMLDivElement>());
  /** Each card's coordinator card when last drawn ("" for none), to tell a new worker from a card that only moved. */
  const knownCards = useRef<Map<string, string> | null>(null);
  /** Links drawn before: a new one fades in as its card lands. */
  const knownLinks = useRef<Set<string> | null>(null);
  const newLinks = knownLinks.current ? new Set(graph.links.filter((l) => !knownLinks.current!.has(l.id)).map((l) => l.id)) : new Set<string>();
  useLayoutEffect(() => {
    knownLinks.current = new Set([...(knownLinks.current ?? []), ...graph.links.map((l) => l.id)]);
    const prev = knownCards.current;
    knownCards.current = new Map(graph.cards.map((c) => [c.worktree.id, c.parent ?? ""]));
    if (!prev || reduced) return;
    for (const c of graph.cards) {
      const id = c.worktree.id;
      const before = prev.get(id);
      // New, or a worktree that just became a worker's (its dispatch arrived after it): it grows out of its coordinator's card.
      const grows = before === undefined || (before === "" && c.parent);
      if (!grows) continue;
      const el = cardEls.current.get(id);
      const r = placed.cards.get(id);
      const p = c.parent ? placed.cards.get(c.parent) : undefined;
      if (!el || !r || typeof el.animate !== "function") continue;
      const dx = p ? p.x + p.w - r.x - r.w / 2 : 0;
      const dy = p ? p.y - r.y : 0;
      // The grow is the move: no slide from where it was drawn before.
      el.style.transition = "none";
      el.getBoundingClientRect();
      const anim = el.animate([{ transform: `translate(${dx}px, ${dy}px) scale(0.85)`, opacity: 0 }, { transform: "none", opacity: 1 }], { duration: GROW_MS, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
      anim.onfinish = anim.oncancel = () => {
        el.style.transition = "";
      };
    }
  }, [graph.cards, graph.links, placed.cards, reduced]);

  // --- keyboard: one Tab stop for the cards, arrows like the sidebar's tree ---
  const stops = useMemo(() => graph.cards.flatMap((c) => [{ card: c.worktree.id } as Stop, ...(isOpen(c) ? c.items.map((i) => ({ card: c.worktree.id, node: i.node.id })) : [])]), [graph.cards, isOpen]);
  const [focusKey, setFocusKey] = useState<string | undefined>(undefined);
  const firstStop = stops.find((s) => s.card === firstNeed && !s.node) ?? stops[0];
  const tabStop = focusKey && stops.some((s) => stopKey(s) === focusKey) ? focusKey : firstStop && stopKey(firstStop);
  const stopEls = useRef(new Map<string, HTMLButtonElement>());
  const keepInView = (k: string) => {
    const s = stops.find((x) => stopKey(x) === k);
    const r = s && placed.cards.get(s.card);
    const el = canvas.current;
    if (!s || !r || !el) return;
    const c = cardOf.get(s.card)!;
    const i = s.node ? c.items.findIndex((it) => it.node.id === s.node) : -1;
    const top = i >= 0 ? r.y + CARD_HEAD + i * itemH : r.y;
    const h = i >= 0 ? itemH : CARD_HEAD;
    const v = viewRef.current;
    const sx = r.x * v.k + v.x;
    const sy = top * v.k + v.y;
    let dx = 0;
    let dy = 0;
    if (sx < 16) dx = 16 - sx;
    else if (sx + r.w * v.k > el.clientWidth - 16) dx = el.clientWidth - 16 - (sx + r.w * v.k);
    if (sy < 16) dy = 16 - sy;
    else if (sy + h * v.k > el.clientHeight - 16) dy = el.clientHeight - 16 - (sy + h * v.k);
    if (dx || dy) panBy(dx, dy);
  };
  const focusStop = (k: string | undefined) => {
    if (!k) return;
    setFocusKey(k);
    stopEls.current.get(k)?.focus({ preventScroll: true });
    keepInView(k);
  };
  const workersOf = (wt: string) => graph.cards.filter((c) => c.parent === wt);
  const onStopKey = (e: ReactKeyboardEvent<HTMLButtonElement>, s: Stop) => {
    const i = stops.findIndex((x) => stopKey(x) === stopKey(s));
    const c = cardOf.get(s.card)!;
    const open = isOpen(c) && c.items.length > 0;
    const go = (k: string | undefined) => (e.preventDefault(), focusStop(k));
    switch (e.key) {
      case "ArrowDown":
        return go(stops[i + 1] && stopKey(stops[i + 1]!));
      case "ArrowUp":
        return go(stops[i - 1] && stopKey(stops[i - 1]!));
      case "Home":
        return go(stops[0] && stopKey(stops[0]));
      case "End":
        return go(stops.at(-1) && stopKey(stops.at(-1)!));
      case "ArrowRight":
        if (s.node) return;
        e.preventDefault();
        if (!open && c.items.length > 0) return toggle(c.worktree.id);
        return focusStop(workersOf(c.worktree.id)[0]?.worktree.id);
      case "ArrowLeft":
        e.preventDefault();
        if (s.node) return focusStop(s.card);
        if (open) return toggle(c.worktree.id);
        return focusStop(c.parent);
    }
  };
  // Closing a card with a row focused: focus its header.
  useEffect(() => {
    if (focusKey && !stops.some((s) => stopKey(s) === focusKey) && canvas.current?.contains(document.activeElement)) {
      const card = focusKey.split("|")[0]!;
      if (stops.some((s) => s.card === card && !s.node)) focusStop(card);
    }
  });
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
    }
  };

  const live = graph.cards.reduce((n, c) => n + c.items.filter((i) => !i.node.ended).length, 0);
  const workerCount = graph.links.filter((l) => l.running).length;
  const summary = `${project.name}: ${graph.cards.length} ${graph.cards.length === 1 ? "worktree" : "worktrees"}, ${live} open${workerCount ? `, ${workerCount} ${workerCount === 1 ? "worker" : "workers"} at work` : ""}${waiting.length ? `, ${waiting.length} ${waiting.length === 1 ? "needs" : "need"} input` : ""}.`;
  const itemName = (n: GraphNode, c: Card) => [n.title, n.kindName, stateWords(n), `in ${name(c.worktree.id)}`, n.lastMessage].filter(Boolean).join(", ");
  const cardName = (c: Card) => {
    const lead = worktreeLead(c.agents, seen);
    const up = graph.links.find((l) => l.to === c.worktree.id);
    const down = graph.links.filter((l) => l.from === c.worktree.id).length;
    return [
      name(c.worktree.id),
      lead?.label,
      cardCounts(c),
      up ? `worker of ${name(up.from)}: ${up.dispatch.taskTitle}, ${up.stateText}` : "",
      down ? `${down} ${down === 1 ? "worker" : "workers"}` : "",
      c.items.length ? (isOpen(c) ? "open" : "closed, Right arrow opens it") : "",
    ]
      .filter(Boolean)
      .join(", ");
  };

  return (
    <section className={`pg ${narrow ? "narrow" : ""}`} aria-label="Project graph">
      <div className="pg-bar">
        <h1 className="pg-title ellipsis" title={summary}>
          <span className="visually-hidden">Graph of </span>
          {project.name}
        </h1>
        <span className="pg-scope-counts ellipsis" aria-hidden>
          {graph.cards.length} {graph.cards.length === 1 ? "worktree" : "worktrees"} · {live} open
          {waiting.length ? <span className="pg-waiting"> · {waiting.length} {waiting.length === 1 ? "needs" : "need"} input</span> : null}
        </span>
        <span className="grow" />
        {listOn ? null : (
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
        <IconButton icon={ListTree} label="List view" aria-pressed={listOn} onClick={() => setPrefs({ list: !listOn })} />
      </div>

      <div className="pg-body">
        {listOn ? (
          <GraphList graph={graph} leadOf={(c) => worktreeLead(c.agents, seen)} isOpen={isOpen} toggle={toggle} name={name} itemName={itemName} cardName={cardName} onOpenWorktree={onOpenWorktree} onOpenSession={onOpenSession} />
        ) : (
          <div
            className="pg-canvas"
            ref={canvas}
            tabIndex={0}
            role="group"
            aria-roledescription="graph"
            aria-label={`${summary} Arrow keys pan; Tab moves into the worktrees; the list view has the same in text.`}
            onKeyDown={onCanvasKey}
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
              if (!(e.target as HTMLElement).closest(".pg-card")) fit();
            }}
          >
            <div className="pg-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
              <svg className="pg-edges" width={placed.bounds.w + 64} height={placed.bounds.h + 64} aria-hidden>
                <defs>
                  <marker id="pg-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M1,1 L7,4 L1,7" className="pg-arrow" />
                  </marker>
                  <marker id="pg-arrow-on" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M1,1 L7,4 L1,7" className="pg-arrow on" />
                  </marker>
                </defs>
                {graph.links.map((l) => {
                  const e = ends(l);
                  if (!e) return null;
                  const on = pulseLinks.has(l.id);
                  return (
                    <path
                      key={l.id}
                      d={linkPath(e.a, e.b)}
                      className={`pg-edge coordinates ${l.running ? "" : "muted"} ${on ? "on" : ""} ${newLinks.has(l.id) ? "arriving" : ""}`}
                      markerEnd={on ? "url(#pg-arrow-on)" : "url(#pg-arrow)"}
                    />
                  );
                })}
              </svg>
              {reduced
                ? null
                : pulses.map((p) => {
                    const l = graph.links.find((x) => x.id === p.link);
                    const e = l && ends(l);
                    if (!e) return null;
                    return <span key={p.key} className={`pg-pulse-dot ${p.reverse ? "reverse" : ""}`} style={{ offsetPath: `path("${linkPath(e.a, e.b)}")` }} aria-hidden />;
                  })}
              {graph.links.map((l) => {
                const e = ends(l);
                if (!e) return null;
                return <LinkWords key={`w:${l.id}`} link={l} at={linkBranch(e.a, e.b)} fresh={freshMessages} arriving={newLinks.has(l.id)} />;
              })}
              {graph.cards.map((c) => {
                const r = placed.cards.get(c.worktree.id);
                if (!r) return null;
                return (
                  <CardView
                    key={c.worktree.id}
                    itemH={itemH}
                    card={c}
                    rect={r}
                    open={isOpen(c)}
                    label={name(c.worktree.id)}
                    lead={worktreeLead(c.agents, seen)}
                    accessibleName={cardName(c)}
                    itemName={(n) => itemName(n, c)}
                    hit={graph.links.some((l) => pulseLinks.has(l.id) && (pulses.find((p) => p.link === l.id)?.reverse ? l.from : l.to) === c.worktree.id)}
                    tabStop={tabStop}
                    cardRef={(el) => void (el ? cardEls.current.set(c.worktree.id, el) : cardEls.current.delete(c.worktree.id))}
                    stopRef={(k, el) => void (el ? stopEls.current.set(k, el) : stopEls.current.delete(k))}
                    onFocusStop={setFocusKey}
                    onKey={onStopKey}
                    onToggle={() => toggle(c.worktree.id)}
                    onOpenWorktree={() => onOpenWorktree(c.worktree.id)}
                    onOpenItem={(n) => n.sessionId && onOpenSession(c.worktree.id, n.sessionId)}
                  />
                );
              })}
            </div>
            {graph.cards.length === 0 ? <p className="pg-empty">This project has no worktrees on this machine.</p> : null}
            {graph.links.length > 0 ? <Legend narrow={narrow} /> : null}
          </div>
        )}
      </div>
      <div className="visually-hidden" role="status" aria-live="polite">
        {pulses.at(-1)?.text ?? ""}
      </div>
    </section>
  );
}

/** A worktree: its header (the lead mark, name, counts) opens its view; its rows open their terminals there. */
function CardView({
  itemH,
  card,
  rect,
  open,
  label,
  lead,
  accessibleName,
  itemName,
  hit,
  tabStop,
  cardRef,
  stopRef,
  onFocusStop,
  onKey,
  onToggle,
  onOpenWorktree,
  onOpenItem,
}: {
  itemH: number;
  card: Card;
  rect: Rect;
  open: boolean;
  label: string;
  lead: ReturnType<typeof worktreeLead>;
  accessibleName: string;
  itemName: (n: GraphNode) => string;
  hit: boolean;
  tabStop: string | undefined;
  cardRef: (el: HTMLDivElement | null) => void;
  stopRef: (key: string, el: HTMLButtonElement | null) => void;
  onFocusStop: (key: string) => void;
  onKey: (e: ReactKeyboardEvent<HTMLButtonElement>, s: Stop) => void;
  onToggle: () => void;
  onOpenWorktree: () => void;
  onOpenItem: (n: GraphNode) => void;
}) {
  const wt = card.worktree.id;
  const needs = card.agents.some((a) => a.status === AgentStatus.NEEDS_INPUT);
  const showItems = open && card.items.length > 0;
  return (
    <div
      ref={cardRef}
      className={`pg-card ${needs ? "needs" : ""} ${hit ? "hit" : ""} ${card.depth > 0 ? "worker" : ""}`}
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
      role="group"
      aria-label={label}
    >
      <div className="pg-card-head">
        <button
          type="button"
          ref={(el) => stopRef(wt, el)}
          className="pg-card-open"
          tabIndex={tabStop === wt ? 0 : -1}
          aria-label={accessibleName}
          title={`${worktreeBranch(card.worktree)}\nOpen ${label}`}
          onFocus={() => onFocusStop(wt)}
          onClick={onOpenWorktree}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") return;
            onKey(e, { card: wt });
          }}
        >
          <WorktreeLeadMark lead={lead} isMain={card.worktree.isMain} />
          <span className="pg-card-text">
            <span className="pg-card-name mono ellipsis">{label}</span>
            <span className="pg-card-counts ellipsis">{cardCounts(card)}</span>
          </span>
        </button>
        {card.items.length > 0 ? (
          <IconButton
            icon={ChevronRight}
            iconSize={ICON.sm}
            className={`pg-card-caret ${open ? "open" : ""}`}
            label={open ? `Hide what runs in ${label}` : `Show what runs in ${label}`}
            aria-expanded={open}
            tabIndex={-1}
            onClick={onToggle}
          />
        ) : null}
      </div>
      {showItems ? (
        <ul className="pg-items" role="list">
          {card.items.map(({ node: n, depth }) => {
            const k = `${wt}|${n.id}`;
            return (
              <li key={n.id}>
                <button
                  type="button"
                  ref={(el) => stopRef(k, el)}
                  className={`pg-item state-${n.state} ${n.ended ? "ended" : ""}`}
                  style={{ paddingLeft: 10 + depth * 16, height: itemH }}
                  tabIndex={tabStop === k ? 0 : -1}
                  aria-label={itemName(n)}
                  title={[n.title, n.lastMessage].filter(Boolean).join("\n")}
                  aria-disabled={!n.sessionId || undefined}
                  onFocus={() => onFocusStop(k)}
                  onClick={() => onOpenItem(n)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") return;
                    onKey(e, { card: wt, node: n.id });
                  }}
                >
                  {depth > 0 ? <span className="pg-item-elbow" style={{ left: depth * 16 + 2 }} aria-hidden /> : null}
                  <span className="pg-item-mark" aria-hidden>
                    <KindIcon kind={n.mark} size={ICON.sm} />
                  </span>
                  <span className="pg-item-title ellipsis">{n.title}</span>
                  <span className="pg-item-state">
                    <ItemMark node={n} />
                    <span className="pg-item-words">{shownWords(n)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

/** A row's state in words, except a terminal that runs: that is the usual case, and repeating it drowns the states that matter. */
function shownWords(n: GraphNode): string {
  return n.kind === "terminal" && n.state === "running" ? "" : stateWords(n);
}

/** The app's own status mark (DESIGN.md Agent status); terminals show one only when they failed. Cross-fades on change (keyed by status). */
function ItemMark({ node }: { node: GraphNode }) {
  const status = node.status ?? (node.failed ? AgentStatus.ERROR : undefined);
  if (status === undefined) return null;
  return (
    <span key={status} className="pg-mark-fade">
      <StatusMark status={status} small decorative />
    </span>
  );
}

/** A worker's task and state above its link's branch, its latest messages under it. */
function LinkWords({ link, at, fresh, arriving }: { link: Link; at: { x: number; y: number; w: number }; fresh: ReadonlySet<string>; arriving: boolean }) {
  const shown = link.messages.slice(0, SHOWN_MESSAGES);
  // A question nothing answered since: the coordinator owes a reply.
  const open = link.messages[0]?.kind === "question" ? link.messages[0].id : undefined;
  return (
    <div className={`pg-link ${link.running ? "" : "ended"} ${arriving ? "arriving" : ""}`} style={{ left: at.x, top: at.y, width: at.w }} aria-hidden>
      <span className="pg-link-task">
        <span className="ellipsis">{link.dispatch.taskTitle}</span>
        {link.running ? null : <span className={`pg-link-state ${link.failed ? "failed" : ""}`}>· {link.stateText}</span>}
      </span>
      {shown.length > 0 ? (
        <ol className="pg-link-msgs">
          {shown.map((m) => (
            <MessageLine key={m.id} m={m} open={m.id === open} fresh={fresh.has(m.id)} />
          ))}
        </ol>
      ) : null}
    </div>
  );
}

function MessageLine({ m, open, fresh }: { m: LinkMessage; open: boolean; fresh: boolean }) {
  return (
    <li className={`pg-msg ${m.kind} ${open ? "open" : ""} ${fresh ? "fresh" : ""}`} title={`${m.fromWorker ? "Worker" : "Coordinator"} ${m.verb}${m.subject ? `: ${m.subject}` : ""} · ${new Date(m.at).toLocaleString()}`}>
      <span className="pg-msg-verb">{m.verb}</span>
      <span className="pg-msg-subject ellipsis">{m.subject}</span>
      <time className="pg-msg-age">{age(BigInt(m.at))}</time>
    </li>
  );
}

function Legend({ narrow }: { narrow: boolean }) {
  const [open, setOpen] = useState(!narrow);
  return (
    <div className={`pg-legend ${open ? "open" : ""}`}>
      {narrow ? (
        <button type="button" className="btn small pg-legend-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          Key
        </button>
      ) : null}
      {open ? (
        <ul aria-label="Key">
          <li>
            <svg width="32" height="10" aria-hidden>
              <path d="M2,5 L30,5" className="pg-edge coordinates" markerEnd="url(#pg-arrow)" />
            </svg>
            worker at work
          </li>
          <li>
            <svg width="32" height="10" aria-hidden>
              <path d="M2,5 L30,5" className="pg-edge coordinates muted" markerEnd="url(#pg-arrow)" />
            </svg>
            worker finished
          </li>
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

/** The list alternative: an aria tree, the worktrees in sidebar order with what runs in each. */
function GraphList({
  graph,
  leadOf,
  isOpen,
  toggle,
  name,
  itemName,
  cardName,
  onOpenWorktree,
  onOpenSession,
}: {
  graph: ReturnType<typeof buildWorktreeGraph>;
  leadOf: (c: Card) => ReturnType<typeof worktreeLead>;
  isOpen: (c: Card) => boolean;
  toggle: (wt: string) => void;
  name: (wt: string) => string;
  itemName: (n: GraphNode, c: Card) => string;
  cardName: (c: Card) => string;
  onOpenWorktree: (wt: string) => void;
  onOpenSession: (wt: string, sessionId: string) => void;
}) {
  const rows = graph.cards.flatMap((c) => [{ card: c } as { card: Card; node?: GraphNode; depth?: number }, ...(isOpen(c) ? c.items.map((i) => ({ card: c, node: i.node, depth: i.depth })) : [])]);
  const key = (r: { card: Card; node?: GraphNode }) => (r.node ? `${r.card.worktree.id}|${r.node.id}` : r.card.worktree.id);
  const level = (r: { card: Card; node?: GraphNode; depth?: number }) => r.card.depth + 1 + (r.node ? 1 + (r.depth ?? 0) : 0);
  // The tree is flat in the DOM (aria-level): each row's place among its siblings, for screen readers.
  const pos = new Map<string, { n: number; of: number }>();
  {
    const parentAt: string[] = [];
    const groups = new Map<string, string[]>();
    for (const r of rows) {
      const l = level(r);
      parentAt[l] = key(r);
      parentAt.length = l + 1;
      const g = `${l}|${parentAt[l - 1] ?? ""}`;
      groups.set(g, [...(groups.get(g) ?? []), key(r)]);
    }
    for (const list of groups.values()) list.forEach((k, i) => pos.set(k, { n: i + 1, of: list.length }));
  }
  const [active, setActive] = useState<string | undefined>(undefined);
  const current = active && rows.some((r) => key(r) === active) ? active : rows[0] && key(rows[0]);
  const refs = useRef(new Map<string, HTMLLIElement>());
  const move = (k: string | undefined) => {
    if (!k) return;
    setActive(k);
    refs.current.get(k)?.focus();
  };
  const onKey = (e: ReactKeyboardEvent<HTMLLIElement>, i: number) => {
    const r = rows[i]!;
    const open = isOpen(r.card) && r.card.items.length > 0;
    const keys: Record<string, () => void> = {
      ArrowDown: () => move(rows[i + 1] && key(rows[i + 1]!)),
      ArrowUp: () => move(rows[i - 1] && key(rows[i - 1]!)),
      Home: () => move(rows[0] && key(rows[0])),
      End: () => move(rows.at(-1) && key(rows.at(-1)!)),
      ArrowRight: () => (!r.node && r.card.items.length > 0 ? (open ? move(rows[i + 1] && key(rows[i + 1]!)) : toggle(r.card.worktree.id)) : undefined),
      ArrowLeft: () => (r.node ? move(r.card.worktree.id) : open ? toggle(r.card.worktree.id) : move(r.card.parent)),
      Enter: () => (r.node ? r.node.sessionId && onOpenSession(r.card.worktree.id, r.node.sessionId) : onOpenWorktree(r.card.worktree.id)),
    };
    const fn = keys[e.key];
    if (fn) {
      e.preventDefault();
      fn();
    }
  };
  return (
    <div className="pg-list">
      <ul role="tree" aria-label="Worktrees of the project, with what runs in them">
        {rows.map((r, i) => {
          const k = key(r);
          const c = r.card;
          const up = !r.node ? graph.links.find((l) => l.to === c.worktree.id) : undefined;
          const last = up?.messages[0];
          return (
            <li
              key={k}
              ref={(el) => void (el ? refs.current.set(k, el) : refs.current.delete(k))}
              role="treeitem"
              aria-level={level(r)}
              aria-setsize={pos.get(k)?.of}
              aria-posinset={pos.get(k)?.n}
              aria-expanded={!r.node && c.items.length > 0 ? isOpen(c) : undefined}
              aria-selected={current === k}
              aria-label={r.node ? itemName(r.node, c) : cardName(c)}
              tabIndex={current === k ? 0 : -1}
              className={`pg-list-row ${r.node ? "item" : "wt"} ${r.node?.ended ? "ended" : ""}`}
              style={{ paddingLeft: 8 + c.depth * 20 + (r.node ? 22 + (r.depth ?? 0) * 16 : 0) }}
              onClick={() => (setActive(k), r.node ? r.node.sessionId && onOpenSession(c.worktree.id, r.node.sessionId) : onOpenWorktree(c.worktree.id))}
              onKeyDown={(e) => onKey(e, i)}
            >
              {r.node ? (
                <>
                  <span className="pg-item-mark" aria-hidden>
                    <KindIcon kind={r.node.mark} size={ICON.sm} />
                  </span>
                  <span className="pg-list-title ellipsis">{r.node.title}</span>
                  <span className={`pg-list-state state-${r.node.state}`}>
                    <ItemMark node={r.node} />
                    {shownWords(r.node)}
                  </span>
                </>
              ) : (
                <>
                  {c.items.length > 0 ? (
                    <span className={`caret ${isOpen(c) ? "open" : ""}`} aria-hidden>
                      <Icon icon={ChevronRight} size={ICON.sm} />
                    </span>
                  ) : (
                    <span className="caret" aria-hidden />
                  )}
                  <WorktreeLeadMark lead={leadOf(c)} isMain={c.worktree.isMain} />
                  <span className="pg-list-title mono ellipsis">{name(c.worktree.id)}</span>
                  <span className="pg-list-rel muted ellipsis">
                    {up ? `Worker of ${name(up.from)}: ${up.dispatch.taskTitle} · ${last?.kind === "done" ? "" : `${up.stateText}${last ? " · " : ""}`}${last ? `${last.verb}: ${last.subject}` : ""}` : cardCounts(c)}
                  </span>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {rows.length === 0 ? <p className="quiet">This project has no worktrees on this machine.</p> : null}
    </div>
  );
}

/** Messages sent since the graph opened, each travelling its link for a moment. */
function usePulses(all: ReadonlyMap<string, { link: string; reverse: boolean; text: string }>, reduced: boolean) {
  const seen = useRef<Set<string> | null>(null);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [pulses, setPulses] = useState<{ key: string; id: string; link: string; reverse: boolean; text: string }[]>([]);
  useEffect(() => {
    const ids = [...all.keys()];
    if (!seen.current) {
      seen.current = new Set(ids);
      return;
    }
    const fresh = ids.filter((id) => !seen.current!.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) seen.current.add(id);
    const add = fresh.map((id) => ({ key: `${id}:${Date.now()}`, id, ...all.get(id)! }));
    setPulses((ps) => [...ps, ...add]);
    // Its own timer: the graph rebuilds on every store change, which must not cancel the pulse's end.
    const t = setTimeout(() => {
      timers.current.delete(t);
      setPulses((ps) => ps.filter((p) => !add.includes(p)));
    }, reduced ? HIGHLIGHT_MS : Math.max(PULSE_MS, HIGHLIGHT_MS));
    timers.current.add(t);
  }, [all, reduced]);
  useEffect(() => {
    const set = timers.current;
    return () => set.forEach(clearTimeout);
  }, []);
  return pulses;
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

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

