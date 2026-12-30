import type { Agent } from "@aven/protocol";
import { formatTime } from "../files.js";
import { agentName, worktreeLabel } from "../model.js";
import type { StoreState } from "../store.js";
import { agentEnded, canResume } from "./Restart.js";

/** Another agent stopped it (Agent.stoppedByAgentId): the daemon kept its tab for the user. */
export const stoppedByAgent = (a: Pick<Agent, "status" | "stoppedByAgentId"> | undefined): boolean => Boolean(a && agentEnded(a) && a.stoppedByAgentId);

/** Who stopped it: "Claude Code in KBP · main"; less where the agent, its worktree or its project is gone. */
export function stopperName(a: Pick<Agent, "stoppedByAgentId">, state: StoreState): string {
  const by = state.agents.get(a.stoppedByAgentId);
  if (!by) return "another agent";
  const name = agentName(by);
  const wt = state.worktrees.get(by.worktreeId);
  if (!wt) return name;
  const project = state.projects.get(wt.projectId)?.name;
  return `${name} in ${[project, worktreeLabel(wt, project)].filter(Boolean).join(" · ")}`;
}

/** The ended banner's text for an agent another agent stopped: who and when, then that nothing is lost. */
export function StoppedBy({ agent, state }: { agent: Agent; state: StoreState }) {
  const task = state.agents.get(agent.stoppedByAgentId)?.title.trim();
  return (
    <span className="stopped-by">
      <span title={task || undefined}>
        Stopped by {stopperName(agent, state)}
        {agent.stoppedAtUnixMs ? <span className="muted"> · {formatTime(agent.stoppedAtUnixMs)}</span> : null}
      </span>
      {canResume(agent) ? <span className="muted">Its conversation is saved.</span> : null}
    </span>
  );
}
