import { useEffect } from "react";

/**
 * Which terminals the owner can see right now: a session's pane is shown
 * (its tab in front in the open worktree, or the instant window showing
 * it) and the window has focus. Notices skip what is watched: the owner
 * sees the change happen. Session ids are random per daemon, so the id
 * alone names a terminal across machines.
 */
const shown = new Map<string, number>();
const listeners = new Set<() => void>();

function changed() {
  for (const l of listeners) l();
}

/** The window has focus and is not hidden (minimized, another space, locked). */
export function windowWatched(): boolean {
  const d = globalThis.document;
  if (!d) return false;
  return d.visibilityState !== "hidden" && d.hasFocus();
}

/** The owner is looking at this session's terminal now. */
export function isWatching(sessionId: string): boolean {
  return sessionId !== "" && (shown.get(sessionId) ?? 0) > 0 && windowWatched();
}

/** The sessions shown now, focused window or not. */
export function shownSessions(): string[] {
  return [...shown.keys()];
}

/** Called when a session is shown or hidden, or the window gains or loses focus. */
export function onWatchingChange(fn: () => void): () => void {
  listeners.add(fn);
  if (listeners.size === 1) {
    globalThis.addEventListener?.("focus", changed);
    globalThis.addEventListener?.("blur", changed);
    globalThis.document?.addEventListener("visibilitychange", changed);
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) {
      globalThis.removeEventListener?.("focus", changed);
      globalThis.removeEventListener?.("blur", changed);
      globalThis.document?.removeEventListener("visibilitychange", changed);
    }
  };
}

/** Marks a session's terminal as shown while visible is true. */
export function showSession(sessionId: string): () => void {
  shown.set(sessionId, (shown.get(sessionId) ?? 0) + 1);
  changed();
  return () => {
    const n = (shown.get(sessionId) ?? 1) - 1;
    if (n > 0) shown.set(sessionId, n);
    else shown.delete(sessionId);
    changed();
  };
}

/** TerminalPane and ChatView: this session counts as shown while its pane is visible. */
export function useShownSession(sessionId: string, visible: boolean): void {
  useEffect(() => (visible ? showSession(sessionId) : undefined), [sessionId, visible]);
}
