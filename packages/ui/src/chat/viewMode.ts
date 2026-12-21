import { useSyncExternalStore } from "react";

/** How an agent tab shows its session. */
export type AgentView = "chat" | "terminal";

/**
 * The view each agent tab was switched to, by session id, per device. A tab never switched shows the chat, on
 * every device (docs/chat.md); only tabs switched to the terminal are kept. In localStorage, so a reload keeps a
 * tab switched to the terminal as the terminal. Each entry remembers its worktree, and a worktree view drops the
 * entries of its sessions that went away (pruneAgentViews); past MAX entries the oldest go.
 */
const KEY = "aven.agentViews";
const MAX = 200;
type Entry = { v: "terminal"; wt: string };
let chosen = load();
const listeners = new Set<() => void>();
let version = 0;

function load(): Map<string, Entry> {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    const obj = raw ? (JSON.parse(raw) as unknown) : null;
    const out = new Map<string, Entry>();
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
    for (const [id, e] of Object.entries(obj as Record<string, unknown>)) {
      const wt = (e as { wt?: unknown } | null)?.wt;
      if ((e as { v?: unknown } | null)?.v === "terminal") out.set(id, { v: "terminal", wt: typeof wt === "string" ? wt : "" });
    }
    return out;
  } catch {
    return new Map();
  }
}

function save(): void {
  while (chosen.size > MAX) chosen.delete(chosen.keys().next().value!);
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(Object.fromEntries(chosen)));
  } catch {
    // Private mode or no storage: keep it for this run.
  }
  version++;
  for (const l of listeners) l();
}

export function agentView(sessionId: string): AgentView {
  return chosen.get(sessionId)?.v ?? "chat";
}

/** Show the session's tab as v; worktreeId is the session's worktree, for pruning. */
export function setAgentView(sessionId: string, v: AgentView, worktreeId = ""): void {
  if (agentView(sessionId) === v) return;
  chosen.delete(sessionId);
  if (v === "terminal") chosen.set(sessionId, { v, wt: worktreeId });
  save();
}

/** Forget the choices of worktreeId's sessions that are no longer listed (ended and closed). */
export function pruneAgentViews(worktreeId: string, live: ReadonlySet<string>): void {
  let changed = false;
  for (const [id, e] of chosen) {
    if (e.wt !== worktreeId || live.has(id)) continue;
    chosen.delete(id);
    changed = true;
  }
  if (changed) save();
}

/** Re-renders when any tab's view changes. */
export function useAgentViews(): number {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => version,
  );
}

/** Tests: read the stored choices again, as a reload would. */
export function reloadAgentViews(): void {
  chosen = load();
  version++;
}

/** Tests: forget every choice. */
export function resetAgentViews(): void {
  chosen = new Map();
  try {
    globalThis.localStorage?.removeItem(KEY);
  } catch {
    // No storage.
  }
  version++;
}
