import { useState } from "react";
import type { Agent, Project, Worktree, WorktreePullRequest } from "@aven/protocol";
import type { ConnectionStatus } from "./connection.js";
import { AddProjectForm, NewWorktreeForm, type PickDirectory } from "./forms.js";
import type { DragPayload } from "./fileEnv.js";
import { MachineList } from "./machines.js";
import { TransfersPanel } from "./TransfersPanel.js";
import { PrBadge } from "./pr.js";
import { statusClass, statusLabel, worktreeLabel, worktreeOrder } from "./model.js";
import type { Store, StoreState } from "./store.js";
import type { View } from "./view.js";
import { BookOpen, Bot, ChevronRight, Folder, GitBranch, GitCommitVertical, Layers, PencilLine, Plus, Settings } from "lucide-react";
import { Icon, ICON } from "./icons.js";

export function Sidebar({
  hostStore,
  hostState,
  store,
  state,
  machine,
  machineName,
  needsInput,
  status,
  view,
  onView,
  onMachine,
  pickDirectory,
  onDropPath,
  machineLabel,
}: {
  hostStore: Store;
  hostState: StoreState;
  /** Store of the selected machine, null when it was never connected. */
  store: Store | null;
  state: StoreState | null;
  machine: string;
  machineName: string;
  /** Agents waiting for input across all machines. */
  needsInput: number;
  status: ConnectionStatus;
  view: View;
  onView: (v: View) => void;
  onMachine: (machineId: string) => void;
  pickDirectory?: PickDirectory | undefined;
  onDropPath?: (machineId: string, p: DragPayload) => void;
  machineLabel: (machineId: string) => string;
}) {
  const [adding, setAdding] = useState(false);
  const projects = state ? [...state.projects.values()].sort((a, b) => a.name.localeCompare(b.name)) : [];
  const connected = state?.client != null;

  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="grow">Aven</span>
        <button
          type="button"
          className={`icon-btn gear ${view.kind === "settings" ? "active" : ""}`}
          aria-label="Settings"
          title="Settings"
          aria-pressed={view.kind === "settings"}
          onClick={() => onView({ kind: "settings" })}
        >
          <Icon icon={Settings} />
        </button>
      </div>
      <nav>
        <MachineList hostStore={hostStore} hostState={hostState} status={status} selected={view.kind === "agents" ? null : machine} onSelect={onMachine} onDropPath={onDropPath} />
        <button
          className={`nav-row agents-row ${view.kind === "agents" ? "active" : ""}`}
          type="button"
          onClick={() => onView({ kind: "agents" })}
        >
          <span className="glyph" aria-hidden>
            <Icon icon={Bot} size={ICON.nav} />
          </span>
          <span className="grow">Agents</span>
          {needsInput > 0 ? (
            <span className="badge attention" title={`${needsInput} waiting for input`}>
              {needsInput}
            </span>
          ) : null}
        </button>
        <button
          className={`nav-row ${view.kind === "files" ? "active" : ""}`}
          type="button"
          disabled={!connected}
          onClick={() => onView({ kind: "files" })}
        >
          <span className="glyph" aria-hidden>
            <Icon icon={Folder} size={ICON.nav} />
          </span>
          <span className="grow">Files{machine ? <span className="muted"> · {machineName}</span> : null}</span>
        </button>
        <button
          className={`nav-row ${view.kind === "profiles" ? "active" : ""}`}
          type="button"
          disabled={!connected}
          onClick={() => onView({ kind: "profiles" })}
        >
          <span className="glyph" aria-hidden>
            <Icon icon={Layers} size={ICON.nav} />
          </span>
          <span className="grow">Profiles{machine ? <span className="muted"> · {machineName}</span> : null}</span>
        </button>
        <button
          className={`nav-row ${view.kind === "knowledge" ? "active" : ""}`}
          type="button"
          disabled={hostState.client === null}
          title="Distill transcripts and terminal output into notes in a knowledge vault"
          onClick={() => onView({ kind: "knowledge" })}
        >
          <span className="glyph" aria-hidden>
            <Icon icon={BookOpen} size={ICON.nav} />
          </span>
          <span className="grow">Knowledge</span>
        </button>

        <div className="section-head">
          <h2 className="ellipsis">
            Projects{machine ? <span className="section-sub"> · {machineName}</span> : null}
          </h2>
          <button
            type="button"
            className="icon-btn"
            title="Add project"
            aria-label="Add project"
            disabled={!connected}
            onClick={() => setAdding((v) => !v)}
          >
            <Icon icon={Plus} />
          </button>
        </div>
        {adding && store ? (
          <AddProjectForm
            store={store}
            pickDirectory={machine ? undefined : pickDirectory}
            onDone={() => setAdding(false)}
            onCancel={() => setAdding(false)}
          />
        ) : null}
        {!state ? <p className="quiet">Connect {machineName} to see its projects.</p> : null}
        {state?.errors.projects ? <p className="quiet">{state.errors.projects}</p> : null}
        {state?.errors.worktrees && projects.length > 0 ? <p className="quiet">Worktrees: {state.errors.worktrees}</p> : null}
        {store && state ? (
          <ul className="tree">
            {projects.map((p) => (
              <ProjectNode
                key={p.id}
                store={store}
                project={p}
                worktrees={[...state.worktrees.values()].filter((w) => w.projectId === p.id).sort(worktreeOrder)}
                agents={state.agents}
                prs={state.prs}
                view={view}
                onView={onView}
                connected={connected}
              />
            ))}
          </ul>
        ) : null}
        <TransfersPanel hostStore={hostStore} hostState={hostState} label={machineLabel} />
      </nav>
    </aside>
  );
}

function ProjectNode({
  store,
  project,
  worktrees,
  agents,
  prs,
  view,
  onView,
  connected,
}: {
  store: Store;
  project: Project;
  worktrees: Worktree[];
  agents: ReadonlyMap<string, Agent>;
  prs: ReadonlyMap<string, WorktreePullRequest>;
  view: View;
  onView: (v: View) => void;
  connected: boolean;
}) {
  const [open, setOpen] = useState(true);
  const [creating, setCreating] = useState(false);

  return (
    <li>
      <div className="project-row">
        <button
          type="button"
          className="nav-row project"
          aria-expanded={open}
          title={project.path}
          onClick={() => setOpen((v) => !v)}
        >
          <span className={`caret ${open ? "open" : ""}`} aria-hidden>
            <Icon icon={ChevronRight} size={ICON.sm} />
          </span>
          <span className="grow ellipsis">{project.name}</span>
        </button>
        <button
          type="button"
          className="icon-btn"
          title="New worktree"
          aria-label={`New worktree in ${project.name}`}
          disabled={!connected}
          onClick={() => {
            setOpen(true);
            setCreating((v) => !v);
          }}
        >
          <Icon icon={Plus} />
        </button>
      </div>
      {creating ? (
        <NewWorktreeForm
          store={store}
          project={project}
          onCancel={() => setCreating(false)}
          onDone={(w) => {
            setCreating(false);
            onView({ kind: "worktree", worktreeId: w.id });
          }}
        />
      ) : null}
      {open ? (
        <ul className="tree nested">
          {worktrees.map((w) => {
            const mine = [...agents.values()].filter((a) => a.worktreeId === w.id);
            const active = view.kind === "worktree" && view.worktreeId === w.id;
            return (
              <li key={w.id}>
                <button
                  type="button"
                  className={`nav-row worktree ${active ? "active" : ""}`}
                  title={w.path}
                  onClick={() => onView({ kind: "worktree", worktreeId: w.id })}
                >
                  <span className="branch-glyph" aria-hidden>
                    <Icon icon={w.isMain ? GitCommitVertical : GitBranch} size={ICON.sm} />
                  </span>
                  <span className="grow ellipsis mono">{worktreeLabel(w)}</span>
                  <PrBadge entry={prs.get(w.id)} />
                  {w.dirty ? (
                    <span className="dirty" role="img" title="Uncommitted changes" aria-label="uncommitted changes">
                      <Icon icon={PencilLine} size={12} />
                    </span>
                  ) : null}
                  {mine.map((a) => (
                    <span
                      key={a.id}
                      className={`dot small ${statusClass(a.status)}`}
                      role="img"
                      aria-label={`${a.kind}: ${statusLabel(a.status)}`}
                      title={`${a.kind}: ${statusLabel(a.status)}${a.statusDetail ? ` · ${a.statusDetail}` : ""}`}
                    />
                  ))}
                </button>
              </li>
            );
          })}
          {worktrees.length === 0 ? <li className="quiet indent">No worktrees listed.</li> : null}
        </ul>
      ) : null}
    </li>
  );
}
