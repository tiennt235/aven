import { useSyncExternalStore } from "react";

/**
 * Worktree terminal tabs closed with "Keep running in background": the
 * session keeps running and stays in Home › Sessions, but this window shows
 * no tab for it until it is opened again (Home, palette, Agents). Per
 * device, in localStorage, so a reload keeps them hidden.
 */
const KEY = "aven.hiddenTabs";
/** Old ids of sessions long gone are dropped past this many. */
const MAX = 200;
const subs = new Set<() => void>();
let current: ReadonlySet<string> = load();

function load(): ReadonlySet<string> {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function save(next: ReadonlySet<string>) {
  current = next;
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify([...next].slice(-MAX)));
  } catch {
    // Private mode or no storage: keep it for this run.
  }
  subs.forEach((cb) => cb());
}

export function hideTab(sessionId: string): void {
  if (!current.has(sessionId)) save(new Set([...current, sessionId]));
}

/** Show the session's tab again; a no-op when it is not hidden. */
export function showTab(sessionId: string): void {
  if (!current.has(sessionId)) return;
  const next = new Set(current);
  next.delete(sessionId);
  save(next);
}

export function hiddenTabs(): ReadonlySet<string> {
  return current;
}

/** Tests: forget every hidden tab. */
export function resetHiddenTabs(): void {
  save(new Set());
}

export function useHiddenTabs(): ReadonlySet<string> {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    hiddenTabs,
    hiddenTabs,
  );
}
