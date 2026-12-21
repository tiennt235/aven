import { AgentStatus, type Agent } from "@aven/protocol";
import { KindIcon } from "../kinds/kindIcons.js";
import { ICON } from "../icons.js";
import { agentStatusText } from "../model.js";
import { SKIPS_PROMPTS_TIP } from "./SkipsPrompts.js";

/**
 * The status word an agent tab shows: only "needs input", the one state that asks something of the user. Idle,
 * working, done carry nothing the tab needs to say (the sidebar and the pane do); "" for them.
 */
export function tabStatusCue(agent: Pick<Agent, "status">): string {
  return agent.status === AgentStatus.NEEDS_INPUT ? "needs input" : "";
}

/** The tab's tooltip lines after its command: "idle · 2 sub-agents", "Skips permission prompts: runs commands…". */
export function agentTabFacts(agent: Pick<Agent, "status" | "runningSubagents" | "skipPermissions">): string[] {
  return [agentStatusText(agent), agent.skipPermissions ? SKIPS_PROMPTS_TIP : ""].filter(Boolean);
}

/**
 * An agent tab's content: the product's mark and the session title, plus "needs input" while it waits. No status dot,
 * no status word, no shield: the accessible name ("Fix the login bug, idle, skips permission prompts") and the
 * tooltip still carry the status and the skip-permissions fact.
 */
export function AgentTabLabel({ agent, label }: { agent: Agent; label: string }) {
  const cue = tabStatusCue(agent);
  const spoken = [agentStatusText(agent), agent.skipPermissions ? "skips permission prompts" : ""].filter(Boolean).join(", ");
  return (
    <>
      <span className="tab-glyph" aria-hidden>
        <KindIcon kind={agent.kind} size={ICON.sm} />
      </span>
      <span className="tab-title">{label}</span>
      {cue ? (
        <span className="tab-status attention" aria-hidden>
          {cue}
        </span>
      ) : null}
      {spoken ? <span className="visually-hidden">{`, ${spoken}`}</span> : null}
    </>
  );
}
