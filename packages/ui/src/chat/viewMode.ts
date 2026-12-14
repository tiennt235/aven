import { useSyncExternalStore } from "react";

/** How an agent tab shows its session. */
export type AgentView = "chat" | "terminal";

/**
 * The view each agent tab was switched to, by session id, for this window's life. A tab never switched shows the
 * default: the chat on phones, the terminal on desktop (docs/chat.md).
 */
const chosen = new Map<string, AgentView>();
const listeners = new Set<() => void>();
let version = 0;

export function agentView(sessionId: string, phone: boolean): AgentView {
  return chosen.get(sessionId) ?? (phone ? "chat" : "terminal");
}

export function setAgentView(sessionId: string, v: AgentView): void {
  chosen.set(sessionId, v);
  version++;
  for (const l of listeners) l();
}

/** Re-renders when any tab's view changes. */
export function useAgentViews(): number {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => version,
  );
}

/** Tests: forget every choice. */
export function resetAgentViews(): void {
  chosen.clear();
  version++;
}
