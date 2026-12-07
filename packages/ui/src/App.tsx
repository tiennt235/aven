import { useEffect, useState, useSyncExternalStore } from "react";
import { AgentStatus } from "@aven/protocol";
import { AgentsDashboard } from "./AgentsDashboard.js";
import type { Connection } from "./connection.js";
import { Fleet, HOST } from "./fleet.js";
import type { PickDirectory } from "./forms.js";
import { HostView } from "./HostView.js";
import { machineDot, machineStateText } from "./machines.js";
import { Sidebar } from "./Sidebar.js";
import { useConnection } from "./useConnection.js";
import type { View } from "./view.js";
import { WorktreeView } from "./WorktreeView.js";

export interface AppProps {
  connection: Connection;
  /** Native folder picker, when the shell has one (desktop). Resolves null on cancel. Host only. */
  pickDirectory?: PickDirectory;
}

export function App({ connection, pickDirectory }: AppProps) {
  const status = useConnection(connection);
  const client = status.state === "connected" ? status.client : null;
  const [fleet] = useState(() => new Fleet());
  useEffect(() => {
    fleet.setClient(client);
  }, [fleet, client]);
  useEffect(() => () => fleet.setClient(null), [fleet]);
  const entries = useSyncExternalStore(fleet.subscribe, fleet.entries);
  const hostState = entries[0]!.state;

  /** The machine whose projects the sidebar and pages show. */
  const [machine, setMachine] = useState<string>(HOST);
  const [view, setView] = useState<View>({ kind: "host" });
  /** Active terminal tab per machine/worktree. */
  const [tabs, setTabs] = useState<Record<string, string>>({});

  const remote = machine ? hostState.machines.get(machine) : undefined;
  const entry = entries.find((e) => e.id === machine);
  const store = entry ? fleet.store(machine) : null;
  const state = entry?.state ?? null;

  const machineLabel = (id: string) =>
    id === HOST ? (hostState.info?.hostname ?? "This computer") : (hostState.machines.get(id)?.name ?? id);
  const needsInput = entries.reduce(
    (n, e) => n + [...e.state.agents.values()].filter((a) => a.status === AgentStatus.NEEDS_INPUT).length,
    0,
  );

  const selectMachine = (id: string) => {
    setMachine(id);
    setView({ kind: "host" });
  };
  const openSession = (machineId: string, worktreeId: string, sessionId: string) => {
    setMachine(machineId);
    setTabs((t) => ({ ...t, [`${machineId}/${worktreeId}`]: sessionId }));
    setView({ kind: "worktree", worktreeId });
  };

  // A machine that was removed: back to the host.
  useEffect(() => {
    if (machine && hostState.loaded && !hostState.machines.has(machine)) selectMachine(HOST);
  }, [machine, hostState]);

  const worktree = view.kind === "worktree" ? state?.worktrees.get(view.worktreeId) : undefined;
  // The selected worktree went away (removed here or elsewhere): back to its machine.
  useEffect(() => {
    if (view.kind === "worktree" && (!state || (state.loaded && !worktree))) setView({ kind: "host" });
  }, [view, worktree, state]);

  const title = view.kind === "agents" ? "Agents" : machineLabel(machine);
  const headerStatus = view.kind !== "agents" && remote ? null : status;

  return (
    <div className="shell">
      <Sidebar
        hostStore={fleet.host}
        hostState={hostState}
        store={store}
        state={state}
        machine={machine}
        machineName={machineLabel(machine)}
        needsInput={needsInput}
        status={status}
        view={view}
        onView={setView}
        onMachine={selectMachine}
        pickDirectory={pickDirectory}
      />
      <main className={`main ${view.kind === "worktree" ? "flush" : ""}`}>
        {view.kind === "worktree" && worktree && store && state ? (
          <WorktreeView
            key={`${machine}/${worktree.id}`}
            store={store}
            state={state}
            worktree={worktree}
            project={state.projects.get(worktree.projectId)}
            activeSessionId={tabs[`${machine}/${worktree.id}`]}
            onActivate={(id) => openSession(machine, worktree.id, id)}
            onRemoved={() => setView({ kind: "host" })}
          />
        ) : (
          <>
            <header className="main-header">
              <h1>{title}</h1>
              {headerStatus ? (
                <StatusLabel status={headerStatus.state} reason={headerStatus.state === "disconnected" ? headerStatus.reason : undefined} />
              ) : remote ? (
                <span className="status">
                  <span className={`dot ${machineDot(remote)}`} aria-hidden />
                  {machineStateText(remote)}
                </span>
              ) : null}
            </header>
            {view.kind === "agents" ? (
              <AgentsDashboard entries={entries} machineLabel={machineLabel} onOpen={openSession} />
            ) : (
              <HostView
                store={store}
                state={state}
                status={status}
                pickDirectory={machine ? undefined : pickDirectory}
                hostStore={fleet.host}
                machine={remote}
                onMachineRemoved={() => selectMachine(HOST)}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}

function StatusLabel({ status, reason }: { status: string; reason?: string | undefined }) {
  const text = { connecting: "Connecting", connected: "Connected", disconnected: "Disconnected" }[status] ?? status;
  return (
    <span className={`status ${status}`} title={reason}>
      <span className={`dot ${status}`} aria-hidden />
      {text}
      {reason ? <span className="muted"> · {reason}</span> : null}
    </span>
  );
}
