import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Where the main window was, so a restart (Restart to update, or quit and
 * relaunch) reopens it on the same display, at the same size and position,
 * maximized or full screen as it was. Kept in <userData>/window-state.json.
 *
 * Everything here works in Electron's DIP coordinates (screen.getAllDisplays,
 * BrowserWindow.getBounds); nothing imports electron, so it is unit tested.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What is needed of an Electron Display to recognise it again. */
export interface DisplayInfo {
  id: number;
  bounds: Rect;
  workArea: Rect;
  scaleFactor: number;
}

export interface WindowState {
  /** The window's normal bounds: the size and place it returns to from maximized or full screen. */
  bounds: Rect;
  /** The display the window was on. */
  display: DisplayInfo;
  maximized: boolean;
  /** macOS native full screen, or Windows/Linux full screen. */
  fullScreen: boolean;
}

export const DEFAULT_SIZE = { width: 1280, height: 820 };
export const MIN_SIZE = { width: 720, height: 480 };
/** Height of the title bar strip that must stay on a display for the window to be reachable. */
const TITLE_BAR = 28;
/** The part of the title bar's width that must be on a display to grab it. */
const TITLE_BAR_VISIBLE = 120;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function rect(v: unknown): Rect | null {
  const r = v as Partial<Rect> | null;
  if (!r || typeof r !== "object") return null;
  if (!finite(r.x) || !finite(r.y) || !finite(r.width) || !finite(r.height)) return null;
  if (r.width <= 0 || r.height <= 0) return null;
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
}

function display(v: unknown): DisplayInfo | null {
  const d = v as Partial<DisplayInfo> | null;
  if (!d || typeof d !== "object" || !finite(d.id)) return null;
  const bounds = rect(d.bounds);
  const workArea = rect(d.workArea);
  if (!bounds || !workArea) return null;
  return { id: d.id, bounds, workArea, scaleFactor: finite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1 };
}

/** The saved state from the file's text; null when missing or broken. */
export function parseWindowState(text: string): WindowState | null {
  try {
    const raw = JSON.parse(text) as Partial<WindowState> | null;
    if (!raw || typeof raw !== "object") return null;
    const bounds = rect(raw.bounds);
    const d = display(raw.display);
    if (!bounds || !d) return null;
    return { bounds, display: d, maximized: raw.maximized === true, fullScreen: raw.fullScreen === true };
  } catch {
    return null;
  }
}

export function serializeWindowState(s: WindowState): string {
  const d = s.display;
  const pick = (r: Rect): Rect => ({ x: r.x, y: r.y, width: r.width, height: r.height });
  return (
    JSON.stringify(
      {
        bounds: pick(s.bounds),
        display: { id: d.id, bounds: pick(d.bounds), workArea: pick(d.workArea), scaleFactor: d.scaleFactor },
        maximized: s.maximized,
        fullScreen: s.fullScreen,
      },
      null,
      2,
    ) + "\n"
  );
}

const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** The display a saved one is now: the same id with the same bounds, else one with its bounds, else the same id (resolution or scale changed). */
export function matchDisplay(saved: DisplayInfo, displays: DisplayInfo[]): DisplayInfo | null {
  return (
    displays.find((d) => d.id === saved.id && sameRect(d.bounds, saved.bounds)) ??
    displays.find((d) => sameRect(d.bounds, saved.bounds)) ??
    displays.find((d) => d.id === saved.id) ??
    null
  );
}

/** Whether enough of the title bar is on some display's work area to grab the window. */
export function titleBarVisible(b: Rect, displays: DisplayInfo[]): boolean {
  const bar: Rect = { x: b.x, y: b.y, width: b.width, height: Math.min(TITLE_BAR, b.height) };
  const need = Math.min(TITLE_BAR_VISIBLE, b.width);
  return displays.some(({ workArea: w }) => {
    const width = Math.min(bar.x + bar.width, w.x + w.width) - Math.max(bar.x, w.x);
    const height = Math.min(bar.y + bar.height, w.y + w.height) - Math.max(bar.y, w.y);
    return width >= need && height >= bar.height;
  });
}

/** b made to fit in area: no larger than it (nor smaller than the minimum size when the area allows), and moved inside. */
export function fitInto(b: Rect, area: Rect): Rect {
  const width = Math.min(Math.max(b.width, Math.min(MIN_SIZE.width, area.width)), area.width);
  const height = Math.min(Math.max(b.height, Math.min(MIN_SIZE.height, area.height)), area.height);
  const x = Math.min(Math.max(b.x, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(b.y, area.y), area.y + area.height - height);
  return { x, y, width, height };
}

/**
 * b moved from one work area to another, keeping its place relative to it
 * (a display whose resolution or scale factor changed, whose DIP size does
 * too), then fitted inside.
 */
export function rehome(b: Rect, from: Rect, to: Rect): Rect {
  if (sameRect(from, to)) return fitInto(b, to);
  const sx = to.width / from.width;
  const sy = to.height / from.height;
  // The size stays in DIP unless the new area is too small for it.
  const moved = { x: Math.round(to.x + (b.x - from.x) * sx), y: Math.round(to.y + (b.y - from.y) * sy), width: b.width, height: b.height };
  return fitInto(moved, to);
}

/** The default size, centred in a display's work area. */
export function centred(on: DisplayInfo): Rect {
  const w = on.workArea;
  const width = Math.min(DEFAULT_SIZE.width, w.width);
  const height = Math.min(DEFAULT_SIZE.height, w.height);
  return { x: Math.round(w.x + (w.width - width) / 2), y: Math.round(w.y + (w.height - height) / 2), width, height };
}

export interface Placement {
  /** The bounds to create the window with. */
  bounds: Rect;
  /** The display they are on. */
  display: DisplayInfo;
  maximized: boolean;
  fullScreen: boolean;
  /** False when nothing was saved and the window opens at the default size. */
  restored: boolean;
}

/**
 * Where to open the window. Saved bounds are kept when their display is
 * still connected (matched by id, else by its bounds) and the title bar is
 * on screen; a display whose resolution or scale changed gets them moved to
 * the same relative place. Otherwise the default size, centred on fallback
 * (the display with the cursor, or the primary). Maximized and full screen
 * carry over either way.
 */
export function placeWindow(saved: WindowState | null, displays: DisplayInfo[], fallback: DisplayInfo): Placement {
  if (!saved) return { bounds: centred(fallback), display: fallback, maximized: false, fullScreen: false, restored: false };
  const mode = { maximized: saved.maximized, fullScreen: saved.fullScreen };
  const d = matchDisplay(saved.display, displays);
  if (d) {
    const same = sameRect(d.bounds, saved.display.bounds) && sameRect(d.workArea, saved.display.workArea);
    const b = same ? saved.bounds : rehome(saved.bounds, saved.display.workArea, d.workArea);
    if (titleBarVisible(b, [d])) return { bounds: b, display: d, ...mode, restored: true };
    return { bounds: fitInto(b, d.workArea), display: d, ...mode, restored: true };
  }
  return { bounds: centred(fallback), display: fallback, ...mode, restored: true };
}

/** What the keeper needs of a BrowserWindow. */
export interface TrackedWindow {
  getBounds(): Rect;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  isMinimized(): boolean;
  isDestroyed(): boolean;
  on(event: WindowEvent, cb: () => void): unknown;
}

export const windowEvents = ["move", "resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen", "restore"] as const;
export type WindowEvent = (typeof windowEvents)[number] | "close";

export interface KeeperDeps {
  path: string;
  /** The display a rect is mostly on (screen.getDisplayMatching). */
  displayMatching(r: Rect): DisplayInfo;
  /** Wait after the last move or resize before writing. */
  debounceMs?: number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/**
 * Follows the main window and writes its state, debounced on every move,
 * resize and mode change, and at once on close and before quit (flush).
 * Normal bounds are taken only while the window is neither maximized, full
 * screen nor minimized, so they are what it returns to.
 */
export class WindowStateKeeper {
  private state: WindowState | null;
  private win: TrackedWindow | null = null;
  private timer: unknown = null;
  private written = "";

  constructor(private readonly d: KeeperDeps) {
    this.state = load(d.path);
  }

  /** The state from the last run (or the last window of this one). */
  saved(): WindowState | null {
    return this.state;
  }

  /** Starts following win, which opened as placed. */
  track(win: TrackedWindow, placed: Placement): void {
    this.win = win;
    this.state = { bounds: placed.bounds, display: placed.display, maximized: placed.maximized, fullScreen: placed.fullScreen };
    for (const e of windowEvents) win.on(e, () => this.schedule());
    win.on("close", () => this.flush());
  }

  /** Reads the window now and writes the file if it changed. */
  flush(): void {
    this.cancel();
    this.capture();
    this.write();
  }

  /** Stops a pending write (tests, and after a flush). */
  cancel(): void {
    if (this.timer !== null) (this.d.clearTimer ?? clearTimeout)(this.timer as ReturnType<typeof setTimeout>);
    this.timer = null;
  }

  private schedule(): void {
    this.cancel();
    this.timer = (this.d.setTimer ?? setTimeout)(() => {
      this.timer = null;
      this.capture();
      this.write();
    }, this.d.debounceMs ?? 400);
  }

  private capture(): void {
    const w = this.win;
    if (!w || w.isDestroyed() || !this.state) return;
    // Minimized: keep what it will be restored to.
    if (w.isMinimized()) return;
    const fullScreen = w.isFullScreen();
    const maximized = !fullScreen && w.isMaximized();
    const now = w.getBounds();
    if (!fullScreen && !maximized) {
      this.state = { bounds: now, display: this.d.displayMatching(now), maximized: false, fullScreen: false };
      return;
    }
    // Maximized or full screen: the display is the one it fills; the normal
    // bounds move there if the window was taken to another display meanwhile.
    const display = this.d.displayMatching(now);
    const prev = this.state.display;
    const bounds = display.id === prev.id ? this.state.bounds : rehome(this.state.bounds, prev.workArea, display.workArea);
    this.state = { bounds, display, maximized, fullScreen };
  }

  private write(): void {
    if (!this.state) return;
    const text = serializeWindowState(this.state);
    if (text === this.written) return;
    try {
      mkdirSync(dirname(this.d.path), { recursive: true });
      // Write then rename, so a crash never leaves half a file.
      const tmp = `${this.d.path}.tmp`;
      writeFileSync(tmp, text);
      renameSync(tmp, this.d.path);
      this.written = text;
    } catch {
      // Read-only profile: the window opens at the default next time.
    }
  }
}

function load(path: string): WindowState | null {
  try {
    return parseWindowState(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}
