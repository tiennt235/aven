import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { AvenClient, GitChange, GitChanges, Subscription } from "@aven/protocol";
import { describeError, isUnimplemented } from "../errors.js";
import { joinPath, parentPath } from "../files.js";

/**
 * One worktree's uncommitted changes (git_changes), shared by everything
 * that shows them: the Changes tab and its count, Info's dirty counts and
 * open diff tabs. One fetch and one set of watches per worktree while
 * anything shows it; dropped when nothing does, so switching worktrees
 * never shows another worktree's data.
 *
 * Refreshes: a non-recursive watch on the worktree root, its .git folder
 * (index, HEAD) and the folders of changed files (a recursive watch would
 * cover node_modules), debounced; window focus; every 15s while visible;
 * and Refresh.
 */

export interface GitChangesState {
  data: GitChanges | null;
  error: string | null;
  /** The daemon predates git_changes. */
  unsupported: boolean;
  loading: boolean;
  /** Bumps on every successful load: open diffs reload with it. */
  seq: number;
}

const initial: GitChangesState = { data: null, error: null, unsupported: false, loading: true, seq: 0 };
const EVERY_MS = 15000;
const DEBOUNCE_MS = 400;
/** Folders of changed files watched, besides the root and .git. */
const MAX_DIR_WATCHES = 40;

class Entry {
  state: GitChangesState = initial;
  readonly listeners = new Set<() => void>();
  refs = 0;
  private watches = new Map<string, Subscription>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private inflight = false;
  private again = false;
  private closed = false;
  private readonly onFocus = () => this.refresh();

  constructor(
    readonly client: AvenClient,
    readonly worktreeId: string,
    readonly root: string,
  ) {}

  start() {
    window.addEventListener("focus", this.onFocus);
    this.interval = setInterval(() => !document.hidden && this.refresh(), EVERY_MS);
    this.refresh();
  }

  stop() {
    this.closed = true;
    window.removeEventListener("focus", this.onFocus);
    if (this.interval) clearInterval(this.interval);
    if (this.timer) clearTimeout(this.timer);
    for (const w of this.watches.values()) w.cancel();
    this.watches.clear();
  }

  private set(next: Partial<GitChangesState>) {
    this.state = { ...this.state, ...next };
    for (const l of this.listeners) l();
  }

  /** Debounced: a burst of file events loads once. */
  soon() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), DEBOUNCE_MS);
  }

  async refresh() {
    if (this.closed) return;
    if (this.inflight) {
      this.again = true;
      return;
    }
    this.inflight = true;
    if (!this.state.data) this.set({ loading: true });
    try {
      const data = await this.client.gitChanges(this.worktreeId);
      if (this.closed) return;
      this.set({ data, error: null, loading: false, seq: this.state.seq + 1 });
      this.watch(data);
    } catch (e) {
      if (this.closed) return;
      this.set({ error: describeError(e), unsupported: isUnimplemented(e), loading: false });
    } finally {
      this.inflight = false;
      if (this.again && !this.closed) {
        this.again = false;
        void this.refresh();
      }
    }
  }

  private watch(data: GitChanges) {
    const want = new Set([this.root, joinPath(this.root, ".git")]);
    for (const c of allChanges(data)) {
      if (want.size >= MAX_DIR_WATCHES + 2) break;
      want.add(parentPath(joinPath(this.root, c.path)));
    }
    for (const [dir, sub] of this.watches) {
      if (want.has(dir)) continue;
      sub.cancel();
      this.watches.delete(dir);
    }
    for (const dir of want) {
      if (this.watches.has(dir)) continue;
      const sub = this.client.watchPath({ path: dir, recursive: false }, () => this.soon());
      // A folder that went away (or .git that is a file in a linked worktree): stop watching it quietly.
      sub.done.catch(() => this.watches.get(dir) === sub && this.watches.delete(dir));
      this.watches.set(dir, sub);
    }
  }
}

const entries = new Map<string, Entry>();
const none = () => () => {};

function key(machine: string, worktreeId: string) {
  return `${machine}/${worktreeId}`;
}

function acquire(client: AvenClient, machine: string, worktreeId: string, root: string): Entry {
  const k = key(machine, worktreeId);
  let e = entries.get(k);
  if (e && e.client !== client) {
    e.stop();
    entries.delete(k);
    e = undefined;
  }
  if (!e) {
    e = new Entry(client, worktreeId, root);
    entries.set(k, e);
    e.refs++;
    e.start();
    return e;
  }
  e.refs++;
  return e;
}

function release(machine: string, worktreeId: string, e: Entry) {
  e.refs--;
  if (e.refs > 0) return;
  e.stop();
  if (entries.get(key(machine, worktreeId)) === e) entries.delete(key(machine, worktreeId));
}

/** The worktree's changes; null client: not connected. */
export function useGitChanges(client: AvenClient | null, machine: string, worktreeId: string, root: string): GitChangesState & { refresh: () => void } {
  const k = key(machine, worktreeId);
  useEffect(() => {
    if (!client) return;
    const e = acquire(client, machine, worktreeId, root);
    return () => release(machine, worktreeId, e);
  }, [client, machine, worktreeId, root]);
  const subscribe = useCallback(
    (l: () => void) => {
      const e = entries.get(k);
      if (!e) return none();
      e.listeners.add(l);
      return () => void e.listeners.delete(l);
    },
    // Re-subscribe once the entry exists (after the effect above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [k, client],
  );
  const state = useSyncExternalStore(subscribe, () => (client ? (entries.get(k)?.state ?? initial) : initial));
  const refresh = useCallback(() => void entries.get(k)?.refresh(), [k]);
  return { ...state, refresh };
}

export function allChanges(d: GitChanges): GitChange[] {
  return [...d.conflicted, ...d.staged, ...d.unstaged, ...d.untracked];
}

/** Distinct paths with any change: the Changes tab's count. */
export function changedPaths(d: GitChanges): number {
  return new Set(allChanges(d).map((c) => c.path)).size;
}

/** For tests: forget every entry. */
export function resetGitChanges() {
  for (const e of entries.values()) e.stop();
  entries.clear();
}
