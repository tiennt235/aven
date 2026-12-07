import { AgentStatus, type Agent } from "@aven/protocol";
import { age, statusClass, statusLabel, statusOrder, worktreeLabel } from "./model.js";
import type { StoreState } from "./store.js";

/** All agents on the daemon, grouped by status, those waiting on the user first. */
export function AgentsDashboard({
  state,
  onOpen,
}: {
  state: StoreState;
  onOpen: (worktreeId: string, sessionId: string) => void;
}) {
  const agents = [...state.agents.values()];
  const groups = statusOrder
    .map((status) => ({
      status,
      agents: agents
        .filter((a) => a.status === status)
        .sort((a, b) => Number(b.updatedAtUnixMs - a.updatedAtUnixMs)),
    }))
    .filter((g) => g.agents.length > 0);

  return (
    <div className="dashboard">
      {state.errors.agents ? <p className="quiet">{state.errors.agents}</p> : null}
      {!state.errors.agents && agents.length === 0 ? (
        <p className="quiet">{state.loaded ? "No agents running. Start one from a worktree." : "Loading…"}</p>
      ) : null}
      {groups.map((g) => (
        <section key={g.status} className={`agent-group ${g.status === AgentStatus.NEEDS_INPUT ? "attention" : ""}`}>
          <h2>
            {statusLabel(g.status)} <span className="count">{g.agents.length}</span>
          </h2>
          <ul>
            {g.agents.map((a) => (
              <AgentRow key={a.id} agent={a} state={state} onOpen={onOpen} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function AgentRow({
  agent: a,
  state,
  onOpen,
}: {
  agent: Agent;
  state: StoreState;
  onOpen: (worktreeId: string, sessionId: string) => void;
}) {
  const w = state.worktrees.get(a.worktreeId);
  const p = w ? state.projects.get(w.projectId) : undefined;
  return (
    <li>
      <button type="button" className="agent-row" onClick={() => onOpen(a.worktreeId, a.sessionId)}>
        <span className={`dot ${statusClass(a.status)}`} aria-hidden />
        <span className="agent-kind">{a.kind}</span>
        <span className="agent-where mono ellipsis">
          {p ? `${p.name} / ` : ""}
          {w ? worktreeLabel(w) : a.worktreeId}
        </span>
        <span className="agent-detail ellipsis">
          {a.statusDetail || (a.prompt ? <span className="muted">“{a.prompt}”</span> : null)}
        </span>
        <span className="agent-age muted" title={new Date(Number(a.updatedAtUnixMs)).toLocaleString()}>
          {age(a.updatedAtUnixMs)}
        </span>
      </button>
    </li>
  );
}
