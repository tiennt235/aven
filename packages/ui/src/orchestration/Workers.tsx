import { AgentStatus, DispatchStatus, type Dispatch } from "@aven/protocol";
import { agentStatusText, statusLabel } from "../model.js";
import type { StoreState } from "../store.js";

/** What a worker's mark shows: the live agent while it runs, else how the dispatch ended. */
export function workerStatus(state: StoreState, d: Dispatch): { status: AgentStatus; text: string } {
  switch (d.status) {
    case DispatchStatus.DONE:
      return { status: AgentStatus.DONE, text: "reported done" };
    case DispatchStatus.FAILED:
      return { status: AgentStatus.ERROR, text: "failed" };
    case DispatchStatus.STOPPED:
      return { status: AgentStatus.DONE, text: "stopped" };
  }
  const a = state.agents.get(d.workerAgentId);
  return a ? { status: a.status, text: agentStatusText(a) } : { status: AgentStatus.STARTING, text: statusLabel(AgentStatus.STARTING) };
}
