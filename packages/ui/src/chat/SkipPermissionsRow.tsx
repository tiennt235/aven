import { Check } from "lucide-react";
import type { AgentChatState } from "@aven/protocol";
import { Icon, ICON } from "../icons.js";

export const SKIP_MODE = "bypassPermissions";

/** Why "Skip permissions" cannot be picked for this agent, "" when it can (or it is the mode now). */
export function skipUnavailable(st: Pick<AgentChatState, "permissionMode" | "skipPermissionsUnavailable">): string {
  if (st.permissionMode === SKIP_MODE || !st.skipPermissionsUnavailable) return "";
  return "Not in this session: Claude Code offers it only when started with --dangerously-skip-permissions.";
}

/**
 * The mode popover's "Skip permissions" row, under Ask Edits Auto Plan: Claude Code's bypassPermissions, the mode Aven
 * starts agents in by default. A row of its own (as a model is) since it is not a step along the others: it never asks.
 */
export function SkipPermissionsRow({ st, disabled, onPick }: { st: AgentChatState; disabled: boolean; onPick: () => void }) {
  const on = st.permissionMode === SKIP_MODE;
  const why = skipUnavailable(st);
  return (
    <>
      <button type="button" className={`chat-mode-model ${on ? "on" : ""}`} aria-pressed={on} disabled={disabled || Boolean(why)} aria-describedby={why ? "chat-skip-why" : undefined} onClick={() => !on && onPick()}>
        <span>
          <b>Skip permissions</b> <span className="chat-mode-note">never asks</span>
        </span>
        {on ? <Icon icon={Check} size={ICON.sm} /> : null}
      </button>
      {why ? (
        <span className="chat-mode-note chat-mode-why" id="chat-skip-why">
          {why}
        </span>
      ) : null}
    </>
  );
}
