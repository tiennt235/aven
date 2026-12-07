import { useEffect, useState } from "react";
import { AgentsDashboard } from "./AgentsDashboard.js";
import type { Connection } from "./connection.js";
import type { PickDirectory } from "./forms.js";
import { HostView } from "./HostView.js";
import { Sidebar } from "./Sidebar.js";
import { Store } from "./store.js";
import { useConnection } from "./useConnection.js";
import { useStore } from "./useStore.js";
import type { View } from "./view.js";
import { WorktreeView } from "./WorktreeView.js";

export interface AppProps {
  connection: Connection;
  /** Native folder picker, when the shell has one (desktop). Resolves null on cancel. */
  pickDirectory?: PickDirectory;
}

export function App({ connection, pickDirectory }: AppProps) {
  const status = useConnection(connection);
  const client = status.state === "connected" ? status.client : null;
  const [store] = useState(() => new Store());
  useEffect(() => {
    store.setClient(client);
  }, [store, client]);
  useEffect(() => () => store.setClient(null), [store]);
  const state = useStore(store);

  const [view, setView] = useState<View>({ kind: "host" });
  /** Active terminal tab per worktree. */
  const [tabs, setTabs] = useState<Record<string, string>>({});
  const openSession = (worktreeId: string, sessionId: string) => {
    setTabs((t) => ({ ...t, [worktreeId]: sessionId }));
    setView({ kind: "worktree", worktreeId });
  };

  const worktree = view.kind === "worktree" ? state.worktrees.get(view.worktreeId) : undefined;
  // The selected worktree went away (removed here or elsewhere): back to the host.
  useEffect(() => {
    if (view.kind === "worktree" && state.loaded && !worktree) setView({ kind: "host" });
  }, [view, worktree, state.loaded]);

  return (
    <div className="shell">
      <Sidebar store={store} state={state} status={status} view={view} onView={setView} pickDirectory={pickDirectory} />
      <main className={`main ${view.kind === "worktree" ? "flush" : ""}`}>
        {view.kind === "worktree" && worktree ? (
          <WorktreeView
            key={worktree.id}
            store={store}
            state={state}
            worktree={worktree}
            project={state.projects.get(worktree.projectId)}
            activeSessionId={tabs[worktree.id]}
            onActivate={(id) => openSession(worktree.id, id)}
            onRemoved={() => setView({ kind: "host" })}
          />
        ) : (
          <>
            <header className="main-header">
              <h1>{view.kind === "agents" ? "Agents" : (state.info?.hostname ?? "Host")}</h1>
              <StatusLabel status={status.state} reason={status.state === "disconnected" ? status.reason : undefined} />
            </header>
            {view.kind === "agents" ? (
              <AgentsDashboard state={state} onOpen={openSession} />
            ) : (
              <HostView store={store} state={state} status={status} pickDirectory={pickDirectory} />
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
