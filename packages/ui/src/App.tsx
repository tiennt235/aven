import { useEffect, useState, useSyncExternalStore } from "react";
import { AgentStatus } from "@aven/protocol";
import { AgentsDashboard } from "./AgentsDashboard.js";
import type { Connection } from "./connection.js";
import { Fleet, HOST } from "./fleet.js";
import { transferInto, type DragPayload, type FileEnv } from "./fileEnv.js";
import { FilesView, type FilesState } from "./FilesView.js";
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
  /**
   * Desktop only: the host path of a File dropped from the OS. When given,
   * drops and remote downloads go through host transfers; without it
   * (web, mobile) files are uploaded and downloaded through the browser.
   */
  hostPathForFile?: (f: File) => string | null;
}

export function App({ connection, pickDirectory, hostPathForFile }: AppProps) {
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
  /** Files view panes and open file, kept across view switches. */
  const [files, setFiles] = useState<FilesState>({ panes: [], open: null });
  /** Last worktree opened per machine: where the Files view starts. */
  const [lastWorktree, setLastWorktree] = useState<Record<string, string>>({});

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
    setLastWorktree((w) => ({ ...w, [machineId]: worktreeId }));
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

  const env: FileEnv = {
    machines: entries.filter((e) => e.state.client).map((e) => ({ id: e.id, label: machineLabel(e.id), client: e.state.client })),
    label: machineLabel,
    client: (id) => entries.find((e) => e.id === id)?.state.client ?? null,
    host: fleet.host,
    hostPathForFile,
  };

  /** Shows the Files view for the selected machine, at path or where it was. */
  const openFiles = (path?: string) => {
    const wt = lastWorktree[machine] ? state?.worktrees.get(lastWorktree[machine]) : undefined;
    const start = path ?? files.panes.find((p) => p.machine === machine)?.path ?? wt?.path ?? "~";
    setFiles((f) => {
      const i = f.panes.findIndex((p) => p.machine === machine);
      if (i >= 0 && !path) return f;
      const panes = [...f.panes];
      panes[i >= 0 ? i : 0] = { machine, path: start };
      return { ...f, panes };
    });
    setView({ kind: "files" });
  };

  /** A file or folder dropped on a machine in the sidebar: copy it to where that machine's Files view is. */
  const dropOnMachine = (machineId: string, p: DragPayload) => {
    const dir = files.panes.find((x) => x.machine === machineId)?.path ?? "~";
    transferInto(env, p, machineId, dir).catch(() => {
      // The transfer shows its own error in the Transfers panel when it starts;
      // a refused start (UNIMPLEMENTED, not connected) has nowhere better to go.
    });
  };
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
        onView={(v) => {
          if (v.kind === "files") return openFiles();
          if (v.kind === "worktree") setLastWorktree((w) => ({ ...w, [machine]: v.worktreeId }));
          setView(v);
        }}
        onMachine={selectMachine}
        pickDirectory={pickDirectory}
        onDropPath={dropOnMachine}
        machineLabel={machineLabel}
      />
      <main className={`main ${view.kind === "worktree" || view.kind === "files" ? "flush" : ""}`}>
        {view.kind === "files" ? (
          files.panes.length > 0 ? (
            <FilesView env={env} files={files} onChange={setFiles} />
          ) : (
            <FilesStarter onStart={() => openFiles()} />
          )
        ) : view.kind === "worktree" && worktree && store && state ? (
          <WorktreeView
            key={`${machine}/${worktree.id}`}
            store={store}
            state={state}
            worktree={worktree}
            project={state.projects.get(worktree.projectId)}
            activeSessionId={tabs[`${machine}/${worktree.id}`]}
            onActivate={(id) => openSession(machine, worktree.id, id)}
            onRemoved={() => setView({ kind: "host" })}
            onFiles={() => openFiles(worktree.path)}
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

/** First visit of the Files view: start the default pane. */
function FilesStarter({ onStart }: { onStart: () => void }) {
  useEffect(() => onStart(), []); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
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
