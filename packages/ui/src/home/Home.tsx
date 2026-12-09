import { useEffect, useRef, useState, type ReactNode } from "react";
import { BookOpen, GitBranch, GitCommitVertical, PencilLine, Plus, SquareTerminal } from "lucide-react";
import { AgentStatus, ChecksState, MachineState, PullRequestState, ReviewDecision, type Agent, type Project, type Worktree } from "@aven/protocol";
import { RestartActions, agentEnded } from "../agents/Restart.js";
import type { ConnectionStatus } from "../connection.js";
import type { MachineEntry } from "../fleet.js";
import { NewWorktreeForm } from "../forms.js";
import { useAddProject } from "../addProject/context.js";
import { Icon, ICON } from "../icons.js";
import { machineDot, machineStateText } from "../machines.js";
import { agentStatusText, worktreeBranch, worktreeLabel } from "../model.js";
import { projectWorktrees, sortedProjects } from "../nav.js";
import { PrBadge } from "../pr.js";
import { Dialog } from "../primitives/Dialog.js";
import { MenuButton, MenuItem } from "../primitives/Menu.js";
import { useRovingRows } from "../primitives/rovingRows.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import { StartAgentMenu } from "../StartAgentMenu.js";
import type { Store, StoreState } from "../store.js";
import type { View } from "../view.js";
import { SessionsTable } from "./SessionsTable.js";
import "./home.css";

/** Something waiting on the user, opened with its number key on Home. */
export interface NeedsItem {
  key: string;
  /** ended: an agent the last daemon restart ended, to resume or restart. */
  kind: "input" | "checks" | "review" | "ended";
  machine: string;
  worktreeId: string;
  sessionId?: string;
  agent?: Agent;
  title: string;
  detail: string;
}

/**
 * Agents waiting for input, then open PRs with failing checks or changes
 * requested, then agents the last daemon restart ended (still in their
 * worktree), on every machine.
 */
export function needsYou(entries: MachineEntry[], machineLabel: (id: string) => string): NeedsItem[] {
  const multi = entries.length > 1;
  const where = (e: MachineEntry, worktreeId: string) => {
    const wt = e.state.worktrees.get(worktreeId);
    const p = wt ? e.state.projects.get(wt.projectId) : undefined;
    const place = wt ? `${p?.name ?? "project"} / ${worktreeLabel(wt, p?.name)}` : "instant";
    return multi ? `${place} · ${machineLabel(e.id)}` : place;
  };
  const input = entries.flatMap((e) =>
    [...e.state.agents.values()]
      .filter((a) => a.status === AgentStatus.NEEDS_INPUT)
      .map(
        (a): NeedsItem => ({
          key: `input/${e.id}/${a.id}`,
          kind: "input",
          machine: e.id,
          worktreeId: a.worktreeId,
          sessionId: a.sessionId,
          title: `${a.profile || a.kind} needs input`,
          detail: [where(e, a.worktreeId), a.statusDetail].filter(Boolean).join(" · "),
        }),
      ),
  );
  const prs = entries.flatMap((e) =>
    [...e.state.prs.entries()].flatMap(([worktreeId, entry]): NeedsItem[] => {
      const pr = entry.pullRequest;
      if (!pr || pr.state !== PullRequestState.OPEN || !e.state.worktrees.has(worktreeId)) return [];
      const out: NeedsItem[] = [];
      if (pr.checksState === ChecksState.FAILURE) {
        out.push({
          key: `checks/${e.id}/${worktreeId}`,
          kind: "checks",
          machine: e.id,
          worktreeId,
          title: `#${pr.number} checks failing`,
          detail: `${where(e, worktreeId)} · ${pr.checksFailed} of ${pr.checksTotal} failed`,
        });
      }
      if (pr.reviewDecision === ReviewDecision.CHANGES_REQUESTED) {
        out.push({ key: `review/${e.id}/${worktreeId}`, kind: "review", machine: e.id, worktreeId, title: `#${pr.number} changes requested`, detail: where(e, worktreeId) });
      }
      return out;
    }),
  );
  const ended = entries.flatMap((e) =>
    [...e.state.agents.values()]
      .filter((a) => a.endedByRestart && agentEnded(a) && (a.instant || e.state.worktrees.has(a.worktreeId)))
      .map(
        (a): NeedsItem => ({
          key: `ended/${e.id}/${a.id}`,
          kind: "ended",
          machine: e.id,
          worktreeId: a.worktreeId,
          agent: a,
          title: `${a.profile || a.kind} ended by restart`,
          detail: [where(e, a.worktreeId), a.prompt ? `“${a.prompt.split("\n")[0]}”` : ""].filter(Boolean).join(" · "),
        }),
      ),
  );
  return [...input, ...prs, ...ended];
}

/** True when a bare key press belongs to a field or a terminal, not to the page. */
function typing(el: Element | null): boolean {
  return !!el && (el.matches("input, textarea, select, [contenteditable=''], [contenteditable='true']") || !!el.closest(".xterm, .monaco-editor, [role='menu'], [role='dialog']"));
}

/**
 * Home: what needs the user, the projects and worktrees on every connected
 * machine, every session, machine status, knowledge waiting, and quick
 * actions for things that exist.
 */
export function Home({
  entries,
  hostState,
  status,
  machine,
  machineLabel,
  storeOf,
  knowledgeCount,
  onView,
  onOpenSession,
  onRestartAgent,
  onOpenWorktree,
  onOpenPr,
  onInstant,
  forwards,
}: {
  entries: MachineEntry[];
  hostState: StoreState;
  status: ConnectionStatus;
  /** The machine the sidebar shows: where Add project adds by default. */
  machine: string;
  machineLabel: (machineId: string) => string;
  storeOf: (machineId: string) => Store;
  knowledgeCount: number;
  onView: (v: View) => void;
  onOpenSession: (machineId: string, worktreeId: string, sessionId: string) => void;
  /** Restart or resume an ended agent (Needs you, Sessions), then open it. */
  onRestartAgent?: (machineId: string, agentId: string, resume: boolean) => Promise<unknown>;
  onOpenWorktree: (machineId: string, worktreeId: string) => void;
  /** Opens the worktree with its context panel on the PR tab. */
  onOpenPr: (machineId: string, worktreeId: string) => void;
  onInstant: () => void;
  /** The Forwarded ports card (it renders nothing when there are none). */
  forwards?: ReactNode;
}) {
  const connected = entries.filter((e) => e.state.client);
  const addProject = useAddProject();
  const [creating, setCreating] = useState<string | null>(null); // `${machine}/${projectId}`
  const [starting, setStarting] = useState(false);
  const items = needsYou(connected, machineLabel);

  const open = (n: NeedsItem) => {
    if (n.kind === "input" && n.sessionId) onOpenSession(n.machine, n.worktreeId, n.sessionId);
    else if (n.kind === "input" || n.kind === "ended") {
      if (n.worktreeId) onOpenWorktree(n.machine, n.worktreeId);
    } else onOpenPr(n.machine, n.worktreeId);
  };
  // One-key open: 1..9 opens the matching "Needs you" item.
  const latest = useRef({ items, open });
  latest.current = { items, open };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !/^Digit[1-9]$/.test(e.code) || typing(document.activeElement)) return;
      const n = latest.current.items[Number(e.code.slice(5)) - 1];
      if (!n) return;
      e.preventDefault();
      latest.current.open(n);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  const projects = connected.flatMap((e) => sortedProjects(e.state).map((p) => ({ e, p })));
  const addTarget = connected.find((e) => e.id === machine) ?? connected[0];

  return (
    <div className="page home">
      <div className="quick-actions" role="group" aria-label="Quick actions">
        <button type="button" className="btn" onClick={() => addProject(addTarget?.id ?? machine)}>
          <Icon icon={Plus} size={ICON.sm} /> Add project…
        </button>
        <MenuButton label="New worktree" menuLabel="New worktree in" buttonClassName="btn" disabled={projects.length === 0}>
          {(close) =>
            projects.map(({ e, p }) => (
              <MenuItem key={`${e.id}/${p.id}`} onClick={() => (close(), setCreating(`${e.id}/${p.id}`))}>
                <span className="grow">{p.name}</span>
                {connected.length > 1 ? <span className="muted small">{machineLabel(e.id)}</span> : null}
              </MenuItem>
            ))
          }
        </MenuButton>
        <button type="button" className="btn" disabled={!connected.some((e) => e.state.worktrees.size > 0)} onClick={() => setStarting(true)}>
          Start agent
        </button>
        <button type="button" className="btn" disabled={!hostState.client} onClick={onInstant}>
          <Icon icon={SquareTerminal} size={ICON.sm} /> New instant session
        </button>
      </div>
      {starting ? (
        <StartAgentDialog
          entries={connected}
          machineLabel={machineLabel}
          storeOf={storeOf}
          onClose={() => setStarting(false)}
          onStarted={(m, wt, sessionId) => {
            setStarting(false);
            onOpenSession(m, wt, sessionId);
          }}
        />
      ) : null}

      <NeedsYou items={items} onOpen={open} onRestart={onRestartAgent} />

      <div className="home-grid">
        <div className="home-main">
          <section className="panel" aria-labelledby="home-projects-h">
            <div className="panel-head">
              <h2 id="home-projects-h">Projects</h2>
              <button type="button" className="link" onClick={() => onView({ kind: "projects" })}>
                All projects
              </button>
            </div>
            <HomeProjects
              entries={connected}
              status={status}
              machineLabel={machineLabel}
              storeOf={storeOf}
              creating={creating}
              onCreating={setCreating}
              onOpenWorktree={onOpenWorktree}
            />
          </section>
        </div>
        <aside className="home-side" aria-label="Status">
          <MachinesCard hostState={hostState} status={status} machineLabel={machineLabel} onMachines={() => onView({ kind: "machines" })} />
          {forwards}
          <section className="panel" aria-labelledby="home-knowledge-h">
            <h2 id="home-knowledge-h">Knowledge</h2>
            <p className="stat">
              <span className="stat-num">{knowledgeCount}</span> {knowledgeCount === 1 ? "candidate" : "candidates"} waiting for review
            </p>
            <button type="button" className="btn ghost small-btn" onClick={() => onView({ kind: "knowledge" })}>
              <Icon icon={BookOpen} size={ICON.sm} /> Open Knowledge
            </button>
          </section>
        </aside>
      </div>
      <SessionsTable entries={connected} machineLabel={machineLabel} storeOf={storeOf} onOpen={onOpenSession} onRestart={onRestartAgent} onAll={() => onView({ kind: "agents" })} />
    </div>
  );
}

function NeedsYou({
  items,
  onOpen,
  onRestart,
}: {
  items: NeedsItem[];
  onOpen: (n: NeedsItem) => void;
  onRestart?: (machineId: string, agentId: string, resume: boolean) => Promise<unknown>;
}) {
  const roving = useRovingRows<HTMLOListElement>();
  const [busy, setBusy] = useState<string | null>(null);
  const restart = (n: NeedsItem, resume: boolean) => {
    if (!onRestart || !n.agent) return;
    setBusy(n.key);
    void onRestart(n.machine, n.agent.id, resume).finally(() => setBusy(null));
  };
  return (
    <section className={`needs-you ${items.length ? "has-items" : ""}`} aria-labelledby="needs-h">
      <h2 id="needs-h">
        Needs you{items.length ? <span className="badge attention">{items.length}</span> : null}
      </h2>
      {items.length === 0 ? (
        <EmptyState>Nothing is waiting on you.</EmptyState>
      ) : (
        <ol className="needs-list" {...roving}>
          {items.map((n, i) => (
            <li key={n.key} className={n.kind === "ended" ? "needs-ended" : undefined} data-row={n.key}>
              <button type="button" className={`needs-item needs-${n.kind}`} data-row-focus="" tabIndex={-1} aria-keyshortcuts={i < 9 ? String(i + 1) : undefined} onClick={() => onOpen(n)}>
                {i < 9 ? (
                  <kbd className="needs-key" aria-hidden>
                    {i + 1}
                  </kbd>
                ) : null}
                <span className="needs-text">
                  <span className="needs-title">
                    <StatusMark status={n.kind === "input" ? AgentStatus.NEEDS_INPUT : AgentStatus.ERROR} small decorative />
                    {n.title}
                  </span>
                  <span className="needs-detail ellipsis">{n.detail}</span>
                </span>
              </button>
              {n.kind === "ended" && n.agent && onRestart ? (
                <RestartActions agent={n.agent} name={n.title.replace(/ ended by restart$/, "")} busy={busy === n.key} tabbable={false} resumeFirst onRestart={(resume) => restart(n, resume)} />
              ) : null}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** Projects with their worktrees, PR and agents; grouped by machine when more than one is connected. */
function HomeProjects({
  entries,
  status,
  machineLabel,
  storeOf,
  creating,
  onCreating,
  onOpenWorktree,
}: {
  entries: MachineEntry[];
  status: ConnectionStatus;
  machineLabel: (id: string) => string;
  storeOf: (id: string) => Store;
  creating: string | null;
  onCreating: (key: string | null) => void;
  onOpenWorktree: (machineId: string, worktreeId: string) => void;
}) {
  const addProject = useAddProject();
  if (entries.length === 0) {
    return status.state === "connecting" ? <LoadingState label="Connecting…" /> : <EmptyState>Not connected to the daemon.</EmptyState>;
  }
  const multi = entries.length > 1;
  return (
    <>
      {entries.map((e) => {
        const projects = sortedProjects(e.state);
        const body = !e.state.loaded ? (
          <LoadingState label="Loading projects…" />
        ) : e.state.errors.projects ? (
          <ErrorState message={e.state.errors.projects} />
        ) : projects.length === 0 ? (
          <EmptyState title="No projects yet">
            <p>Add a git repository on {machineLabel(e.id)}. Its worktrees, terminals and agents show up here and in the sidebar.</p>
            <button type="button" className="btn primary" onClick={() => addProject(e.id)}>
              Add project…
            </button>
          </EmptyState>
        ) : (
          <ul className="home-projects">
            {projects.map((p) => (
              <ProjectCard
                key={p.id}
                machine={e.id}
                state={e.state}
                store={storeOf(e.id)}
                project={p}
                creating={creating === `${e.id}/${p.id}`}
                onCreating={(on) => onCreating(on ? `${e.id}/${p.id}` : null)}
                onOpenWorktree={onOpenWorktree}
              />
            ))}
          </ul>
        );
        return multi ? (
          <section key={e.id} className="machine-group" aria-label={`Projects on ${machineLabel(e.id)}`}>
            <h3>{machineLabel(e.id)}</h3>
            {body}
          </section>
        ) : (
          <div key={e.id}>{body}</div>
        );
      })}
    </>
  );
}

function ProjectCard({
  machine,
  state,
  store,
  project,
  creating,
  onCreating,
  onOpenWorktree,
}: {
  machine: string;
  state: StoreState;
  store: Store;
  project: Project;
  creating: boolean;
  onCreating: (on: boolean) => void;
  onOpenWorktree: (machineId: string, worktreeId: string) => void;
}) {
  const wts = projectWorktrees(state, project.id);
  return (
    <li className="project-card">
      <div className="project-card-head">
        <span className="project-name">{project.name}</span>
        <span className="mono muted ellipsis small" title={project.path}>
          {project.path}
        </span>
      </div>
      <ul className="wt-rows">
        {wts.map((w) => (
          <WorktreeRow key={w.id} machine={machine} state={state} project={project} worktree={w} onOpen={onOpenWorktree} />
        ))}
      </ul>
      {creating ? (
        <NewWorktreeForm
          store={store}
          project={project}
          onCancel={() => onCreating(false)}
          onDone={(w) => {
            onCreating(false);
            onOpenWorktree(machine, w.id);
          }}
        />
      ) : null}
    </li>
  );
}

function WorktreeRow({ machine, state, project, worktree: w, onOpen }: { machine: string; state: StoreState; project: Project; worktree: Worktree; onOpen: (m: string, id: string) => void }) {
  const agents = [...state.agents.values()].filter((a) => a.worktreeId === w.id);
  const running = agents.filter((a) => a.status !== AgentStatus.DONE && a.status !== AgentStatus.ERROR);
  return (
    <li>
      <button type="button" className="wt-row" title={`${worktreeBranch(w) || "no branch"} · ${w.path}`} onClick={() => onOpen(machine, w.id)}>
        <span className="branch-glyph" aria-hidden>
          <Icon icon={w.isMain ? GitCommitVertical : GitBranch} size={ICON.sm} />
        </span>
        <span className="mono ellipsis grow">{worktreeLabel(w, project.name)}</span>
        {w.dirty ? (
          <span className="dirty" role="img" title="Uncommitted changes" aria-label="uncommitted changes">
            <Icon icon={PencilLine} size={12} />
          </span>
        ) : null}
        <PrBadge entry={state.prs.get(w.id)} />
        {agents.map((a) => (
          <StatusMark key={a.id} status={a.status} small label={`${a.kind}: ${agentStatusText(a)}`} />
        ))}
        {running.length > 0 ? <span className="muted small">{running.length === 1 ? "1 agent" : `${running.length} agents`}</span> : null}
      </button>
    </li>
  );
}

function MachinesCard({
  hostState,
  status,
  machineLabel,
  onMachines,
}: {
  hostState: StoreState;
  status: ConnectionStatus;
  machineLabel: (id: string) => string;
  onMachines: () => void;
}) {
  const linked = status.state === "connected";
  const remotes = [...hostState.machines.values()].sort((a, b) => a.name.localeCompare(b.name));
  const up = remotes.filter((m) => m.state === MachineState.CONNECTED).length + (linked ? 1 : 0);
  return (
    <section className="panel" aria-labelledby="home-machines-h">
      <div className="panel-head">
        <h2 id="home-machines-h">Machines</h2>
        <span className="muted small">
          {up} of {remotes.length + 1} connected
        </span>
      </div>
      <ul className="machine-status">
        <li>
          <span className={`dot ${status.state}`} aria-hidden />
          <span className="grow ellipsis">{machineLabel("")}</span>
          <span className="muted small">{status.state === "connected" ? "this computer" : status.state}</span>
        </li>
        {remotes.map((m) => (
          <li key={m.id}>
            <span className={`dot ${linked ? machineDot(m) : "idle"}`} aria-hidden />
            <span className="grow ellipsis">{m.name}</span>
            <span className="muted small ellipsis">{linked ? machineStateText(m) : "unknown"}</span>
          </li>
        ))}
      </ul>
      <button type="button" className="btn ghost small-btn" onClick={onMachines}>
        Manage machines
      </button>
    </section>
  );
}

/** Quick action "Start agent": pick a worktree, then the kind (the worktree header's own menu). */
function StartAgentDialog({
  entries,
  machineLabel,
  storeOf,
  onClose,
  onStarted,
}: {
  entries: MachineEntry[];
  machineLabel: (id: string) => string;
  storeOf: (id: string) => Store;
  onClose: () => void;
  onStarted: (machineId: string, worktreeId: string, sessionId: string) => void;
}) {
  const options = entries.flatMap((e) =>
    sortedProjects(e.state).flatMap((p) =>
      projectWorktrees(e.state, p.id).map((w) => ({ value: `${e.id}\n${w.id}`, label: `${p.name} / ${worktreeLabel(w, p.name)}${entries.length > 1 ? ` · ${machineLabel(e.id)}` : ""}` })),
    ),
  );
  const [pick, setPick] = useState(options[0]?.value ?? "");
  const [m = "", wt = ""] = pick.split("\n");
  const entry = entries.find((e) => e.id === m);
  return (
    <Dialog title="Start agent" onClose={onClose}>
      <div className="inline-form">
        <label className="field">
          <span>Worktree</span>
          <select className="input" value={pick} onChange={(e) => setPick(e.target.value)} data-autofocus>
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        {entry && wt ? (
          <StartAgentMenu
            key={pick}
            store={storeOf(m)}
            state={entry.state}
            worktreeId={wt}
            disabled={!entry.state.client}
            onStarted={(a) => (a.sessionId ? onStarted(m, wt, a.sessionId) : onClose())}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
