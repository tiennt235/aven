import { DispatchStatus, type Dispatch, type Worktree } from "@aven/protocol";
import { worktreeOrder } from "../model.js";
import type { StoreState } from "../store.js";

/**
 * Workers belong to the worktree that started them (DESIGN.md, "Worker
 * worktrees" and "Beside the agent that asked"): a worktree a dispatch made
 * is drawn under its coordinator's worktree in the sidebar. Its terminal stays
 * in its own worktree's view: tabs open beside an agent only within one
 * worktree. All from Dispatch fields the store already has.
 */

/** The worktree of a dispatch's coordinator (its agent's, else its session's). */
export function coordinatorHome(state: StoreState, d: Dispatch): string | undefined {
  const coord = d.coordinatorAgentId ? state.agents.get(d.coordinatorAgentId) : undefined;
  return coord ? coord.worktreeId : state.sessions.get(d.coordinatorSessionId)?.worktreeId;
}

/** The newest dispatch that made this worktree, if a worker made it. */
export function dispatchOfWorktree(state: StoreState, worktreeId: string): Dispatch | undefined {
  let best: Dispatch | undefined;
  for (const d of state.dispatches.values()) {
    if (d.worktreeId === worktreeId && (!best || d.createdAtUnixMs > best.createdAtUnixMs)) best = d;
  }
  return best;
}

/** One row of a project's worktree tree, in sidebar order. */
export interface TreeEntry {
  worktree: Worktree;
  /** 0 at the project's top level, 1 for a worker's worktree, 2 for a worker of a worker. */
  depth: number;
  /** The dispatch that made it, while it is nested under its coordinator's worktree. */
  dispatch?: Dispatch;
  /** The worktrees it sits under, nearest first. */
  ancestors: string[];
  /** How many worktrees sit directly under it. */
  children: number;
}

/**
 * A project's worktrees as the sidebar draws them: top-level worktrees in
 * their usual order, each followed by the worktrees its agents' workers
 * made (same order among siblings). A worker's worktree whose coordinator's
 * worktree is gone (or in another project) is top level.
 */
export function worktreeTree(state: StoreState, projectId: string): TreeEntry[] {
  const all = [...state.worktrees.values()].filter((w) => w.projectId === projectId).sort(worktreeOrder);
  const ids = new Set(all.map((w) => w.id));
  const parent = new Map<string, { id: string; d: Dispatch }>();
  for (const w of all) {
    const d = dispatchOfWorktree(state, w.id);
    const home = d ? coordinatorHome(state, d) : undefined;
    if (d && home && home !== w.id && ids.has(home)) parent.set(w.id, { id: home, d });
  }
  const kids = new Map<string, Worktree[]>();
  for (const w of all) {
    const p = parent.get(w.id);
    if (p) kids.set(p.id, [...(kids.get(p.id) ?? []), w]);
  }
  const out: TreeEntry[] = [];
  const placed = new Set<string>();
  const walk = (w: Worktree, depth: number, ancestors: string[]) => {
    if (placed.has(w.id)) return;
    placed.add(w.id);
    const under = kids.get(w.id) ?? [];
    const p = parent.get(w.id);
    out.push({ worktree: w, depth, ancestors, children: under.length, ...(depth > 0 && p ? { dispatch: p.d } : {}) });
    for (const c of under) walk(c, depth + 1, [w.id, ...ancestors]);
  };
  for (const w of all) if (!parent.has(w.id)) walk(w, 0, []);
  // A loop of coordinators (not made by Aven, but cheap to survive): the rest at top level.
  for (const w of all) if (!placed.has(w.id)) walk(w, 0, []);
  return out;
}

/** The entries a reader sees: none under a closed worktree (`keep` stays visible regardless). */
export function visibleEntries(entries: readonly TreeEntry[], isClosed: (worktreeId: string) => boolean, keep?: string): TreeEntry[] {
  return entries.filter((e) => e.worktree.id === keep || !e.ancestors.some(isClosed));
}

/** Whether the dispatch's worker still runs (Stop applies). */
export const workerRunning = (d: Dispatch) => d.status === DispatchStatus.RUNNING;
