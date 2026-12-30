import { useState } from "react";
import { ArrowUpRight, Square, X } from "lucide-react";
import { IconButton } from "../primitives/IconButton.js";
import { AgentStatus, SessionState, type Agent, type Session } from "@aven/protocol";
import { RestartActions, agentEnded } from "../agents/Restart.js";
import { useOpenSessions } from "../attached.js";
import type { MachineEntry } from "../fleet.js";
import { age, machineWidePlace, statusLabel, worktreeLabel } from "../model.js";
import { agentName, kindName, listNames } from "./names.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import { useRovingRows } from "../primitives/rovingRows.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import type { Store } from "../store.js";
import { useAction } from "../useAction.js";
import { KindIcon } from "../kinds/kindIcons.js";
import { ICON } from "../icons.js";

export interface SessionRow {
  /** Unique per row: the session id, or the agent id when it has none. */
  key: string;
  machine: string;
  /** Absent for an agent the last daemon restart ended: its session went with that daemon. */
  session?: Session;
  agent: Agent;
  /** Agent kind id, for the kind filter. */
  kind: string;
  /** Agent kind or profile. */
  name: string;
  projectId: string;
  /** "project / worktree", "bot", or "instant". */
  where: string;
  /** The session's start, else the agent's. */
  startedAtUnixMs: bigint;
  cwd: string;
  running: boolean;
}

/**
 * Every agent session on every machine Home shows (last known for one not connected), worktree and instant
 * alike, plus the agents the last daemon restart ended (their sessions went
 * with that daemon; the same ones Needs you offers to resume): the ones
 * that need the user first, then running ones, then exited ones, newest
 * first within each group. Plain shells are left out (the worktree tab
 * strip and the palette list them).
 */
export function sessionRows(entries: MachineEntry[]): SessionRow[] {
  const rank = (r: SessionRow) => (!r.running ? 2 : r.agent.status === AgentStatus.NEEDS_INPUT ? 0 : 1);
  return entries
    .flatMap((e) => {
      const place = (worktreeId: string, instant: boolean, agent: Agent) => {
        const wt = worktreeId ? e.state.worktrees.get(worktreeId) : undefined;
        const project = wt ? e.state.projects.get(wt.projectId) : undefined;
        return { projectId: wt?.projectId ?? "", where: instant || !wt ? machineWidePlace(agent) : `${project?.name ?? "project"} / ${worktreeLabel(wt, project?.name)}` };
      };
      const live = [...e.state.sessions.values()].flatMap((s): SessionRow[] => {
        const agent = s.agentId ? e.state.agents.get(s.agentId) : undefined;
        if (!agent) return [];
        return [
          {
            key: s.id,
            machine: e.id,
            session: s,
            agent,
            kind: agent.kind,
            name: agentName(agent, e.state.agentKinds ?? undefined),
            ...place(s.worktreeId, s.instant, agent),
            startedAtUnixMs: s.createdAtUnixMs,
            cwd: s.cwd,
            running: s.state !== SessionState.EXITED,
          },
        ];
      });
      const ended = [...e.state.agents.values()]
        .filter((a) => a.endedByRestart && agentEnded(a) && !e.state.sessions.has(a.sessionId) && (a.instant || e.state.worktrees.has(a.worktreeId)))
        .map(
          (a): SessionRow => ({
            key: a.id,
            machine: e.id,
            agent: a,
            kind: a.kind,
            name: agentName(a, e.state.agentKinds ?? undefined),
            ...place(a.worktreeId, a.instant, a),
            startedAtUnixMs: a.startedAtUnixMs,
            cwd: a.cwd,
            running: false,
          }),
        );
      return [...live, ...ended];
    })
    .sort((a, b) => rank(a) - rank(b) || Number(b.startedAtUnixMs - a.startedAtUnixMs) || a.key.localeCompare(b.key));
}

type Filter = { machine: string; project: string; kind: string; state: "" | "running" | "exited" };
const ALL: Filter = { machine: "*", project: "*", kind: "", state: "" };

/** A row's state in words: the agent's status while its session runs, else how it exited or ended. */
function stateText(r: SessionRow): string {
  if (!r.session) return r.agent.statusDetail || statusLabel(r.agent.status);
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
  connecting = [],
  machineLabel,
  storeOf,
  onOpen,
  onAll,
  onRestart,
}: {
  entries: MachineEntry[];
  /** Names of the remotes the host is connecting to: "No agents yet" is not known while any is. */
  connecting?: string[];
  machineLabel: (machineId: string) => string;
  storeOf: (machineId: string) => Store;
  onOpen: (machineId: string, worktreeId: string, sessionId: string) => void;
  /** Opens the Bots page. */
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
      (filter.project === "*" || `${r.machine}/${r.projectId}` === filter.project || ((filter.project === "instant" || filter.project === "bot") && r.where === filter.project)) &&
      (!filter.kind || r.kind === filter.kind) &&
      (!filter.state || (filter.state === "running") === r.running),
  );
  // Clear forgets exited sessions; an agent without one has nothing to clear.
  const exited = rows.filter((r) => !r.running && r.session);
  const loading = entries.some((e) => e.state.client && !(e.state.listed.has("agents") && e.state.listed.has("sessions")));
  const errors = entries.flatMap((e) => (["agents", "sessions"] as const).flatMap((part) => (e.state.errors[part] ? [`${machineLabel(e.id)}: ${e.state.errors[part]}`] : [])));

  const end = (r: SessionRow) => action.run(() => storeOf(r.machine).killSession(r.session!.id, false));
  const clear = (list: SessionRow[]) => action.run(() => Promise.all(list.map((r) => storeOf(r.machine).killSession(r.session!.id, true))));
  // A machine that is not connected shows its last known agents: nothing to end, clear or restart there.
  const live = (machine: string) => !!entries.find((e) => e.id === machine)?.state.client;
  // Without a session it opens the agent's worktree (an instant one has nowhere to open).
  const restartable = (r: SessionRow) => !!onRestart && (!r.session || r.agent.sessionId === r.session.id) && agentEnded(r.agent);
  // How many buttons the widest row has, for the Actions column's width (home.css).
  const widest = Math.max(0, ...rows.filter((r) => restartable(r) && live(r.machine)).map((r) => (r.session ? 4 : 3)));
  const open = (r: SessionRow) => onOpen(r.machine, r.session?.worktreeId ?? r.agent.worktreeId, r.session?.id ?? "");
  const canOpen = (r: SessionRow) => !!r.session || !r.agent.instant;
  const set = (p: Partial<Filter>) => setFilter((f) => ({ ...f, ...p }));
  const kinds = new Map<string, string>();
  for (const r of all) if (!kinds.has(r.kind)) kinds.set(r.kind, kindName(r.kind, entries.find((e) => e.id === r.machine)?.state.agentKinds ?? undefined));
  const exitedLive = exited.filter((r) => live(r.machine));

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
      {all.length === 0 ? (
        loading ? (
          <LoadingState label="Loading agents…" />
        ) : connecting.length > 0 ? (
          <LoadingState label={`Connecting to ${listNames(connecting)}…`} />
        ) : (
          <EmptyState>{entries.length === 0 ? "Not connected to the Aven daemon." : "No agents yet. Start one from a worktree's tab strip (+) or as an instant session."}</EmptyState>
        )
      ) : (
        <>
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
                <option value="bot">Bots</option>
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
              <button type="button" className="btn ghost small-btn" disabled={exitedLive.length === 0 || action.busy} onClick={() => clear(exitedLive)}>
                Clear exited{exitedLive.length ? ` (${exitedLive.length})` : ""}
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
              <EmptyState>No agents match these filters.</EmptyState>
            )
          ) : (
            <div className="table-scroll">
              <table className={`table sessions-table${widest ? ` restart-${widest}` : ""}`}>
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
                        key={`${r.machine}/${r.key}`}
                        data-row={`${r.machine}/${r.key}`}
                        tabIndex={-1}
                        aria-label={label}
                        className={`${r.running ? "" : "exited"} ${r.running && r.agent.status === AgentStatus.NEEDS_INPUT ? "needs" : ""}`.trim() || undefined}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && e.target === e.currentTarget && canOpen(r)) open(r);
                        }}
                      >
                        <td>
                          <span className="session-name">
                            <KindIcon kind={r.kind} size={ICON.sm} />
                            {r.name}
                          </span>
                        </td>
                        <td className="where-cell" title={r.cwd}>
                          <span className="ellipsis">{r.where}</span>
                          <span className="mono muted ellipsis">{r.cwd}</span>
                        </td>
                        {multi ? <td className="ellipsis col-machine">{machineLabel(r.machine)}</td> : null}
                        <td className="muted">{!s ? "no session" : here.has(s.id) ? "open here" : "detached"}</td>
                        <td className="muted num" title={new Date(Number(r.startedAtUnixMs)).toLocaleString()}>
                          {age(r.startedAtUnixMs)}
                        </td>
                        <td>
                          <span className={`session-state ${r.running ? "" : "muted"}`}>
                            {r.running ? <StatusMark status={r.agent.status} small decorative /> : null}
                            {stateText(r)}
                          </span>
                        </td>
                        <td className="row-actions">
                          {canOpen(r) ? (
                            <IconButton icon={ArrowUpRight} iconSize={ICON.sm} label={`Open ${label}`} onClick={() => open(r)} />
                          ) : null}
                          {onRestart && restartable(r) && live(r.machine) ? (
                            <RestartActions agent={r.agent} name={label} busy={action.busy} onRestart={(resume) => void action.run(() => onRestart(r.machine, r.agent.id, resume))} />
                          ) : null}
                          {!s ? null : r.running ? (
                            <IconButton icon={Square} iconSize={ICON.sm} label={`End ${label}`} disabled={action.busy || !live(r.machine)} onClick={() => end(r)} />
                          ) : (
                            <IconButton icon={X} iconSize={ICON.sm} label={`Clear ${label}`} disabled={action.busy || !live(r.machine)} onClick={() => clear([r])} />
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
