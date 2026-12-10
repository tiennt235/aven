/**
 * Where the instant-session window sits, kept in localStorage so each
 * client (desktop window, browser) remembers its own placement.
 */
export interface WindowLayout {
  x: number;
  y: number;
  w: number;
  h: number;
  minimized: boolean;
  maximized: boolean;
}

export const LAYOUT_KEY = "aven.instant.window";
export const CWD_KEY = "aven.instant.cwd";

export const MIN_W = 360;
export const MIN_H = 220;
/** Gap kept between the window and the viewport edges. */
const MARGIN = 8;
/** Room left under the window for the floating button: the status bar (24), its inset (16), itself (46), a gap. */
const FAB_ROOM = 96;

function viewport(): { vw: number; vh: number } {
  if (typeof window === "undefined") return { vw: 1280, vh: 800 };
  return { vw: window.innerWidth || 1280, vh: window.innerHeight || 800 };
}

/** Bottom-right, above the floating button. */
export function defaultLayout(vw = viewport().vw, vh = viewport().vh): WindowLayout {
  const w = Math.min(760, vw - 2 * MARGIN);
  const h = Math.min(460, vh - FAB_ROOM - 2 * MARGIN);
  return { x: vw - w - 24, y: vh - h - FAB_ROOM, w, h, minimized: false, maximized: false };
}

/** Keeps the window at least MIN_W x MIN_H and its title bar on screen. */
export function clampLayout(l: WindowLayout, vw = viewport().vw, vh = viewport().vh): WindowLayout {
  const w = Math.max(MIN_W, Math.min(l.w, vw - 2 * MARGIN));
  const h = Math.max(MIN_H, Math.min(l.h, vh - 2 * MARGIN));
  const x = Math.min(Math.max(l.x, MARGIN), Math.max(MARGIN, vw - w - MARGIN));
  const y = Math.min(Math.max(l.y, MARGIN), Math.max(MARGIN, vh - h - MARGIN));
  return { ...l, x, y, w, h };
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function loadLayout(): WindowLayout {
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "null") as Partial<WindowLayout> | null;
    if (raw && num(raw.x) && num(raw.y) && num(raw.w) && num(raw.h)) {
      return clampLayout({ x: raw.x, y: raw.y, w: raw.w, h: raw.h, minimized: Boolean(raw.minimized), maximized: Boolean(raw.maximized) });
    }
  } catch {
    // Unreadable or no storage: start from the default.
  }
  return defaultLayout();
}

export function saveLayout(l: WindowLayout): void {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(l));
  } catch {
    // Storage full or disabled: the layout lasts for this page only.
  }
}

/** The folder new instant sessions start in; "" means the home directory. */
export function loadCwd(): string {
  try {
    return localStorage.getItem(CWD_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveCwd(cwd: string): void {
  try {
    if (cwd) localStorage.setItem(CWD_KEY, cwd);
    else localStorage.removeItem(CWD_KEY);
  } catch {
    // See saveLayout.
  }
}

export type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

/** The layout after dragging edge by (dx, dy) from start, before clamping. */
export function resizeBy(start: WindowLayout, edge: Edge, dx: number, dy: number): WindowLayout {
  let { x, y, w, h } = start;
  if (edge.includes("e")) w = Math.max(MIN_W, start.w + dx);
  if (edge.includes("s")) h = Math.max(MIN_H, start.h + dy);
  if (edge.includes("w")) {
    w = Math.max(MIN_W, start.w - dx);
    x = start.x + start.w - w;
  }
  if (edge.includes("n")) {
    h = Math.max(MIN_H, start.h - dy);
    y = start.y + start.h - h;
  }
  return { ...start, x, y, w, h };
}

export const BROWSER_KEY = "aven.instant.browser";

/** An instant browser tab as saved: its address ("" for a blank tab) and when it opened, for tab order. */
export interface SavedWebTab {
  url: string;
  at: number;
}

/** The instant window's browser tabs from the last run (desktop only). */
export function loadWebTabs(): SavedWebTab[] {
  try {
    const raw = JSON.parse(localStorage.getItem(BROWSER_KEY) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((t): t is SavedWebTab => typeof t?.url === "string" && num(t?.at));
  } catch {
    return [];
  }
}

export function saveWebTabs(tabs: SavedWebTab[]): void {
  try {
    if (tabs.length > 0) localStorage.setItem(BROWSER_KEY, JSON.stringify(tabs));
    else localStorage.removeItem(BROWSER_KEY);
  } catch {
    // See saveLayout.
  }
}
