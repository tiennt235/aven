import { useState } from "react";
import { Square } from "lucide-react";
import { AgentStatus, DispatchStatus, type Dispatch } from "@aven/protocol";
import { describeError } from "../errors.js";
import { agentStatusText, statusLabel } from "../model.js";
import { IconButton } from "../primitives/IconButton.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import type { Store, StoreState } from "../store.js";
import "./orchestration.css";

/**
 * The workers agents in a worktree started (`aven orchestration
 * worker-start`): running ones, and finished ones while their own worktree
 * is still there. Newest first.
 */
export function workersOf(state: StoreState, worktreeId: string): Dispatch[] {
  const out: Dispatch[] = [];
  for (const d of state.dispatches.values()) {
    const coord = d.coordinatorAgentId ? state.agents.get(d.coordinatorAgentId) : undefined;
    const home = coord ? coord.worktreeId : state.sessions.get(d.coordinatorSessionId)?.worktreeId;
    if (home !== worktreeId) continue;
    const running = d.status === DispatchStatus.RUNNING;
    if (running || (d.worktreeId !== worktreeId && state.worktrees.has(d.worktreeId))) out.push(d);
  }
  return out.sort((a, b) => Number(b.createdAtUnixMs - a.createdAtUnixMs));
}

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

/**
 * Worker rows under a worktree row of the sidebar tree: the worker's status
 * mark and task title, opening its worktree; Stop while it runs.
 */
export function WorkerRows({
  store,
  state,
  workers,
  worktreeLabel,
  onOpen,
}: {
  store: Store;
  state: StoreState;
  workers: Dispatch[];
  /** The worker's worktree, as the tree names it. */
  worktreeLabel: (worktreeId: string) => string;
  onOpen: (d: Dispatch) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  if (workers.length === 0) return null;
  return (
    <ul className="tree workers" aria-label="Workers">
      {workers.map((d) => {
        const st = workerStatus(state, d);
        const where = worktreeLabel(d.worktreeId);
        const facts = [`Worker: ${d.taskTitle}`, st.text, `Worktree: ${where}`, d.summary].filter(Boolean).join("\n");
        return (
          <li key={d.id} className="worker-item">
            <button type="button" className="nav-row worker" data-rk={`d:${d.id}`} title={facts} onClick={() => onOpen(d)}>
              <StatusMark status={st.status} small label={`Worker ${st.text}`} />
              <span className="grow ellipsis">{d.taskTitle}</span>
            </button>
            {d.status === DispatchStatus.RUNNING ? (
              <IconButton
                icon={Square}
                iconSize={12}
                className="worker-stop"
                label={`Stop worker "${d.taskTitle}"`}
                disabled={!state.client}
                onClick={() => {
                  setError(null);
                  store.stopDispatch(d.id).catch((e: unknown) => setError(`Could not stop the worker: ${describeError(e)}`));
                }}
              />
            ) : null}
          </li>
        );
      })}
      {error ? (
        <li className="form-error worker-error" role="alert">
          {error}
        </li>
      ) : null}
    </ul>
  );
}
