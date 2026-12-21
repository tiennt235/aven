import type { TreeEntry } from "./orchestration/nesting.js";

/**
 * The user's sidebar order (DESIGN.md, "Navigation (sidebar)", Reordering): pure moves over id lists. The
 * result is the full new order to send (reorderProjects, reorderWorktrees), or null when the move is not
 * allowed or would change nothing.
 */

export type Place = "before" | "after";

function same(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** ids with id moved just before or after target. */
export function moveId(ids: readonly string[], id: string, target: string, place: Place): string[] | null {
  if (id === target || !ids.includes(id) || !ids.includes(target)) return null;
  const rest = ids.filter((x) => x !== id);
  rest.splice(rest.indexOf(target) + (place === "after" ? 1 : 0), 0, id);
  return same(rest, ids) ? null : rest;
}

/** ids with id one place up (-1) or down (+1). */
export function stepId(ids: readonly string[], id: string, dir: -1 | 1): string[] | null {
  const target = ids[ids.indexOf(id) + dir];
  return target === undefined || !ids.includes(id) ? null : moveId(ids, id, target, dir < 0 ? "before" : "after");
}

const parentOf = (e: TreeEntry) => e.ancestors[0] ?? "";

function children(entries: readonly TreeEntry[]): Map<string, string[]> {
  const kids = new Map<string, string[]>();
  for (const e of entries) kids.set(parentOf(e), [...(kids.get(parentOf(e)) ?? []), e.worktree.id]);
  return kids;
}

function flatten(kids: ReadonlyMap<string, readonly string[]>): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    for (const c of kids.get(p) ?? []) {
      out.push(c);
      walk(c);
    }
  };
  walk("");
  return out;
}

/**
 * A project's worktrees (worktreeTree's entries) after id moves before or after target. Only siblings
 * trade places: a worker's worktree stays under its coordinator's, and its own workers move with it. The
 * result lists every worktree of the project in tree order.
 */
export function moveWorktree(entries: readonly TreeEntry[], id: string, target: string, place: Place): string[] | null {
  const me = entries.find((e) => e.worktree.id === id);
  const t = entries.find((e) => e.worktree.id === target);
  if (!me || !t || parentOf(me) !== parentOf(t)) return null;
  const kids = children(entries);
  const sibs = moveId(kids.get(parentOf(me)) ?? [], id, target, place);
  if (!sibs) return null;
  kids.set(parentOf(me), sibs);
  return flatten(kids);
}

/** moveWorktree one sibling up (-1) or down (+1). */
export function stepWorktree(entries: readonly TreeEntry[], id: string, dir: -1 | 1): string[] | null {
  const me = entries.find((e) => e.worktree.id === id);
  if (!me) return null;
  const sibs = children(entries).get(parentOf(me)) ?? [];
  const target = sibs[sibs.indexOf(id) + dir];
  return target === undefined ? null : moveWorktree(entries, id, target, dir < 0 ? "before" : "after");
}

/** Where a drop lands: the new order, and the row edge the drop line is drawn on. */
export interface Drop {
  order: string[];
  /** The id of the row (project or worktree) the line sits on. */
  line: string;
  edge: Place;
}

/** A dragged project over project overId, in the upper half of it or not. */
export function projectDrop(ids: readonly string[], id: string, overId: string, upper: boolean): Drop | null {
  const edge: Place = upper ? "before" : "after";
  const order = moveId(ids, id, overId, edge);
  return order ? { order, line: overId, edge } : null;
}

/** The worktrees a dragged one carries: itself and the workers' worktrees under it. */
export function carried(entries: readonly TreeEntry[], id: string): Set<string> {
  return new Set(entries.filter((e) => e.worktree.id === id || e.ancestors.includes(id)).map((e) => e.worktree.id));
}

/**
 * A dragged worktree over row overId (of the same project), in the upper half of it or not. The row is
 * resolved to the sibling of the dragged worktree it belongs to (itself, or the sibling it is nested
 * under); a drop on a nested row goes after that sibling and its workers. Rows outside the sibling group
 * (another level, another project) take no drop.
 */
export function worktreeDrop(entries: readonly TreeEntry[], id: string, overId: string, upper: boolean): Drop | null {
  const me = entries.find((e) => e.worktree.id === id);
  const over = entries.find((e) => e.worktree.id === overId);
  if (!me || !over) return null;
  const sibling = [over.worktree.id, ...over.ancestors].find((x) => {
    const e = entries.find((y) => y.worktree.id === x);
    return e !== undefined && parentOf(e) === parentOf(me);
  });
  if (!sibling || sibling === id) return null;
  const edge: Place = sibling === overId && upper ? "before" : "after";
  const order = moveWorktree(entries, id, sibling, edge);
  if (!order) return null;
  if (edge === "before") return { order, line: sibling, edge };
  // After the sibling's block: the line sits under its last nested row.
  const block = entries.filter((e) => e.worktree.id === sibling || e.ancestors.includes(sibling));
  return { order, line: block.at(-1)!.worktree.id, edge };
}
