import { LABEL_GAP, LABEL_LINE } from "./draw.js";
import type { View } from "./draw.js";
import type { SimNode } from "./layout.js";

export interface FitInput {
  nodes: readonly SimNode[];
  width: number;
  height: number;
  /** Widths in px of the labels drawn at zoom k, by node id (placeLabels). */
  labels: (k: number) => ReadonlyMap<string, number>;
  /** A node to keep near the middle (a local graph's centre), as far as the frame allows. */
  centre?: SimNode | undefined;
  /** Clear space kept around the frame, in px. */
  pad?: number;
  minK?: number;
  maxK?: number;
}

/** The frame at zoom k, in px relative to world (0, 0): dots, and the labels under them. */
function frame(nodes: readonly SimNode[], k: number, labels: FitInput["labels"]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const widths = labels(k);
  for (const n of nodes) {
    const w = (widths.get(n.id) ?? 0) / 2;
    const cx = n.x * k;
    const half = Math.max(n.r * k, w);
    x0 = Math.min(x0, cx - half);
    x1 = Math.max(x1, cx + half);
    y0 = Math.min(y0, (n.y - n.r) * k);
    y1 = Math.max(y1, (n.y + n.r) * k + (w > 0 ? LABEL_GAP + LABEL_LINE : 0));
  }
  return { x0, y0, x1, y1 };
}

/**
 * The view that shows every dot and every label drawn at its zoom: the largest zoom
 * (up to maxK, so small graphs are not blown up) at which the frame fits
 * inside the canvas less pad, centred; then the centre node is moved
 * towards the middle within the room left over. Label widths do not scale
 * with zoom, so the zoom is searched rather than solved.
 */
export function fitView({ nodes, width, height, labels, centre, pad = 12, minK = 0.05, maxK = 2 }: FitInput): View | null {
  if (!nodes.length || width <= 0 || height <= 0) return null;
  const availW = Math.max(1, width - pad * 2);
  const availH = Math.max(1, height - pad * 2);
  let k = maxK;
  let b = frame(nodes, k, labels);
  while (k > minK && (b.x1 - b.x0 > availW || b.y1 - b.y0 > availH)) {
    k = Math.max(minK, k * 0.94);
    b = frame(nodes, k, labels);
  }
  let x = width / 2 - (b.x0 + b.x1) / 2;
  let y = height / 2 - (b.y0 + b.y1) / 2;
  if (centre) {
    const clamp = (d: number, slack: number) => Math.min(Math.max(d, -slack), slack);
    x += clamp(width / 2 - (centre.x * k + x), Math.max(0, (availW - (b.x1 - b.x0)) / 2));
    y += clamp(height / 2 - (centre.y * k + y), Math.max(0, (availH - (b.y1 - b.y0)) / 2));
  }
  return { k, x, y };
}
