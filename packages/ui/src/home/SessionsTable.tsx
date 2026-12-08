import { useState } from "react";
import { SessionState, type Session } from "@aven/protocol";
import { useOpenSessions } from "../attached.js";
import type { MachineEntry } from "../fleet.js";
import { age, sessionLabel, worktreeLabel } from "../model.js";
import { useRovingRows } from "../primitives/rovingRows.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import type { Store } from "../store.js";
import { useAction } from "../useAction.js";

export type SessionType = "agent" | "terminal";

export interface SessionRow {
  machine: string;
  session: Session;
  type: SessionType;
  /** Agent kind or profile, or the terminal's title. */
  name: string;
  projectId: string;
  /** "project / worktree", or "instant". */
  where: string;
  running: boolean;
}

/** Every session on every connected machine, newest first. */
export function sessionRows(entries: MachineEntry[]): SessionRow[] {
  return entries
    .flatMap((e) =>
      [...e.state.sessions.values()].map((s): SessionRow => {
        const agent = s.agentId ? e.state.agents.get(s.agentId) : undefined;
        const wt = s.worktreeId ? e.state.worktrees.get(s.worktreeId) : undefined;
        const project = wt ? e.state.projects.get(wt.projectId) : undefined;
        return {
          machine: e.id,
          session: s,
          type: s.agentId ? "agent" : "terminal",
          name: sessionLabel(s, agent),
          projectId: wt?.projectId ?? "",
          where: s.instant || !wt ? "instant" : `${project?.name ?? "project"} / ${worktreeLabel(wt, project?.name)}`,
          running: s.state !== SessionState.EXITED,
        };
      }),
    )
    .sort((a, b) => Number(b.session.createdAtUnixMs - a.session.createdAtUnixMs) || a.session.id.localeCompare(b.session.id));
}

type Filter = { machine: string; project: string; type: "" | SessionType; state: "" | "running" | "exited" };
const ALL: Filter = { machine: "*", project: "*", type: "", state: "" };

/**
 * The Sessions overview: terminals, agents and instant sessions on every
 * machine, with filters. "Open here" means this window shows the session in
 * a terminal; the daemon has no attach count, so "detached" is only about
 * this client (audit R3).
 */
export function SessionsTable({
  entries,
  machineLabel,
  storeOf,
  onOpen,
}: {
  entries: MachineEntry[];
  machineLabel: (machineId: string) => string;
  storeOf: (machineId: string) => Store;
  onOpen: (machineId: string, worktreeId: string, sessionId: string) => void;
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
      (!filter.type || r.type === filter.type) &&
      (!filter.state || (filter.state === "running") === r.running),
  );
  const exited = rows.filter((r) => !r.running);
  const loading = entries.some((e) => e.state.client && !e.state.loaded);
  const errors = entries.filter((e) => e.state.errors.sessions).map((e) => `${machineLabel(e.id)}: ${e.state.errors.sessions}`);

  const end = (r: SessionRow) => action.run(() => storeOf(r.machine).killSession(r.session.id, false));
  const clear = (list: SessionRow[]) => action.run(() => Promise.all(list.map((r) => storeOf(r.machine).killSession(r.session.id, true))));
  const open = (r: SessionRow) => onOpen(r.machine, r.session.worktreeId, r.session.id);
  const set = (p: Partial<Filter>) => setFilter((f) => ({ ...f, ...p }));

  return (
    <section className="panel sessions" aria-labelledby="sessions-h">
      <h2 id="sessions-h">Sessions</h2>
      <div className="panel-head">
        <div className="filters" role="group" aria-label="Filter sessions">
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
          <select className="input small" aria-label="Type" value={filter.type} onChange={(e) => set({ type: e.target.value as Filter["type"] })}>
            <option value="">All types</option>
            <option value="agent">Agents</option>
            <option value="terminal">Terminals</option>
          </select>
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
          <LoadingState label="Loading sessions…" />
        ) : (
          <EmptyState>{all.length === 0 ? "No sessions. Open a shell or start an agent in a worktree, or start an instant session." : "No sessions match these filters."}</EmptyState>
        )
      ) : (
        <div className="table-scroll">
          <table className="table sessions-table">
            <thead>
              <tr>
                <th>Session</th>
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
                    className={r.running ? "" : "exited"}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && e.target === e.currentTarget) open(r);
                    }}
                  >
                    <td>
                      <span className="session-name">{r.name}</span> <span className="muted small">{r.type}</span>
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
                    <td>{r.running ? <span className="ok">running</span> : <span className="muted">exited {s.exitCode}</span>}</td>
                    <td className="row-actions">
                      <button type="button" className="btn ghost small-btn" onClick={() => open(r)} aria-label={`Open ${label}`}>
                        Open
                      </button>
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
