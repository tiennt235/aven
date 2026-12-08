import type { ReactNode } from "react";
import { MachineState, type Machine } from "@aven/protocol";
import type { ConnectionStatus } from "./connection.js";
import { MachinePanel } from "./machines.js";
import { AddProjectForm, type PickDirectory } from "./forms.js";
import type { Store, StoreState } from "./store.js";

/** The machine overview: daemon facts, projects, or the first-run empty state. */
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
  const { info } = state;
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
          <table className="table">
            <tbody>
              {projects.map((p) => {
                const wts = [...state.worktrees.values()].filter((w) => w.projectId === p.id);
                const ids = new Set(wts.map((w) => w.id));
                const agents = [...state.agents.values()].filter((a) => ids.has(a.worktreeId)).length;
                return (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td className="mono muted ellipsis">{p.path}</td>
                    <td className="num muted">{plural(wts.length, "worktree")}</td>
                    <td className="num muted">{plural(agents, "agent")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      ) : null}

      {state.errors.projects ? (
        <section className="panel">
          <h2>Projects</h2>
          <p className="quiet">{state.errors.projects}</p>
        </section>
      ) : null}

      {stale ? null : children}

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
            {state.errors.info ?? (status.state === "connected" && state.client ? "Loading…" : "No daemon connection.")}
          </p>
        )}
        {state.errors.events ? <p className="quiet">Live updates: {state.errors.events}</p> : null}
      </section>
    </div>
  );
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
