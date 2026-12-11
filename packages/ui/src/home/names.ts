import type { Agent, AgentKind } from "@aven/protocol";
import { kindLabel } from "../profiles/draft.js";

/**
 * An agent kind's display name: "Claude Code", not "claude-code". The known CLIs by their product names,
 * else the name the machine's daemon reports, else the id.
 */
export function kindName(kind: string, kinds?: readonly AgentKind[]): string {
  const known = kindLabel(kind);
  if (known !== kind) return known;
  return kinds?.find((k) => k.id === kind)?.displayName || kind;
}

/** What an agent is called on Home: its title (name, CLI session title, first prompt), else its profile's name, else its kind's display name. */
export function agentName(a: Agent, kinds?: readonly AgentKind[]): string {
  return a.title || a.profile || kindName(a.kind, kinds);
}
