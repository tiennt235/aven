/** An instant-session kind another part of the app can ask for. */
export type InstantKind = "terminal" | "claude-code" | "codex";

type Listener = (kind: InstantKind) => void;
const listeners = new Set<Listener>();

/**
 * Starts an instant session of `kind` the way the instant window's own
 * buttons do (same cwd, same settings). No-op when the window is not mounted.
 */
export function requestInstant(kind: InstantKind): void {
  for (const l of listeners) l(kind);
}

export function onInstantRequest(l: Listener): () => void {
  listeners.add(l);
  return () => void listeners.delete(l);
}
