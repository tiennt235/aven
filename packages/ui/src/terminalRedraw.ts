/**
 * Full repaints of every open terminal. The WebGL renderer keeps the cells
 * it drew as references into a glyph atlas that all terminals with the same
 * font and colors share. When one terminal clears that atlas (font loaded,
 * renderer switched) or the GPU drops it (sleep, display change), the others
 * keep pointing at glyphs that are gone and draw garbage until a cell
 * changes: the text looks broken until it is selected. A redraw clears the
 * atlas and the cell cache of every terminal, then repaints all rows.
 *
 * Cheap enough to run on every tab switch: it rasterizes only the glyphs on
 * screen. It runs two animation frames after the request, once however many
 * requests came in, so a shown tab has its size and position first.
 */
export interface Redrawable {
  readonly rows: number;
  clearTextureAtlas(): void;
  refresh(start: number, end: number): void;
}

const live = new Set<Redrawable>();
let pending: number | null = null;
let unlisten: (() => void) | null = null;

const raf: (cb: () => void) => number =
  typeof requestAnimationFrame === "function" ? (cb) => requestAnimationFrame(cb) : (cb) => setTimeout(cb, 16) as unknown as number;

/** Adds an open terminal; returns its removal. */
export function registerTerminal(t: Redrawable): () => void {
  live.add(t);
  if (live.size === 1) unlisten = listenWindow();
  return () => {
    live.delete(t);
    if (live.size === 0) {
      unlisten?.();
      unlisten = null;
    }
  };
}

/** Clears the glyph atlas and repaints every open terminal, two frames from now (coalesced). */
export function redrawTerminals(): void {
  if (pending !== null) return;
  pending = raf(() => {
    pending = raf(() => {
      pending = null;
      redrawTerminalsNow();
    });
  });
}

/** True while redrawTerminalsNow clears atlases: the atlas events that fires are its own. */
let clearing = false;
let lastAtlasRedraw = -Infinity;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** The same, at once. */
export function redrawTerminalsNow(): void {
  clearing = true;
  try {
    for (const t of live) {
      try {
        t.clearTextureAtlas();
        t.refresh(0, Math.max(0, t.rows - 1));
      } catch {
        // A terminal being disposed; the others still repaint.
      }
    }
  } finally {
    clearing = false;
  }
}

/**
 * A renderer's shared atlas dropped a page or was replaced while the window is
 * in use: when it fills, xterm merges its pages, and every other terminal keeps
 * cells pointing at glyphs that moved (Claude Code's spinner adds glyphs all
 * the time; its input box lines went missing until selected). Repaint them all,
 * at most twice a second; the events the repaint's own clear fires are ignored.
 */
let trailing: ReturnType<typeof setTimeout> | null = null;
export function atlasChanged(): void {
  if (clearing) return;
  const wait = lastAtlasRedraw + 500 - now();
  if (wait > 0) {
    // Inside the limit: one more repaint when it ends, so the last change is never left stale.
    trailing ??= setTimeout(() => {
      trailing = null;
      atlasChanged();
    }, wait);
    return;
  }
  lastAtlasRedraw = now();
  redrawTerminals();
}

/** For tests: forget the rate limit. */
export function resetAtlasRedrawForTests(): void {
  lastAtlasRedraw = -Infinity;
  if (trailing) clearTimeout(trailing);
  trailing = null;
}

/**
 * The window coming back (focused again, or shown after being hidden or
 * minimized) can find its GPU textures dropped; repaint then.
 */
function listenWindow(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const onFocus = () => redrawTerminals();
  const onVisible = () => {
    if (document.visibilityState === "visible") redrawTerminals();
  };
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
