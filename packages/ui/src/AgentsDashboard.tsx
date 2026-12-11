import { useState, type KeyboardEvent } from "react";
import { AgentStatus, type Agent } from "@aven/protocol";
import { SkipsPromptsMark } from "./agents/SkipsPrompts.js";
import { RestartActions } from "./agents/Restart.js";
import { moveFocus } from "./primitives/focus.js";
import { StatusBadge, StatusMark } from "./primitives/StatusBadge.js";
import { EmptyState, ErrorState, LoadingState } from "./primitives/States.js";
import type { MachineEntry } from "./fleet.js";
import { age, statusOrder, subagentsLabel, worktreeBranch, worktreeLabel } from "./model.js";
import type { StoreState } from "./store.js";
import { KindIcon } from "./kinds/kindIcons.js";
import { kindLabel } from "./kinds/kindLabel.js";
import { ICON } from "./icons.js";

interface Row {
  key: string;
  machine: string;
  state: StoreState;
  agent: Agent;
}

/** A finished agent's running time ends at its last update; a live one's is still counting. */
const ENDED = new Set([AgentStatus.DONE, AgentStatus.ERROR]);

export function runningTime(a: Agent, now = Date.now()): string {
  const end = ENDED.has(a.status) ? Number(a.updatedAtUnixMs) : now;
  return age(a.startedAtUnixMs, end);
}

/**
 * All agents on every connected machine, grouped by status, those waiting
 * on the user first. The rows are one list for the keyboard: Up/Down/Home/End
 * move between them (one row in the Tab order), Enter opens the agent in its
 * worktree. An ended agent's row has Restart and Resume conversation, in the
 * Tab order while its row is the current one.
 */
export function AgentsDashboard({
  entries,
  machineLabel,
  onOpen,
  onRestart,
}: {
  entries: MachineEntry[];
  machineLabel: (machineId: string) => string;
  onOpen: (machineId: string, worktreeId: string, sessionId: string) => void;
  /** Restart (or resume) an ended agent; resolves when the call is done. */
  onRestart?: (machineId: string, agentId: string, resume: boolean) => Promise<unknown>;
}) {
  const rows: Row[] = entries.flatMap((e) =>
    [...e.state.agents.values()].map((agent) => ({ key: `${e.id}/${agent.id}`, machine: e.id, state: e.state, agent })),
  );
  const groups = statusOrder
    .map((status) => ({
      status,
      rows: rows.filter((r) => r.agent.status === status).sort((a, b) => Number(b.agent.updatedAtUnixMs - a.agent.updatedAtUnixMs)),
    }))
    .filter((g) => g.rows.length > 0);
  const ordered = groups.flatMap((g) => g.rows);
  const errors = entries.filter((e) => e.state.errors.agents);
  const loaded = entries.every((e) => e.state.loaded || !e.state.client);
  const multi = entries.length > 1;

  /** The row that takes Tab focus; the first one until the user moves. */
  const [current, setCurrent] = useState<string | null>(null);
  const tabStop = ordered.some((r) => r.key === current) ? current : (ordered[0]?.key ?? null);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>(".agent-row")];
    if (moveFocus(items, e.key, true)) e.preventDefault();
  };

  return (
    <div className="dashboard">
      {errors.map((e) => (
        <ErrorState key={e.id} message={`${multi ? `${machineLabel(e.id)}: ` : ""}${e.state.errors.agents}`} />
      ))}
      {rows.length === 0 && errors.length === 0 ? (
        loaded ? (
          <EmptyState title="No agents running">Start one from a worktree with Start agent.</EmptyState>
        ) : (
          <LoadingState />
        )
      ) : null}
      {groups.length > 0 ? (
        <div className="agent-groups" onKeyDown={onKeyDown}>
          {groups.map((g) => (
            <section
              key={g.status}
              className={`agent-group ${g.status === AgentStatus.NEEDS_INPUT ? "attention" : ""}`}
              aria-labelledby={`agent-group-${g.status}`}
            >
              <h2 id={`agent-group-${g.status}`}>
                <StatusBadge status={g.status} /> <span className="count">{g.rows.length}</span>
              </h2>
              <ul>
                {g.rows.map((r) => (
                  <AgentRow
                    key={r.key}
                    row={r}
                    machine={machineLabel(r.machine)}
                    tabbable={r.key === tabStop}
                    onFocus={() => setCurrent(r.key)}
                    onOpen={onOpen}
                    onRestart={onRestart}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function AgentRow({
  row: { machine: machineId, state, agent: a },
  machine,
  tabbable,
  onFocus,
  onOpen,
  onRestart,
}: {
  row: Row;
  machine: string;
  tabbable: boolean;
  onFocus: () => void;
  onOpen: (machineId: string, worktreeId: string, sessionId: string) => void;
  onRestart?: (machineId: string, agentId: string, resume: boolean) => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const w = state.worktrees.get(a.worktreeId);
  const p = w ? state.projects.get(w.projectId) : undefined;
  const where = a.instant ? "instant" : `${p ? `${p.name} / ` : ""}${w ? worktreeLabel(w, p?.name) : ""}`;
  const started = new Date(Number(a.startedAtUnixMs)).toLocaleString();
  const name = `${a.title || a.profile || kindLabel(a.kind, state.agentKinds)} · ${where}`;
  const restart = (resume: boolean) => {
    if (!onRestart) return;
    setBusy(true);
    void onRestart(machineId, a.id, resume).finally(() => setBusy(false));
  };
  return (
    <li className="agent-item">
      <button
        type="button"
        className="agent-row"
        tabIndex={tabbable ? 0 : -1}
        onFocus={onFocus}
        onClick={() => onOpen(machineId, a.worktreeId, a.sessionId)}
      >
        <StatusMark status={a.status} decorative />
        <span className="agent-kind ellipsis">
          <KindIcon kind={a.kind} size={ICON.sm} />
          {a.title ? (
            <span title={`${kindLabel(a.kind, state.agentKinds)}${a.profile ? ` · ${a.profile}` : ""}`}>{a.title}</span>
          ) : (
            <>
              {kindLabel(a.kind, state.agentKinds)}
              {a.profile ? <span className="muted"> · {a.profile}</span> : null}
            </>
          )}{" "}
          <SkipsPromptsMark agent={a} />
        </span>
        <span className="agent-where mono ellipsis" title={a.instant ? a.cwd : w ? worktreeBranch(w) || w.path : undefined}>
          {where}
          {a.instant && a.cwd ? <span className="muted"> · {a.cwd}</span> : null}
        </span>
        <span className="agent-machine ellipsis">{machine}</span>
        <span className="agent-detail ellipsis" title={a.statusDetail || undefined}>
          {a.runningSubagents > 0 ? <span className="agent-subagents">{subagentsLabel(a.runningSubagents)}</span> : null}
          {a.statusDetail || (a.prompt ? <span className="muted">“{a.prompt.split("\n")[0]}”</span> : null)}
        </span>
        <span className="agent-age muted" title={`Started ${started}`} aria-label={`running ${runningTime(a)}`}>
          {runningTime(a)}
        </span>
      </button>
      {onRestart ? <RestartActions agent={a} name={name} busy={busy || !state.client} tabbable={tabbable} onRestart={restart} /> : null}
    </li>
  );
}
