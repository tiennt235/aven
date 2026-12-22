import { Check } from "lucide-react";
import type { AgentChatState } from "@aven/protocol";
import { Icon, ICON } from "../icons.js";
import { modelFamily, modelLabel } from "./model.js";

export interface ModelChoice {
  /** What set_agent_chat_mode takes; "" for the current model when no alias picks it. */
  alias: string;
  label: string;
  note: string;
  /** The agent runs it now. */
  on: boolean;
}

/** Offered when the daemon does not know the CLI's models: Claude Code's aliases, no versions (they would go stale). */
const ALIASES = [
  { alias: "opus", label: "Opus", note: "most capable" },
  { alias: "sonnet", label: "Sonnet", note: "faster, uses less" },
  { alias: "haiku", label: "Haiku", note: "quickest" },
];

/**
 * The picker's rows: the CLI's own models (AgentChatState.models), one per alias. The current model is always a row
 * with its exact version: an older one of a family (a session from before an update) goes under the newest, which
 * can then be picked.
 */
export function modelChoices(st: Pick<AgentChatState, "model" | "models">): ModelChoice[] {
  const now = modelLabel(st.model);
  const family = modelFamily(st.model);
  // "opus" alone: set from the chat, the CLI's answer not read. The alias's row is the current one.
  const bare = now.toLowerCase() === family;
  if (st.models.length === 0) {
    const rows = ALIASES.map((c) => ({ ...c, label: c.alias === family ? now : c.label, on: c.alias === family }));
    return !now || rows.some((r) => r.on) ? rows : [{ alias: "", label: now, note: "", on: true }, ...rows];
  }
  const rows = st.models.map((m) => ({ alias: m.alias, label: m.name, note: m.badge || m.description, on: m.name === now || (bare && m.alias === family) }));
  if (!now || rows.some((r) => r.on)) return rows;
  const at = rows.findIndex((r) => r.alias === family) + 1;
  return [...rows.slice(0, at), { alias: "", label: now, note: "", on: true }, ...rows.slice(at)];
}

/** The mode popover's Model rows. */
export function ModelRows({ st, disabled, onPick }: { st: AgentChatState; disabled: boolean; onPick: (alias: string) => void }) {
  return modelChoices(st).map((c) => (
    <button key={c.alias || "current"} type="button" className={`chat-mode-model ${c.on ? "on" : ""}`} aria-pressed={c.on} disabled={disabled} onClick={() => !c.on && onPick(c.alias)}>
      <span>
        <b>{c.label}</b> {c.note ? <span className="chat-mode-note">{c.note}</span> : null}
      </span>
      {c.on ? <Icon icon={Check} size={ICON.sm} /> : null}
    </button>
  ));
}
