import { useSyncExternalStore } from "react";

/**
 * Sessions this client shows in a mounted terminal ("open here"). The
 * daemon has no attach count (audit R3), so "detached" in the Sessions
 * table means only that this window has no terminal for it; another client
 * may still have one.
 */
const open = new Map<string, number>();
const listeners = new Set<() => void>();
let snapshot: ReadonlySet<string> = new Set();

function changed() {
  snapshot = new Set(open.keys());
  for (const l of listeners) l();
}

/** Marks sessionId open here; call the returned function on unmount. */
export function markOpen(sessionId: string): () => void {
  open.set(sessionId, (open.get(sessionId) ?? 0) + 1);
  changed();
  return () => {
    const n = (open.get(sessionId) ?? 1) - 1;
    if (n > 0) open.set(sessionId, n);
    else open.delete(sessionId);
    changed();
  };
}

export function useOpenSessions(): ReadonlySet<string> {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => snapshot,
    () => snapshot,
  );
}
