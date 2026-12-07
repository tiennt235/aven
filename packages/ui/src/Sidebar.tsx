import { useState } from "react";
import { AgentStatus, type Agent, type Project, type Worktree } from "@aven/protocol";
import type { ConnectionStatus } from "./connection.js";
import { AddProjectForm, NewWorktreeForm, type PickDirectory } from "./forms.js";
import { statusClass, statusLabel, worktreeLabel, worktreeOrder } from "./model.js";
import type { Store, StoreState } from "./store.js";
import type { View } from "./view.js";

export function Sidebar({
  store,
  state,
  status,
  view,
  onView,
  pickDirectory,
}: {
  store: Store;
  state: StoreState;
  status: ConnectionStatus;
  view: View;
  onView: (v: View) => void;
  pickDirectory?: PickDirectory | undefined;
}) {
  const [adding, setAdding] = useState(false);
  const projects = [...state.projects.values()].sort((a, b) => a.name.localeCompare(b.name));
  const needsInput = [...state.agents.values()].filter((a) => a.status === AgentStatus.NEEDS_INPUT).length;
  const connected = status.state === "connected";

  return (
    <aside className="sidebar">
      <div className="brand">Aven</div>
      <nav>
        <h2>Machines</h2>
        <button
          className={`nav-row machine ${view.kind === "host" ? "active" : ""}`}
          type="button"
          onClick={() => onView({ kind: "host" })}
        >
          <span className={`dot ${status.state}`} aria-hidden />
          <span className="grow ellipsis">{state.info?.hostname ?? "This computer"}</span>
          <span className="machine-kind">host</span>
        </button>
        <button
          className={`nav-row ${view.kind === "agents" ? "active" : ""}`}
          type="button"
          onClick={() => onView({ kind: "agents" })}
        >
          <span className="glyph" aria-hidden>
            ◆
          </span>
          <span className="grow">Agents</span>
          {needsInput > 0 ? (
            <span className="badge attention" title={`${needsInput} waiting for input`}>
              {needsInput}
            </span>
          ) : null}
        </button>

        <div className="section-head">
          <h2>Projects</h2>
          <button
            type="button"
            className="icon-btn"
            title="Add project"
            aria-label="Add project"
            disabled={!connected}
            onClick={() => setAdding((v) => !v)}
          >
            +
          </button>
        </div>
        {adding ? (
          <AddProjectForm
            store={store}
            pickDirectory={pickDirectory}
            onDone={() => setAdding(false)}
            onCancel={() => setAdding(false)}
          />
        ) : null}
        {state.errors.projects ? <p className="quiet">{state.errors.projects}</p> : null}
        {state.errors.worktrees && projects.length > 0 ? <p className="quiet">Worktrees: {state.errors.worktrees}</p> : null}
        <ul className="tree">
          {projects.map((p) => (
            <ProjectNode
              key={p.id}
              store={store}
              project={p}
              worktrees={[...state.worktrees.values()].filter((w) => w.projectId === p.id).sort(worktreeOrder)}
              agents={state.agents}
              view={view}
              onView={onView}
              connected={connected}
            />
          ))}
        </ul>
      </nav>
    </aside>
  );
}

function ProjectNode({
  store,
  project,
  worktrees,
  agents,
  view,
  onView,
  connected,
}: {
  store: Store;
  project: Project;
  worktrees: Worktree[];
  agents: ReadonlyMap<string, Agent>;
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
          <span className="caret" aria-hidden>
            {open ? "▾" : "▸"}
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
          +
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
                    {w.isMain ? "●" : "⎇"}
                  </span>
                  <span className="grow ellipsis mono">{worktreeLabel(w)}</span>
                  {w.dirty ? (
                    <span className="dirty" title="Uncommitted changes" aria-label="uncommitted changes">
                      M
                    </span>
                  ) : null}
                  {mine.map((a) => (
                    <span
                      key={a.id}
                      className={`dot small ${statusClass(a.status)}`}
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
