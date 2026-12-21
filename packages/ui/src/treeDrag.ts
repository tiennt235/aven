import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import type { Drop } from "./sidebarOrder.js";

/**
 * Dragging a project or worktree row of the sidebar tree to reorder it (DESIGN.md, "Navigation (sidebar)",
 * Reordering). Pointer events, like dragging a tab (layout/SplitView.tsx): a mouse press becomes a drag
 * after DRAG_PX of movement, so a click stays a click; a touch becomes one after a LONG_PRESS_MS hold
 * (moving sooner scrolls the list). While dragging: a ghost follows the pointer, resolve() names the drop
 * (the caller draws its line), the list scrolls near its edges, Escape cancels. Releasing commits.
 */

export const DRAG_PX = 4;
export const LONG_PRESS_MS = 400;
/** How far a finger may wander during the hold. */
const TOUCH_SLOP = 8;
/** Distance from the scroller's edge where the list scrolls, and the fastest step per frame. */
const EDGE_PX = 32;
const MAX_STEP = 12;

export interface DragItem {
  kind: "project" | "worktree";
  id: string;
  projectId: string;
  /** The ghost's text: the row's name. */
  label: string;
}

export interface TreeDragState {
  item: DragItem;
  x: number;
  y: number;
  drop: Drop | null;
}

interface Pending {
  item: DragItem;
  el: HTMLElement;
  pointerId: number;
  touch: boolean;
  sx: number;
  sy: number;
  x: number;
  y: number;
  started: boolean;
  /** A touch drag: the finger moved after the hold (else the hold was a long-press for the row menu). */
  moved: boolean;
  /** Edge scrolling waits until the pointer was outside the edge zones once (a drag from a row by the edge does not scroll at once). */
  armed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  frame: number;
}

/** The nearest scrolling box around el: the sidebar's middle, or the rail's flyout. */
function scroller(el: HTMLElement | null): HTMLElement | null {
  return el?.closest<HTMLElement>(".sidebar-scroll, .projects-flyout") ?? null;
}

export function useTreeDrag({
  list,
  resolve,
  commit,
}: {
  list: RefObject<HTMLElement | null>;
  /** The drop at client point (x, y), or null where the item cannot go. */
  resolve: (item: DragItem, x: number, y: number) => Drop | null;
  commit: (item: DragItem, drop: Drop) => void;
}) {
  const [drag, setDrag] = useState<TreeDragState | null>(null);
  const pending = useRef<Pending | null>(null);
  const fns = useRef({ resolve, commit });
  fns.current = { resolve, commit };

  const show = (p: Pending) => setDrag({ item: p.item, x: p.x, y: p.y, drop: fns.current.resolve(p.item, p.x, p.y) });

  const handlers = useRef<{
    move: (e: PointerEvent) => void;
    up: (e: PointerEvent) => void;
    cancel: () => void;
    key: (e: KeyboardEvent) => void;
    touchmove: (e: TouchEvent) => void;
    menu: (e: MouseEvent) => void;
    begin: (p: Pending) => void;
    end: (drop: boolean) => void;
  } | null>(null);
  if (!handlers.current) {
    const begin = (p: Pending) => {
      p.started = true;
      p.el.classList.add("drag-source");
      try {
        p.el.setPointerCapture?.(p.pointerId);
      } catch {
        // Capture is a nicety: the window listeners see the moves anyway.
      }
      show(p);
      const tick = () => {
        const cur = pending.current;
        if (cur !== p || !p.started) return;
        const box = scroller(list.current);
        const r = box?.getBoundingClientRect();
        if (box && r && r.height > 0) {
          if (p.y >= r.top + EDGE_PX && p.y <= r.bottom - EDGE_PX) p.armed = true;
          const step = !p.armed ? 0 : p.y < r.top + EDGE_PX ? -Math.ceil(((r.top + EDGE_PX - p.y) / EDGE_PX) * MAX_STEP) : p.y > r.bottom - EDGE_PX ? Math.ceil(((p.y - (r.bottom - EDGE_PX)) / EDGE_PX) * MAX_STEP) : 0;
          if (step !== 0) {
            const before = box.scrollTop;
            box.scrollTop = before + step;
            if (box.scrollTop !== before) show(p);
          }
        }
        p.frame = requestAnimationFrame(tick);
      };
      p.frame = requestAnimationFrame(tick);
    };
    const finish = (p: Pending, drop: boolean) => {
      if (!drop) return;
      const d = fns.current.resolve(p.item, p.x, p.y);
      if (d) fns.current.commit(p.item, d);
    };
    const h = {
      begin,
      move: (e: PointerEvent) => {
        const p = pending.current;
        if (!p || e.pointerId !== p.pointerId) return;
        p.x = e.clientX;
        p.y = e.clientY;
        const far = Math.hypot(e.clientX - p.sx, e.clientY - p.sy);
        if (!p.started) {
          if (p.touch) {
            // Moving before the hold is up: the finger scrolls the list.
            if (far > TOUCH_SLOP) h.end(false);
            return;
          }
          if (far < DRAG_PX) return;
          begin(p);
          return;
        }
        if (far > TOUCH_SLOP) p.moved = true;
        e.preventDefault();
        show(p);
      },
      up: (e: PointerEvent) => {
        const p = pending.current;
        if (!p || e.pointerId !== p.pointerId) return;
        p.x = e.clientX;
        p.y = e.clientY;
        h.end(true);
      },
      cancel: () => h.end(false),
      key: (e: KeyboardEvent) => {
        if (e.key !== "Escape" || !pending.current?.started) return;
        e.preventDefault();
        e.stopPropagation();
        h.end(false);
      },
      touchmove: (e: TouchEvent) => {
        // A touch drag holds the list still under the finger.
        if (pending.current?.started && e.cancelable) e.preventDefault();
      },
      menu: (e: MouseEvent) => {
        const p = pending.current;
        if (!p?.started) return;
        if (p.touch && !p.moved) {
          // A long-press that did not move: the row menu, as before dragging existed.
          h.end(false);
          return;
        }
        e.preventDefault();
        e.stopPropagation();
      },
      end: (drop: boolean) => {
        const p = pending.current;
        pending.current = null;
        window.removeEventListener("pointermove", h.move);
        window.removeEventListener("pointerup", h.up);
        window.removeEventListener("pointercancel", h.cancel);
        window.removeEventListener("keydown", h.key, true);
        window.removeEventListener("contextmenu", h.menu, true);
        document.removeEventListener("touchmove", h.touchmove);
        if (!p) return;
        if (p.timer) clearTimeout(p.timer);
        if (!p.started) return;
        cancelAnimationFrame(p.frame);
        p.el.classList.remove("drag-source");
        try {
          p.el.releasePointerCapture?.(p.pointerId);
        } catch {
          // Already released.
        }
        setDrag(null);
        // The click that ends a drag is not a click on the row (a finger that moved gets none).
        if (p.touch && p.moved) return finish(p, drop);
        const swallow = (e: MouseEvent) => (e.stopPropagation(), e.preventDefault());
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, true), 0);
        finish(p, drop);
      },
    };
    handlers.current = h;
  }
  const h = handlers.current;
  useEffect(() => () => h.end(false), [h]);

  /** The row's onPointerDown. */
  const press = (item: DragItem) => (e: ReactPointerEvent<HTMLElement>) => {
    const touch = e.pointerType === "touch";
    if (!touch && e.button !== 0) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    h.end(false);
    const p: Pending = {
      item,
      el: e.currentTarget,
      pointerId: e.pointerId,
      touch,
      sx: e.clientX,
      sy: e.clientY,
      x: e.clientX,
      y: e.clientY,
      started: false,
      moved: false,
      armed: false,
      timer: null,
      frame: 0,
    };
    pending.current = p;
    window.addEventListener("pointermove", h.move);
    window.addEventListener("pointerup", h.up);
    window.addEventListener("pointercancel", h.cancel);
    window.addEventListener("keydown", h.key, true);
    window.addEventListener("contextmenu", h.menu, true);
    if (touch) {
      document.addEventListener("touchmove", h.touchmove, { passive: false });
      p.timer = setTimeout(() => {
        p.timer = null;
        if (pending.current !== p) return;
        navigator.vibrate?.(8);
        h.begin(p);
      }, LONG_PRESS_MS);
    }
  };

  return { drag, press };
}
