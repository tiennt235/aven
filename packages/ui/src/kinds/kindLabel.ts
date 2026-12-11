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

/** Short state of an agent CLI that is not installed, for captions and menu rows: "Codex: not installed". */
export function notInstalledLabel(name: string): string {
  return `${name}: not installed`;
}

/** The detail behind it, for a tooltip or aria-description: "codex is not on PATH on devbox". */
export function notInstalledDetail(command: string, machine?: string): string {
  return `${command} is not on PATH${machine ? ` on ${machine}` : ""}`;
}
