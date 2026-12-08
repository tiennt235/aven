import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AgentStatus, type UrlOpenRequested } from "@aven/protocol";
import { AgentsDashboard } from "./AgentsDashboard.js";
import { BrowserPane } from "./BrowserPane.js";
import { BrowserPanes, type BrowserHost } from "./browserHost.js";
import { browserSocket, type CdpSocketFactory } from "./cdp.js";
import { describeError } from "./errors.js";
import { PortsPanel, PortsStrip } from "./PortsPanel.js";
import { getSettings } from "./settings.js";
import type { StoreState } from "./store.js";
import { ProfilesPanel } from "./profiles/ProfilesPanel.js";
import { KnowledgePanel, terminalSource, type KnowledgeSource } from "./knowledge/index.js";
import { SettingsView } from "./SettingsView.js";
import { Toasts, type Toast } from "./Toasts.js";
import { hostReachable, isOpenable, isWebUrl } from "./urls.js";
import type { Connection } from "./connection.js";
import { Fleet, HOST } from "./fleet.js";
import { transferInto, type DragPayload, type FileEnv } from "./fileEnv.js";
import { FilesView, type FilesState } from "./FilesView.js";
import type { PickDirectory } from "./forms.js";
import { HostView } from "./HostView.js";
import { worktreeLabel } from "./model.js";
import { InstantSessions } from "./instant/InstantSessions.js";
import { machineDot, machineStateText } from "./machines.js";
import { Sidebar } from "./Sidebar.js";
import { useConnection } from "./useConnection.js";
import type { View } from "./view.js";
import { WorktreeView } from "./WorktreeView.js";
import { Menu } from "lucide-react";
import { Icon, ICON } from "./icons.js";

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
  /** Opens a URL in the user's default browser (desktop: shell.openExternal). Default: window.open. */
  openExternal?: (url: string) => void;
  /** Embedded web views (desktop). Without one, browser tabs offer a link instead. */
  browserHost?: BrowserHost;
  /** Opens DevTools websockets to headless browsers; tests and the harness pass a fake. */
  cdpSocket?: CdpSocketFactory;
  /**
   * The client reaches the host daemon over its local socket (desktop).
   * Remote access settings are local-socket only; paired web clients get
   * an explanation instead.
   */
  localClient?: boolean;
}

/** What "Distill selection…" and similar entry points hand to the knowledge flow. */
export type KnowledgeRequest = { kind: "terminal"; text: string; worktreeId: string; machine: string };

/** The knowledge view's source and a key that remounts the panel for each new request. */
interface KnowledgeOpen {
  seq: number;
  machine: string;
  source?: KnowledgeSource;
}

let toastSeq = 0;

export function App({ connection, pickDirectory, hostPathForFile, openExternal, browserHost, cdpSocket = browserSocket, localClient = false }: AppProps) {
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
  /** Narrow screens: the sidebar is a drawer (styles.css, max-width 720px). */
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setNavOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);
  /** Active terminal tab per machine/worktree. */
  const [tabs, setTabs] = useState<Record<string, string>>({});
  /** Files view panes and open file, kept across view switches. */
  const [files, setFiles] = useState<FilesState>({ panes: [], open: null });
  /** Last worktree opened per machine: where the Files view starts. */
  const [lastWorktree, setLastWorktree] = useState<Record<string, string>>({});
  const [panes] = useState(() => new BrowserPanes(browserHost ?? null));
  useEffect(() => panes.listen(), [panes]);
  const paneStates = useSyncExternalStore(panes.subscribe, panes.getState);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [knowledge, setKnowledge] = useState<KnowledgeOpen>({ seq: 0, machine: HOST });
  /** A host session with no worktree to show in the instant-session window. */
  const [instant, setInstant] = useState<{ sessionId: string; seq: number } | null>(null);
  /** Opens the knowledge view for a worktree, with a source when one was picked. */
  const openKnowledge = (r: KnowledgeRequest) => {
    setKnowledge((k) => ({ seq: k.seq + 1, machine: r.machine, source: terminalSource(r.text) }));
    setView({ kind: "knowledge", worktreeId: r.worktreeId });
  };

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
    if (machineId === HOST && !worktreeId) return setInstant((i) => ({ sessionId, seq: (i?.seq ?? 0) + 1 }));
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

  const title =
    view.kind === "agents" ? "Agents" : view.kind === "settings" ? "Settings" : view.kind === "knowledge" ? "Knowledge" : view.kind === "profiles" ? `Profiles · ${machineLabel(machine)}` : machineLabel(machine);
  const topbarTitle = worktree ? worktreeLabel(worktree) : view.kind === "files" ? `Files · ${machineLabel(machine)}` : title;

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

  // --- URLs: agents' xdg-open/open, Open buttons ---

  const toast = (t: Omit<Toast, "id">) => {
    const id = ++toastSeq;
    setToasts((ts) => [...ts.slice(-3), { ...t, id }]);
  };
  const dismiss = (id: number) => setToasts((ts) => ts.filter((t) => t.id !== id));

  const openSystem = (url: string) => {
    if (openExternal) openExternal(url);
    else window.open(url, "_blank", "noopener,noreferrer");
  };
  /** Shows url in a new tab of the worktree's browser pane, and shows that worktree. */
  const openInAven = (machineId: string, worktreeId: string, url: string) => {
    setMachine(machineId);
    setLastWorktree((w) => ({ ...w, [machineId]: worktreeId }));
    setView({ kind: "worktree", worktreeId });
    panes.openTab(`${machineId}/${worktreeId}`, url);
  };
  /** The worktree whose browser pane shows a URL with no worktree of its own: the machine's last one, else the host's. */
  const fallbackPane = (machineId: string): [string, string] | undefined => {
    for (const m of [machineId, HOST]) {
      const id = lastWorktree[m];
      if (id && fleet.has(m) && fleet.store(m).getState().worktrees.has(id)) return [m, id];
    }
    return undefined;
  };
  /** A URL the host reaches; opens where the settings say (Aven needs a worktree for its pane). */
  const openUrl = (machineId: string, url: string, worktreeId?: string) => {
    const wt = worktreeId ?? (view.kind === "worktree" && machineId === machine ? view.worktreeId : undefined);
    const pane: [string, string] | undefined = wt ? [machineId, wt] : fallbackPane(machineId);
    if (getSettings().openUrlsIn === "aven" && isWebUrl(url)) {
      if (pane) return openInAven(pane[0], pane[1], url);
      toast({ text: `Opened ${url} in the system browser: open a worktree first to use Aven's browser pane` });
    }
    openSystem(url);
  };

  /** A session asked to open a URL: forward localhost on remotes, open it, say so. */
  const onAgentUrl = async (machineId: string, r: UrlOpenRequested) => {
    const from = machineLabel(machineId);
    let url: string;
    try {
      url = await hostReachable(r.url, machineId, fleet.host);
    } catch (e) {
      return toast({ text: `Could not open ${r.url} from ${from}: ${describeError(e)}`, bad: true });
    }
    if (!isOpenable(url)) return toast({ text: `Not opening ${r.url} from ${from}: only http, https, file and obsidian://open URLs open.`, bad: true });
    const st = fleet.has(machineId) ? fleet.store(machineId).getState() : null;
    const wt =
      (r.sessionId && st?.sessions.get(r.sessionId)?.worktreeId) ||
      (view.kind === "worktree" && machineId === machine ? view.worktreeId : undefined);
    if (getSettings().openUrlsIn === "aven" && wt && isWebUrl(url)) {
      openInAven(machineId, wt, url);
      toast({ text: `Opened ${url} from ${from} in Aven`, action: { label: "Open in system browser", run: () => openSystem(url) } });
    } else {
      openSystem(url);
      toast({
        text: `Opened ${url} from ${from}`,
        action: wt && isWebUrl(url) ? { label: "Open in Aven", run: () => openInAven(machineId, wt, url) } : undefined,
      });
    }
  };
  // Handlers change every render; the subscriptions below call the latest one.
  const agentUrl = useRef(onAgentUrl);
  agentUrl.current = onAgentUrl;
  const storeIds = entries.map((e) => e.id).join(",");
  useEffect(() => {
    const offs = entries.map((e) => fleet.store(e.id).onUrlOpen((r) => void agentUrl.current(e.id, r)));
    return () => offs.forEach((o) => o());
    // The set of machine stores is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fleet, storeIds]);

  const paneKey = worktree ? `${machine}/${worktree.id}` : "";
  const pane = paneKey ? (paneStates[paneKey] ?? panes.pane(paneKey)) : null;

  return (
    <div className={`shell ${navOpen ? "nav-open" : ""}`}>
      <header className="topbar">
        <button type="button" className="icon-btn nav-toggle" aria-label="Menu" aria-expanded={navOpen} onClick={() => setNavOpen((v) => !v)}>
          <Icon icon={Menu} size={ICON.nav} />
        </button>
        <span className="topbar-title ellipsis">{topbarTitle}</span>
        {needsInput > 0 ? (
          <button type="button" className="badge attention topbar-badge" title={`${needsInput} waiting for input`} onClick={() => setView({ kind: "agents" })}>
            {needsInput} waiting
          </button>
        ) : null}
      </header>
      {navOpen ? <div className="nav-scrim" aria-hidden onClick={() => setNavOpen(false)} /> : null}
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
          setNavOpen(false);
          if (v.kind === "files") return openFiles();
          if (v.kind === "knowledge") {
            setKnowledge((k) => ({ seq: k.seq + 1, machine }));
            return setView({ kind: "knowledge", worktreeId: lastWorktree[machine] });
          }
          if (v.kind === "worktree") setLastWorktree((w) => ({ ...w, [machine]: v.worktreeId }));
          setView(v);
        }}
        onMachine={(id) => {
          setNavOpen(false);
          selectMachine(id);
        }}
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
            strip={
              <PortsStrip
                hostStore={fleet.host}
                hostState={hostState}
                state={state}
                machine={machine}
                worktree={worktree}
                onOpenUrl={(url, wt) => openUrl(machine, url, wt)}
              />
            }
            browserOpen={pane?.open ?? false}
            onToggleBrowser={() => panes.setOpen(paneKey, !pane?.open)}
            onDistill={(text) => openKnowledge({ kind: "terminal", text, worktreeId: worktree.id, machine })}
            browser={
              pane ? (
                <BrowserPane
                  panes={panes}
                  paneKey={paneKey}
                  pane={pane}
                  machine={machine}
                  machineLabel={machineLabel(machine)}
                  worktree={worktree}
                  store={store}
                  state={state}
                  hostStore={fleet.host}
                  cdpSocket={cdpSocket}
                />
              ) : null
            }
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
            ) : view.kind === "settings" ? (
              <SettingsView
                hostState={hostState}
                localClient={localClient}
                embeddedBrowser={Boolean(browserHost)}
                onProfiles={() => setView({ kind: "profiles" })}
                pickDirectory={pickDirectory}
              />
            ) : view.kind === "knowledge" ? (
              <KnowledgeView
                key={knowledge.seq}
                hostState={hostState}
                state={state}
                remote={knowledge.machine !== HOST}
                machineLabel={machineLabel(knowledge.machine)}
                worktreeId={view.worktreeId}
                source={knowledge.source}
                onClose={() =>
                  setView(view.worktreeId && state?.worktrees.has(view.worktreeId) ? { kind: "worktree", worktreeId: view.worktreeId } : { kind: "host" })
                }
              />
            ) : view.kind === "profiles" ? (
              <div className="page">
                {state?.client ? (
                  <ProfilesPanel key={machine} client={state.client} />
                ) : (
                  <p className="quiet">Connect {machineLabel(machine)} to edit its agent profiles.</p>
                )}
              </div>
            ) : (
              <HostView
                store={store}
                state={state}
                status={status}
                pickDirectory={machine ? undefined : pickDirectory}
                hostStore={fleet.host}
                machine={remote}
                onMachineRemoved={() => selectMachine(HOST)}
              >
                {state ? (
                  <PortsPanel
                    hostStore={fleet.host}
                    hostState={hostState}
                    state={state}
                    machine={machine}
                    label={machineLabel}
                    onOpenUrl={(url, wt) => openUrl(machine, url, wt)}
                    onWorktree={(id) => {
                      setLastWorktree((w) => ({ ...w, [machine]: id }));
                      setView({ kind: "worktree", worktreeId: id });
                    }}
                  />
                ) : null}
              </HostView>
            )}
          </>
        )}
      </main>
      <InstantSessions state={hostState} pickDirectory={pickDirectory} reveal={instant} />
      <Toasts toasts={toasts} onDismiss={dismiss} />
    </div>
  );
}

/**
 * KnowledgePanel on the host daemon, which owns the vaults and runs the
 * distill CLI. Transcripts are read on the worktree's machine (state's
 * client); projects are the host's, so a remote worktree's project does not
 * pick a vault.
 */
function KnowledgeView({
  hostState,
  state,
  remote,
  machineLabel,
  worktreeId,
  source,
  onClose,
}: {
  hostState: StoreState;
  state: StoreState | null;
  remote: boolean;
  machineLabel: string;
  worktreeId?: string | undefined;
  source?: KnowledgeSource | undefined;
  onClose: () => void;
}) {
  const client = hostState.client;
  if (!client) return <p className="quiet">Not connected to the daemon.</p>;
  const wt = worktreeId ? state?.worktrees.get(worktreeId) : undefined;
  return (
    <div className="page knowledge-page">
      {wt ? (
        <p className="quiet mono">
          {remote ? `${machineLabel}: ` : ""}
          {wt.path}
        </p>
      ) : null}
      {remote ? <p className="quiet">Transcripts come from {machineLabel}; notes are distilled and saved on this computer.</p> : null}
      <KnowledgePanel
        client={client}
        transcriptsClient={remote ? (state?.client ?? undefined) : undefined}
        transcriptsMachine={machineLabel}
        cwd={wt?.path}
        projectId={!remote ? wt?.projectId : undefined}
        initialSource={source}
        onClose={onClose}
      />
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
