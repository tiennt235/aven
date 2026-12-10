import type { AgentKind } from "@aven/protocol";

/** Display names of the kinds Aven knows, and of the new-tab menu's terminal and browser. */
const NAMES: Record<string, string> = {
  terminal: "Terminal",
  browser: "Browser tab",
  shell: "Shell command",
  "claude-code": "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
};

/**
 * The one display name of an agent kind id, wherever a kind shows as text: "Claude Code", never
 * "claude-code". A kind Aven does not know takes the daemon's displayName when the caller has the
 * machine's kinds, and its id as the last resort.
 */
export function kindLabel(id: string, kinds?: readonly AgentKind[] | null): string {
  return NAMES[id] ?? (kinds?.find((k) => k.id === id)?.displayName || id);
}
