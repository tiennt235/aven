/**
 * Worktree views kept mounted after the user leaves them, so coming back is
 * instant: the terminals keep their xterm buffers and streams (no replay
 * from the daemon), scroll positions and editors. Keys are
 * `<machine>/<worktree id>`, across machines.
 */

/** How many worktree views stay mounted, the shown one included. Each costs its terminals' scrollback. */
export const KEPT_WORKTREES = 6;

export type Kept = {
  /** Most recently shown first. */
  recent: readonly string[];
  /** The same keys in the order they were first kept: the render order, so React never moves a kept view's DOM. */
  order: readonly string[];
};

export const noKept: Kept = { recent: [], order: [] };

/**
 * The next kept set: current (the worktree shown now, or null on another
 * page) moves to the front, keys that are no longer alive (worktree removed,
 * machine gone) leave, and the least recent go past max. Returns prev itself
 * when nothing changed.
 */
export function nextKept(prev: Kept, current: string | null, alive: (key: string) => boolean, max = KEPT_WORKTREES): Kept {
  const recent = [...(current ? [current] : []), ...prev.recent.filter((k) => k !== current && alive(k))].slice(0, Math.max(1, max));
  const keep = new Set(recent);
  const order = [...prev.order.filter((k) => keep.has(k)), ...recent.filter((k) => !prev.order.includes(k))];
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((k, i) => k === b[i]);
  return same(recent, prev.recent) && same(order, prev.order) ? prev : { recent, order };
}
