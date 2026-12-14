/**
 * The project graph's layout, no dependency: one card per worktree, in
 * columns by the sidebar's nesting (a worker's worktree one column right of
 * its coordinator's), "the child goes right, the sibling goes below" (the
 * tab-group placement rule, DESIGN.md Tab groups): a worker's first worktree
 * on its coordinator's row, later ones under it. Cards differ in height (an
 * open card lists its terminals and agents), so a card never starts above
 * the bottom of what is already in its column or in its siblings' subtrees.
 * Deterministic: the same cards give the same places.
 */

export const CARD_W = 256;
/** Header: the lead mark, the name, and the counts line. */
export const CARD_HEAD = 48;
export const ITEM_H = 30;
/** Phones: rows tall enough to tap. */
export const ITEM_H_NARROW = 36;
/** Space under the last item of an open card. */
export const CARD_FOOT = 6;
/** Room between columns for a link's task, state and messages. */
export const GAP_X = 224;
export const GAP_X_NARROW = 168;
const GAP_Y = 24;
/** How far right of its source a link turns down to its target, and the corner radius there. */
const TURN = 20;
const CORNER = 8;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CardBox {
  id: string;
  depth: number;
  parent?: string;
  h: number;
}

export interface Placed {
  cards: ReadonlyMap<string, Rect>;
  bounds: Rect;
}

/** A card's height: its header, plus its items while open. */
export function cardHeight(items: number, open: boolean, itemH = ITEM_H): number {
  return open && items > 0 ? CARD_HEAD + items * itemH + CARD_FOOT : CARD_HEAD;
}

/** Places cards given in sidebar order (every coordinator before its workers). */
export function cardLayout(boxes: readonly CardBox[], gapX = GAP_X): Placed {
  const out = new Map<string, Rect>();
  /** Next free y per column. */
  const next: number[] = [];
  const free = (c: number) => next[c] ?? 0;
  const below = (from: number) => Math.max(0, ...next.slice(from).map((v) => v ?? 0));
  const placedKids = new Set<string>();
  for (const b of boxes) {
    const col = b.depth;
    const p = b.parent ? out.get(b.parent) : undefined;
    let want: number;
    if (p && !placedKids.has(b.parent!)) want = p.y;
    else if (p) want = below(col);
    else want = below(0);
    if (b.parent) placedKids.add(b.parent);
    const y = Math.max(want, free(col));
    out.set(b.id, { x: col * (CARD_W + gapX), y, w: CARD_W, h: b.h });
    next[col] = y + b.h + GAP_Y;
  }
  let w = 0;
  let h = 0;
  for (const r of out.values()) {
    w = Math.max(w, r.x + r.w);
    h = Math.max(h, r.y + r.h);
  }
  return { cards: out, bounds: { x: 0, y: 0, w, h } };
}

export interface Point {
  x: number;
  y: number;
}

/**
 * A link's path from a coordinator (a point on its card's right side) to a
 * worker's card (a point on its left side): straight when level, else a
 * trunk just right of the source and a branch into the target with rounded
 * corners, so one coordinator's workers hang off one trunk. A target left of
 * its source (not made by the layout) gets a curve.
 */
export function linkPath(a: Point, b: Point): string {
  if (b.x <= a.x + 2 * TURN) {
    const dx = Math.max(32, Math.abs(a.x - b.x) / 2);
    return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
  }
  const dy = b.y - a.y;
  if (Math.abs(dy) < 1) return `M${a.x},${a.y} H${b.x}`;
  const tx = a.x + TURN;
  const r = Math.min(CORNER, Math.abs(dy) / 2);
  const s = Math.sign(dy);
  return `M${a.x},${a.y} H${tx - r} Q${tx},${a.y} ${tx},${a.y + s * r} V${b.y - s * r} Q${tx},${b.y} ${tx + r},${b.y} H${b.x}`;
}

/** The branch into the target, where a link's words sit: its left end and width. */
export function linkBranch(a: Point, b: Point): { x: number; y: number; w: number } {
  // Right of the trunk even when level, so a sibling's trunk never runs under the words.
  const x = a.x + TURN + 10;
  return { x, y: b.y, w: Math.max(0, b.x - x - 12) };
}
