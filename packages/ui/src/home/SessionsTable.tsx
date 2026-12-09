import { useState } from "react";
import { AgentStatus, SessionState, type Agent, type Session } from "@aven/protocol";
import { RestartActions, agentEnded } from "../agents/Restart.js";
import { useOpenSessions } from "../attached.js";
import type { MachineEntry } from "../fleet.js";
import { age, sessionLabel, statusLabel, worktreeLabel } from "../model.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import { useRovingRows } from "../primitives/rovingRows.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import type { Store } from "../store.js";
import { useAction } from "../useAction.js";

export interface SessionRow {
  machine: string;
  session: Session;
  agent: Agent;
  /** Agent kind id, for the kind filter. */
  kind: string;
  /** Agent kind or profile. */
  name: string;
  projectId: string;
  /** "project / worktree", or "instant". */
  where: string;
  running: boolean;
}

/**
 * Every agent session on every connected machine, worktree and instant
 * alike: the ones that need the user first, then running ones, then exited
 * ones, newest first within each group. Plain
 * shells are left out (the worktree tab strip and the palette list them).
 */
export function sessionRows(entries: MachineEntry[]): SessionRow[] {
  const rank = (r: SessionRow) => (!r.running ? 2 : r.agent.status === AgentStatus.NEEDS_INPUT ? 0 : 1);
  return entries
    .flatMap((e) =>
      [...e.state.sessions.values()].flatMap((s): SessionRow[] => {
        const agent = s.agentId ? e.state.agents.get(s.agentId) : undefined;
        if (!agent) return [];
        const wt = s.worktreeId ? e.state.worktrees.get(s.worktreeId) : undefined;
        const project = wt ? e.state.projects.get(wt.projectId) : undefined;
        return [
          {
            machine: e.id,
            session: s,
            agent,
            kind: agent.kind,
            name: sessionLabel(s, agent),
            projectId: wt?.projectId ?? "",
            where: s.instant || !wt ? "instant" : `${project?.name ?? "project"} / ${worktreeLabel(wt, project?.name)}`,
            running: s.state !== SessionState.EXITED,
          },
        ];
      }),
    )
    .sort((a, b) => rank(a) - rank(b) || Number(b.session.createdAtUnixMs - a.session.createdAtUnixMs) || a.session.id.localeCompare(b.session.id));
}

type Filter = { machine: string; project: string; kind: string; state: "" | "running" | "exited" };
const ALL: Filter = { machine: "*", project: "*", kind: "", state: "" };

/** A row's state in words: the agent's status while its session runs, else how it exited. */
function stateText(r: SessionRow): string {
  if (!r.running) return `exited ${r.session.exitCode}`;
  return r.agent.status === AgentStatus.NEEDS_INPUT ? "needs you" : statusLabel(r.agent.status);
}

/**
 * Home's Agents card: every agent (worktree and instant) on every machine,
 * with filters. "Open here" means this window shows the session in a
 * terminal; the daemon has no attach count, so "detached" is only about
 * this client (audit R3).
 */
export function SessionsTable({
  entries,
  machineLabel,
  storeOf,
  onOpen,
  onAll,
  onRestart,
}: {
  entries: MachineEntry[];
  machineLabel: (machineId: string) => string;
  storeOf: (machineId: string) => Store;
  onOpen: (machineId: string, worktreeId: string, sessionId: string) => void;
  /** Opens the Agents page. */
  onAll?: () => void;
  /** Restart or resume an exited session's ended agent. */
  onRestart?: (machineId: string, agentId: string, resume: boolean) => Promise<unknown>;
}) {
  const [filter, setFilter] = useState<Filter>(ALL);
  const here = useOpenSessions();
  const action = useAction();
  const roving = useRovingRows<HTMLTableSectionElement>();
  const all = sessionRows(entries);
  const multi = entries.length > 1;
  const projects = new Map<string, string>();
  for (const e of entries) for (const p of e.state.projects.values()) projects.set(`${e.id}/${p.id}`, multi ? `${p.name} (${machineLabel(e.id)})` : p.name);

  const rows = all.filter(
    (r) =>
      (filter.machine === "*" || r.machine === filter.machine) &&
      (filter.project === "*" || `${r.machine}/${r.projectId}` === filter.project || (filter.project === "instant" && r.where === "instant")) &&
      (!filter.kind || r.kind === filter.kind) &&
      (!filter.state || (filter.state === "running") === r.running),
  );
  const exited = rows.filter((r) => !r.running);
  const loading = entries.some((e) => e.state.client && !e.state.loaded);
  const errors = entries.filter((e) => e.state.errors.sessions).map((e) => `${machineLabel(e.id)}: ${e.state.errors.sessions}`);

  const end = (r: SessionRow) => action.run(() => storeOf(r.machine).killSession(r.session.id, false));
  const clear = (list: SessionRow[]) => action.run(() => Promise.all(list.map((r) => storeOf(r.machine).killSession(r.session.id, true))));
  const open = (r: SessionRow) => onOpen(r.machine, r.session.worktreeId, r.session.id);
  const set = (p: Partial<Filter>) => setFilter((f) => ({ ...f, ...p }));
  const kinds = new Map<string, string>();
  for (const r of all) if (!kinds.has(r.kind)) kinds.set(r.kind, entries.find((e) => e.id === r.machine)?.state.agentKinds?.find((k) => k.id === r.kind)?.displayName || r.kind);

  return (
    <section className="panel sessions" aria-labelledby="sessions-h">
      <div className="panel-head">
        <h2 id="sessions-h">Agents</h2>
        {onAll ? (
          <button type="button" className="link" onClick={onAll}>
            All agents
          </button>
        ) : null}
      </div>
      <div className="panel-head">
        <div className="filters" role="group" aria-label="Filter agents">
          {multi ? (
            <select className="input small" aria-label="Machine" value={filter.machine} onChange={(e) => set({ machine: e.target.value })}>
              <option value="*">All machines</option>
              {entries.map((e) => (
                <option key={e.id} value={e.id}>
                  {machineLabel(e.id)}
                </option>
              ))}
            </select>
          ) : null}
          <select className="input small" aria-label="Project" value={filter.project} onChange={(e) => set({ project: e.target.value })}>
            <option value="*">All projects</option>
            {[...projects].map(([k, name]) => (
              <option key={k} value={k}>
                {name}
              </option>
            ))}
            <option value="instant">Instant</option>
          </select>
          {kinds.size > 1 ? (
            <select className="input small" aria-label="Agent" value={filter.kind} onChange={(e) => set({ kind: e.target.value })}>
              <option value="">All agents</option>
              {[...kinds].map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          ) : null}
          <select className="input small" aria-label="State" value={filter.state} onChange={(e) => set({ state: e.target.value as Filter["state"] })}>
            <option value="">Running and exited</option>
            <option value="running">Running</option>
            <option value="exited">Exited</option>
          </select>
          <button type="button" className="btn ghost small-btn" disabled={exited.length === 0 || action.busy} onClick={() => clear(exited)}>
            Clear exited{exited.length ? ` (${exited.length})` : ""}
          </button>
        </div>
      </div>
      {errors.map((e) => (
        <ErrorState key={e} message={e} />
      ))}
      {action.error ? <ErrorState message={action.error} /> : null}
      {rows.length === 0 ? (
        loading ? (
          <LoadingState label="Loading agents…" />
        ) : (
          <EmptyState>{all.length === 0 ? "No agents yet. Start one in a worktree (its tab strip's +) or as an instant session." : "No agents match these filters."}</EmptyState>
        )
      ) : (
        <div className="table-scroll">
          <table className="table sessions-table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>Where</th>
                {multi ? <th className="col-machine">Machine</th> : null}
                <th className="col-here" title="Whether this window shows the session in a terminal">Here</th>
                <th className="col-age num">Started</th>
                <th className="col-state">State</th>
                <th className="col-actions">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody {...roving}>
              {rows.map((r) => {
                const s = r.session;
                const label = `${r.name} · ${r.where}`;
                return (
                  <tr
                    key={`${r.machine}/${s.id}`}
                    data-row={`${r.machine}/${s.id}`}
                    tabIndex={-1}
                    aria-label={label}
                    className={`${r.running ? "" : "exited"} ${r.running && r.agent.status === AgentStatus.NEEDS_INPUT ? "needs" : ""}`.trim() || undefined}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && e.target === e.currentTarget) open(r);
                    }}
                  >
                    <td>
                      <span className="session-name">{r.name}</span>
                    </td>
                    <td className="where-cell" title={s.cwd}>
                      <span className="mono ellipsis">{r.where}</span>
                      <span className="mono muted ellipsis small">{s.cwd}</span>
                    </td>
                    {multi ? <td className="ellipsis">{machineLabel(r.machine)}</td> : null}
                    <td className="muted">{here.has(s.id) ? "open here" : "detached"}</td>
                    <td className="muted num" title={new Date(Number(s.createdAtUnixMs)).toLocaleString()}>
                      {age(s.createdAtUnixMs)}
                    </td>
                    <td>
                      <span className={`session-state ${r.running ? "" : "muted"}`}>
                        {r.running ? <StatusMark status={r.agent.status} small decorative /> : null}
                        {stateText(r)}
                      </span>
                    </td>
                    <td className="row-actions">
                      <button type="button" className="btn ghost small-btn" onClick={() => open(r)} aria-label={`Open ${label}`}>
                        Open
                      </button>
                      {onRestart && r.agent.sessionId === s.id && agentEnded(r.agent) ? (
                        <RestartActions agent={r.agent} name={label} busy={action.busy} onRestart={(resume) => void action.run(() => onRestart(r.machine, r.agent.id, resume))} />
                      ) : null}
                      {r.running ? (
                        <button type="button" className="btn ghost small-btn" disabled={action.busy} onClick={() => end(r)} aria-label={`End ${label}`}>
                          End
                        </button>
                      ) : (
                        <button type="button" className="btn ghost small-btn" disabled={action.busy} onClick={() => clear([r])} aria-label={`Clear ${label}`}>
                          Clear
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
