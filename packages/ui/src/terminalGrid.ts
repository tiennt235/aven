/**
 * Pixel-exact terminal geometry. xterm sizes each cell in whole device
 * pixels, but the canvas (WebGL) or row elements (DOM) are laid out in CSS
 * pixels: canvas CSS size = device size / devicePixelRatio, rounded. When
 * that division is not exact the browser stretches the canvas by a fraction
 * of a pixel and every glyph blurs, and DOM rows land on half pixels so
 * box-drawing and block glyphs show seams. Choosing the column and row count
 * so the grid's device size divides evenly, and placing the grid's origin on
 * a device pixel, keeps the 1:1 mapping at DPR 1, 1.25, 1.5, 2 and so on.
 */

/**
 * The smallest p with dpr = p / q for some small q: a device length that is a
 * multiple of p is a whole number of CSS pixels. 1 when dpr is not a simple
 * fraction with p at most 5 (trimming more cells than that costs too much).
 */
export function dprStep(dpr: number): number {
  if (!(dpr > 0)) return 1;
  for (let q = 1; q <= 8; q++) {
    const p = Math.round(dpr * q);
    if (p > 0 && Math.abs(dpr * q - p) < 1e-3) return p <= 5 ? p : 1;
  }
  return 1;
}

/** Largest n in (max - step, max] with n * cell a multiple of step; max when none. */
function trim(max: number, cell: number, step: number, min: number): number {
  if (step <= 1 || !Number.isInteger(cell)) return max;
  for (let n = max; n > max - step && n >= min; n--) if ((n * cell) % step === 0) return n;
  return max;
}

/**
 * The grid to use instead of what fit proposed: at most step - 1 fewer
 * columns and rows, so cols * cell width and rows * cell height (device px)
 * are whole CSS pixels. A cell width that is not whole device pixels (the
 * DOM renderer) leaves the columns as they are.
 */
export function crispGrid(
  proposed: { cols: number; rows: number },
  deviceCell: { width: number; height: number },
  dpr: number,
): { cols: number; rows: number } {
  const step = dprStep(dpr);
  return {
    cols: trim(proposed.cols, deviceCell.width, step, 2),
    rows: trim(proposed.rows, deviceCell.height, step, 1),
  };
}

/** CSS offset that moves a position at css onto the nearest device pixel. */
export function pixelSnap(css: number, dpr: number): number {
  if (!(dpr > 0)) return 0;
  const off = (Math.round(css * dpr) - css * dpr) / dpr;
  return Math.abs(off) < 1e-4 ? 0 : off;
}

export const LINE_HEIGHT_MIN = 1;
export const LINE_HEIGHT_MAX = 1.4;
export const FONT_SIZE_MIN = 9;
export const FONT_SIZE_MAX = 28;

export function clampLineHeight(v: number): number {
  if (!Number.isFinite(v)) return 1;
  return Math.round(Math.min(LINE_HEIGHT_MAX, Math.max(LINE_HEIGHT_MIN, v)) * 100) / 100;
}

export function clampFontSize(v: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return Math.round(Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, v)) * 2) / 2;
}

/** xterm's default vertical scrollbar width (ViewportConstants.DEFAULT_SCROLL_BAR_WIDTH). */
export const SCROLLBAR_WIDTH = 14;

/**
 * The columns and rows that fit the terminal host's content box. The fit
 * addon reads the host's computed height, which under `box-sizing:
 * border-box` includes its padding, so it proposed up to a padding's worth
 * more rows than show and the last one sat under the status bar. This reads
 * clientWidth/clientHeight (padding, no border or scrollbar), takes the
 * padding off, and keeps one pixel for the device-pixel snap, which can move
 * the grid down by less than a pixel.
 */
export function fitGrid(
  host: { clientWidth: number; clientHeight: number; padding: { top: number; right: number; bottom: number; left: number } },
  cell: { width: number; height: number },
  scrollbar: number,
): { cols: number; rows: number } | null {
  if (!(cell.width > 0) || !(cell.height > 0)) return null;
  const w = host.clientWidth - host.padding.left - host.padding.right - scrollbar;
  const h = host.clientHeight - host.padding.top - host.padding.bottom - 1;
  return { cols: Math.max(2, Math.floor(w / cell.width)), rows: Math.max(1, Math.floor(h / cell.height)) };
}
