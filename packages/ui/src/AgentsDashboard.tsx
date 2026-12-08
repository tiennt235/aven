import { AgentStatus, type Agent } from "@aven/protocol";
import { StatusMark } from "./primitives/StatusBadge.js";
import { EmptyState, LoadingState } from "./primitives/States.js";
import type { MachineEntry } from "./fleet.js";
import { age, statusLabel, statusOrder, worktreeLabel } from "./model.js";
import type { StoreState } from "./store.js";

interface Row {
  machine: string;
  state: StoreState;
  agent: Agent;
}

/**
 * All agents on every connected machine, grouped by status, those waiting
 * on the user first. Each row names its machine when there is more than one.
 */
export function AgentsDashboard({
  entries,
  machineLabel,
  onOpen,
}: {
  entries: MachineEntry[];
  machineLabel: (machineId: string) => string;
  onOpen: (machineId: string, worktreeId: string, sessionId: string) => void;
}) {
  const rows: Row[] = entries.flatMap((e) => [...e.state.agents.values()].map((agent) => ({ machine: e.id, state: e.state, agent })));
  const multi = entries.length > 1;
  const groups = statusOrder
    .map((status) => ({
      status,
      rows: rows.filter((r) => r.agent.status === status).sort((a, b) => Number(b.agent.updatedAtUnixMs - a.agent.updatedAtUnixMs)),
    }))
    .filter((g) => g.rows.length > 0);
  const errors = entries.filter((e) => e.state.errors.agents);
  const loaded = entries.every((e) => e.state.loaded || !e.state.client);

  return (
    <div className="dashboard">
      {errors.map((e) => (
        <p key={e.id} className="quiet">
          {multi ? `${machineLabel(e.id)}: ` : ""}
          {e.state.errors.agents}
        </p>
      ))}
      {rows.length === 0 && errors.length === 0 ? (
        loaded ? (
          <EmptyState title="No agents running">Start one from a worktree with Start agent.</EmptyState>
        ) : (
          <LoadingState />
        )
      ) : null}
      {groups.map((g) => (
        <section key={g.status} className={`agent-group ${g.status === AgentStatus.NEEDS_INPUT ? "attention" : ""}`}>
          <h2>
            {statusLabel(g.status)} <span className="count">{g.rows.length}</span>
          </h2>
          <ul>
            {g.rows.map((r) => (
              <AgentRow key={`${r.machine}/${r.agent.id}`} row={r} machine={multi ? machineLabel(r.machine) : null} onOpen={onOpen} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function AgentRow({
  row: { machine: machineId, state, agent: a },
  machine,
  onOpen,
}: {
  row: Row;
  machine: string | null;
  onOpen: (machineId: string, worktreeId: string, sessionId: string) => void;
}) {
  const w = state.worktrees.get(a.worktreeId);
  const p = w ? state.projects.get(w.projectId) : undefined;
  return (
    <li>
      <button type="button" className={`agent-row ${machine !== null ? "with-machine" : ""}`} onClick={() => onOpen(machineId, a.worktreeId, a.sessionId)}>
        <StatusMark status={a.status} decorative />
        <span className="agent-kind">{a.kind}</span>
        {machine !== null ? <span className="agent-machine ellipsis">{machine}</span> : null}
        <span className="agent-where mono ellipsis">
          {a.instant ? `instant · ${a.cwd}` : (
            <>
              {p ? `${p.name} / ` : ""}
              {w ? worktreeLabel(w, p?.name) : a.worktreeId}
            </>
          )}
        </span>
        <span className="agent-detail ellipsis">
          {a.statusDetail || (a.prompt ? <span className="muted">“{a.prompt.split("\n")[0]}”</span> : null)}
        </span>
        <span className="agent-age muted" title={new Date(Number(a.updatedAtUnixMs)).toLocaleString()}>
          {age(a.updatedAtUnixMs)}
        </span>
      </button>
    </li>
  );
}
