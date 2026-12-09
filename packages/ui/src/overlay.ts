import { useLayoutEffect, type RefObject } from "react";
import type { ViewBounds } from "./browserHost.js";

/**
 * Menus, dialogs, toasts and other floating UI register here. A native web
 * view (Electron WebContentsView) draws above the whole page, so the
 * browser pane hides it while any registered element overlaps it.
 */
const elements = new Set<HTMLElement>();
const subs = new Set<() => void>();
const notify = () => subs.forEach((cb) => cb());

export function onOverlaysChange(cb: () => void): () => void {
  subs.add(cb);
  return () => subs.delete(cb);
}

/** Registers ref's element as floating UI while active. */
export function useOverlay(ref: RefObject<HTMLElement | null>, active = true): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    elements.add(el);
    notify();
    return () => {
      elements.delete(el);
      notify();
    };
  }, [ref, active]);
}

/**
 * Whether any floating UI covers part of b. Floating UI that holds self
 * (the instant window around its own web view) does not count.
 */
export function overlapsOverlay(b: ViewBounds, self?: Element | null): boolean {
  for (const el of elements) {
    if (!el.isConnected || (self && el.contains(self))) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    if (r.left < b.x + b.width && r.right > b.x && r.top < b.y + b.height && r.bottom > b.y) return true;
  }
  return false;
}
