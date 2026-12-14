import { useEffect, useState } from "react";

/**
 * Where the instant-session button sits: anywhere in the window (inside the app frame, above the status bar),
 * kept per device as an offset from the window corner nearest to it. A drag leaves it where it is dropped;
 * the offset from the nearest corner keeps it at the same spot relative to that corner as the window or the
 * panels change size, and it is clamped back inside the window when the window gets smaller. Not the main
 * area's corner: with the worktree details open that floated it in the middle of the screen. The menu moves it
 * into a corner, by arrow keys, or back to the bottom right.
 */
export type Corner = "tl" | "tr" | "bl" | "br";
export interface FabPlace {
  corner: Corner;
  /** Offset from the corner's two edges (FAB_INSET: in the corner). */
  dx: number;
  dy: number;
}
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** A bar across a column (header, tab strip, footer): the button goes above or below it, never beside it. */
  bar?: boolean;
}

export const FAB_KEY = "aven.instant.fab";
export const FAB_SIZE = 46;
export const FAB_INSET = 16;
export const FAB_INSET_NARROW = 14;
/** Gap kept between the button and something it moves aside for. */
const FAB_GAP = 16;
/** Arrow keys move it this far; with Shift, FAB_STEP_BIG. */
export const FAB_STEP = 16;
export const FAB_STEP_BIG = 64;
/** Saved offsets past this are not a place (a corrupt value): the default. */
const FAB_MAX_OFFSET = 8000;
export const CORNERS: readonly { corner: Corner; label: string }[] = [
  { corner: "tl", label: "Top left" },
  { corner: "tr", label: "Top right" },
  { corner: "bl", label: "Bottom left" },
  { corner: "br", label: "Bottom right" },
];
export const DEFAULT_PLACE: FabPlace = { corner: "br", dx: FAB_INSET, dy: FAB_INSET };

/**
 * Things the button must not sit under and moves beside: native web views (they draw above the page), sheets that
 * opt in. Not the phone's details bottom sheet (`.ctx-panel[data-fab-avoid]`): the button hides while it is open
 * (instant.css).
 */
export const FAB_AVOID = ".web-view-slot, [data-fab-avoid]:not(.ctx-panel)";
/**
 * Bars it moves above or below: the page and worktree headers, the terminal tab strip and the details' tabs (top
 * corners), the sidebar's brand row and bottom tools (left corners), and in the bottom right the docked details'
 * footers: the Ports tab's link and the Changes tab's commit box (its message field and Commit button), a terminal's
 * key bar and an agent chat's dock, so the button stays in the window's corner yet never covers the panel's actions,
 * the keys or the composer.
 */
export const FAB_AVOID_BARS = ".main-header, .wt-tabbar, .ctx-head, .ctx-foot, .chg-commit, .term-keybar, .chat:not([hidden]) .chat-dock, .sidebar .brand, .sidebar-foot";

/**
 * The button's top-left in the viewport: the place's corner of area, moved aside for every rect it would sit
 * under (sideways, away from its corner's edge, when there is room in area; else up or down), then kept inside
 * area.
 */
export function fabPosition(area: Box, rects: readonly Box[], place: FabPlace, size = FAB_SIZE): { left: number; top: number } {
  const right = place.corner.endsWith("r");
  const bottom = place.corner.startsWith("b");
  let left = right ? area.right - place.dx - size : area.left + place.dx;
  let top = bottom ? area.bottom - place.dy - size : area.top + place.dy;
  for (let pass = 0; pass < 4; pass++) {
    let moved = false;
    for (const b of rects) {
      if (!(b.left < left + size && b.right > left && b.top < top + size && b.bottom > top)) continue;
      const side = right ? b.left - FAB_GAP - size : b.right + FAB_GAP;
      if (!b.bar && (right ? side >= area.left + FAB_INSET : side + size <= area.right - FAB_INSET)) left = side;
      else top = bottom ? b.top - FAB_GAP - size : b.bottom + FAB_GAP;
      moved = true;
    }
    if (!moved) break;
  }
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
  return { left: clamp(left, area.left, area.right - size), top: clamp(top, area.top, area.bottom - size) };
}

/** The corner nearest to a point (the button's center). */
export function nearestCorner(area: Box, x: number, y: number): Corner {
  const v = y < (area.top + area.bottom) / 2 ? "t" : "b";
  const h = x < (area.left + area.right) / 2 ? "l" : "r";
  return `${v}${h}` as Corner;
}

/**
 * The place for the button's top-left at left, top (the end of a drag, an arrow key): its offset from the corner
 * nearest to its center, after clamping it inside area.
 */
export function placeAt(area: Box, left: number, top: number, size = FAB_SIZE): FabPlace {
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
  const l = clamp(left, area.left, area.right - size);
  const t = clamp(top, area.top, area.bottom - size);
  const corner = nearestCorner(area, l + size / 2, t + size / 2);
  const dx = Math.round(corner.endsWith("r") ? area.right - size - l : l - area.left);
  const dy = Math.round(corner.startsWith("b") ? area.bottom - size - t : t - area.top);
  return { corner, dx: Math.max(0, dx), dy: Math.max(0, dy) };
}

/** In a corner, at the default inset: the menu's corner items check it. */
export function inCorner(p: FabPlace, corner: Corner): boolean {
  return p.corner === corner && p.dx === FAB_INSET && p.dy === FAB_INSET;
}

export function loadFabPlace(): FabPlace {
  try {
    const raw = JSON.parse(localStorage.getItem(FAB_KEY) ?? "null") as Partial<FabPlace> | null;
    if (raw && CORNERS.some((c) => c.corner === raw.corner)) {
      const inset = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= FAB_MAX_OFFSET ? v : FAB_INSET);
      return { corner: raw.corner!, dx: inset(raw.dx), dy: inset(raw.dy) };
    }
  } catch {
    // Unreadable or no storage: the default corner.
  }
  return DEFAULT_PLACE;
}

export function saveFabPlace(p: FabPlace | null): void {
  try {
    if (p) localStorage.setItem(FAB_KEY, JSON.stringify(p));
    else localStorage.removeItem(FAB_KEY);
  } catch {
    // Private mode or no storage: keep it for this run.
  }
}

const boxOf = (r: DOMRect): Box => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });

/**
 * The window's frame the button keeps to: the viewport above the status bar, and below the phone's top bar.
 * The assistant column, when open, is the window's right edge for it.
 */
export function frameArea(): Box {
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  // The first one laid out (a hidden one has an empty rect).
  const shown = (sel: string) =>
    [...document.querySelectorAll<HTMLElement>(sel)].map((el) => el.getBoundingClientRect()).find((r) => r.width > 0 && r.height > 0);
  const top = shown(".mobile-bar");
  const bar = shown(".statusbar");
  const asst = shown(".shell.asst-open > .asst-panel:not(.sheet)");
  return {
    left: 0,
    top: top ? Math.max(0, top.bottom) : 0,
    right: asst ? Math.min(vw, asst.left) : vw,
    bottom: bar ? Math.min(vh, bar.top) : vh,
  };
}

/**
 * The button's position for place (narrow: always the bottom-right corner at FAB_INSET_NARROW), kept current as
 * the frame and the things to avoid change: a ResizeObserver on <main>, window resizes, and a cheap poll for
 * panels and web views that appear or move.
 */
export function useFabPosition(place: FabPlace, narrow: boolean): { left: number; top: number; area: Box } {
  const effective = narrow ? { corner: "br" as const, dx: FAB_INSET_NARROW, dy: FAB_INSET_NARROW } : place;
  const compute = () => {
    const area = frameArea();
    const rects: Box[] = [];
    for (const [sel, bar] of [[FAB_AVOID, false], [FAB_AVOID_BARS, true]] as const) {
      for (const el of document.querySelectorAll<HTMLElement>(sel)) {
        // The instant window's own web view: the window already leaves the button its corner.
        if (el.closest(".instant-window")) continue;
        const b = el.getBoundingClientRect();
        if (b.width > 0 && b.height > 0) rects.push({ ...boxOf(b), bar });
      }
    }
    return { ...fabPosition(area, rects, effective), area };
  };
  const [pos, setPos] = useState(compute);
  const key = `${effective.corner}:${effective.dx}:${effective.dy}`;
  useEffect(() => {
    const check = () => {
      const next = compute();
      setPos((p) =>
        p.left === next.left && p.top === next.top && p.area.left === next.area.left && p.area.right === next.area.right && p.area.top === next.area.top && p.area.bottom === next.area.bottom
          ? p
          : next,
      );
    };
    check();
    const timer = setInterval(check, 700);
    window.addEventListener("resize", check);
    const main = document.querySelector("main.main");
    const ro = typeof ResizeObserver !== "undefined" && main ? new ResizeObserver(check) : null;
    if (ro && main) ro.observe(main);
    return () => {
      clearInterval(timer);
      window.removeEventListener("resize", check);
      ro?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return pos;
}
