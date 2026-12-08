import type { ReactNode } from "react";
import { MachineState, type Machine } from "@aven/protocol";
import type { ConnectionStatus } from "./connection.js";
import type { DragPayload } from "./fileEnv.js";
import { MachineList, MachinePanel } from "./machines.js";
import { projectWorktrees, sortedProjects } from "./nav.js";
import { EmptyState, ErrorState } from "./primitives/States.js";
import { AddProjectForm, type PickDirectory } from "./forms.js";
import type { Store, StoreState } from "./store.js";

/** Home: the selected machine's projects and ports, or the first-run empty state. */
export function HostView({
  store,
  state,
  status,
  pickDirectory,
  hostStore,
  machine,
  onMachineRemoved,
  children,
}: {
  /** The machine's store and state; null for a remote machine never connected. */
  store: Store | null;
  state: StoreState | null;
  status: ConnectionStatus;
  pickDirectory?: PickDirectory | undefined;
  hostStore: Store;
  /** Set for a remote machine. */
  machine?: Machine | undefined;
  onMachineRemoved: () => void;
  /** More panels (ports, settings) after the projects. */
  children?: ReactNode;
}) {
  const panel = machine ? <MachinePanel hostStore={hostStore} machine={machine} onRemoved={onMachineRemoved} /> : null;
  if (!store || !state) return <div className="page">{panel}</div>;
  // A paused remote store keeps showing its last lists; say so.
  const stale = machine && machine.state !== MachineState.CONNECTED;
  const projects = [...state.projects.values()];
  const noProjects = state.loaded && !state.errors.projects && projects.length === 0;

  return (
    <div className="page">
      {panel}
      {stale ? <p className="quiet">Showing the last known state; {machine.name} is not connected.</p> : null}
      {noProjects && !stale ? (
        <section className="panel empty">
          <h2>No projects yet</h2>
          <p className="muted">Add a git repository on this machine. Its worktrees, terminals and agents show up in the sidebar.</p>
          <AddProjectForm store={store} pickDirectory={pickDirectory} />
        </section>
      ) : null}

      {projects.length > 0 ? (
        <section className="panel">
          <h2>Projects</h2>
          <ProjectsTable state={state} />
        </section>
      ) : null}

      {state.errors.projects ? (
        <section className="panel">
          <h2>Projects</h2>
          <p className="quiet">{state.errors.projects}</p>
        </section>
      ) : null}

      {stale ? null : children}

    </div>
  );
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** Projects on a machine with their worktree and agent counts; names open the main checkout. */
export function ProjectsTable({ state, onOpen }: { state: StoreState; onOpen?: (worktreeId: string) => void }) {
  const projects = sortedProjects(state);
  return (
    <table className="table">
      <tbody>
        {projects.map((p) => {
          const wts = projectWorktrees(state, p.id);
          const ids = new Set(wts.map((w) => w.id));
          const agents = [...state.agents.values()].filter((a) => ids.has(a.worktreeId)).length;
          const main = wts.find((w) => w.isMain) ?? wts[0];
          return (
            <tr key={p.id}>
              <td>
                {onOpen && main ? (
                  <button type="button" className="link" onClick={() => onOpen(main.id)}>
                    {p.name}
                  </button>
                ) : (
                  p.name
                )}
              </td>
              <td className="mono muted ellipsis">{p.path}</td>
              <td className="num muted">{plural(wts.length, "worktree")}</td>
              <td className="num muted">{plural(agents, "agent")}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** The Projects destination until its own page (C3): the table and Add project. */
export function ProjectsPage({
  store,
  state,
  machineName,
  pickDirectory,
  onOpen,
}: {
  store: Store | null;
  state: StoreState | null;
  machineName: string;
  pickDirectory?: PickDirectory | undefined;
  onOpen: (worktreeId: string) => void;
}) {
  if (!store || !state) return <div className="page"><EmptyState>Connect {machineName} to see its projects.</EmptyState></div>;
  const empty = state.loaded && !state.errors.projects && state.projects.size === 0;
  return (
    <div className="page">
      {state.errors.projects ? <ErrorState message={state.errors.projects} /> : null}
      {state.projects.size > 0 ? (
        <section className="panel">
          <ProjectsTable state={state} onOpen={onOpen} />
        </section>
      ) : null}
      <section className={`panel ${empty ? "empty" : ""}`}>
        <h2>{empty ? "No projects yet" : "Add project"}</h2>
        {empty ? <p className="muted">Add a git repository on {machineName}. Its worktrees, terminals and agents show up in the sidebar.</p> : null}
        {state.client ? <AddProjectForm store={store} pickDirectory={pickDirectory} /> : <p className="quiet">Not connected.</p>}
      </section>
    </div>
  );
}

/** Machines: the host and remotes, the selected remote's controls, its daemon facts. */
export function MachinesPage({
  hostStore,
  hostState,
  status,
  machine,
  remote,
  state,
  onSelect,
  onAdded,
  onDropPath,
}: {
  hostStore: Store;
  hostState: StoreState;
  status: ConnectionStatus;
  machine: string;
  remote: Machine | undefined;
  state: StoreState | null;
  onSelect: (machineId: string) => void;
  /** A machine was just added: show its Home. */
  onAdded: (machineId: string) => void;
  onDropPath?: (machineId: string, p: DragPayload) => void;
}) {
  const info = state?.info;
  return (
    <div className="page machines-page">
      <section className="panel machine-list">
        <MachineList hostStore={hostStore} hostState={hostState} status={status} selected={machine} onSelect={onSelect} onAdded={onAdded} onDropPath={onDropPath} />
      </section>
      {remote ? <MachinePanel hostStore={hostStore} machine={remote} onRemoved={() => onSelect("")} /> : null}
      <section className="panel">
        <h2>Daemon</h2>
        {info ? (
          <dl className="facts">
            <dt>Version</dt>
            <dd>{info.version}</dd>
            <dt>Protocol</dt>
            <dd>{info.protocolVersion}</dd>
            <dt>Platform</dt>
            <dd>
              {info.os}/{info.arch}
            </dd>
            <dt>PID</dt>
            <dd>{info.pid}</dd>
            <dt>Started</dt>
            <dd>{new Date(Number(info.startedAtUnixMs)).toLocaleString()}</dd>
          </dl>
        ) : (
          <p className="quiet">
            {state?.errors.info ?? (status.state === "connected" && state?.client ? "Loading…" : "No daemon connection.")}
          </p>
        )}
        {state?.errors.events ? <p className="quiet">Live updates: {state?.errors.events}</p> : null}
      </section>
    </div>
  );
}
