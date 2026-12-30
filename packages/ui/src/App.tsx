import { TelegramSettings } from "./telegram/TelegramSettings.js";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { machineUpgradedText } from "./machines.js";
import { IconButton } from "./primitives/IconButton.js";
import { AgentStatus, MachineState, type AgentProfile, type Project, type UrlOpenRequested, type Worktree } from "@aven/protocol";
import { AgentsPage } from "./AgentsPage.js";
import { AgentClis } from "./agents/AgentClis.js";
import { AgentTemplates } from "./profiles/AgentTemplates.js";
import { BotView } from "./bots/BotView.js";
import { isBot, runningBots } from "./bots/bots.js";
import { Inbox } from "./Inbox.js";
import type { NoticeTarget } from "./notifications.js";
import { useNotifications } from "./useNotifications.js";
import { useOsNotifications, type OsNotificationsHost } from "./osNotify/index.js";
import { QuickCreateMenu, useQuickCreate } from "./create/QuickCreate.js";
import { CommandPalette } from "./palette/CommandPalette.js";
import { PaletteButton } from "./palette/PaletteButton.js";
import { actionItems, navigationItems } from "./palette/items.js";
import { BrowserPane } from "./BrowserPane.js";
import { BrowserPanes, type BrowserHost, type WebTab } from "./browserHost.js";
import { browserSocket, type CdpSocketFactory } from "./cdp.js";
import { copyFailure } from "./clipboard.js";
import { describeError } from "./errors.js";
import { PortsPanel, PortsStrip } from "./PortsPanel.js";
import { ForwardPortDialog } from "./forwards.js";
import { ForwardsCard } from "./home/HomeForwards.js";
import { getSettings } from "./settings.js";
import type { Store, StoreState } from "./store.js";
import { nextKept, noKept, type Kept } from "./keptViews.js";
import { KnowledgePage } from "./knowledge/LazyKnowledgePage.js";
import { preloadViews } from "./preloadViews.js";
import { terminalSource, useDraftCount, type KnowledgeSource, type ResolveSource } from "./knowledge/index.js";
import { SettingsView } from "./SettingsView.js";
import { DaemonBanner, DaemonWaiting, liveSessions, UpdateCard, UpdatePill, upgradeToast, useDaemonNotice, useUpdates, type DaemonHost, type UpdatesHost } from "./updates/index.js";
import { Toasts, type Toast } from "./Toasts.js";
import { TerminalEnvContext, type TerminalEnv } from "./terminalPaste.js";
import { forwardNotice, hostReachable, isExternal, isOpenable, isWebUrl, reachFromHost } from "./urls.js";
import type { Connection } from "./connection.js";
import { Fleet, HOST, remoteLink } from "./fleet.js";
import { transferInto, type DragPayload, type FileEnv, type HostFiles } from "./fileEnv.js";
import { DeleteWorktreeDialog, RemoveProjectDialog, type PickDirectory } from "./forms.js";
import { Home, needsLabel, needsYou, shownEntries } from "./home/Home.js";
import { MachinesPage } from "./MachinesPage.js";
import { ProjectsPage } from "./ProjectsPage.js";
import { ProjectGraph } from "./graph/ProjectGraph.js";
import { BoardPage } from "./board/BoardPage.js";
import { boardName } from "./board/model.js";
import { sessionLabel, worktreeBranch, worktreeLabel, worktreeOrder } from "./model.js";
import { kindLabel } from "./kinds/kindLabel.js";
import { InstantSessions } from "./instant/InstantSessions.js";
import { Sidebar } from "./Sidebar.js";
import { useConnection } from "./useConnection.js";
import { adjacentWorktree, focusRegion, isMac, navShortcut, useNav, waitingTab } from "./nav.js";
import type { View } from "./view.js";
import { WorktreeView } from "./WorktreeView.js";
import { showTab } from "./hiddenTabs.js";
import { PanelFiles, WorktreePanel, type SearchRequest } from "./WorktreePanel.js";
import { activateFile, closeFile, movePath, noFileTabs, openFile, pinFile, setDirty, type FileTabs, type OpenOptions } from "./fileTabs.js";
import { FileViewer, revealLabel } from "./FileViewer.js";
import { baseName, extOf, joinPath, parentPath } from "./files.js";
import { PrPanel } from "./pr.js";
import { ChangesPanel, gitActions } from "./changes/ChangesPanel.js";
import { DiffView } from "./changes/DiffView.js";
import { InfoPanel } from "./changes/InfoPanel.js";
import { orToast } from "./fileLinks/FileLinks.js";
import { isProgram, typeByName } from "./preview/kind.js";
import { HtmlPreviews, isHtml } from "./htmlPreview.js";
import { changedPaths, useGitChanges } from "./changes/gitChanges.js";
import { changeOf, diffKey, type DiffSpec } from "./changes/model.js";
import { EmptyState, LoadingState } from "./primitives/States.js";
import { ArrowLeft, Menu, Network } from "lucide-react";
import { ConnectionBanner, useLostAt } from "./ConnectionBanner.js";
import { connectThemeHost, localThemeHost, themeContext, type ThemeHost } from "./theme/engine.js";
import { AssistantButton, AssistantPanel, AssistantSettingsSection, AssistantStore, routeContext, suggestions, type AppLink } from "./assistant/index.js";
import { fileItem, mentionItems, selectionAttachments, type RefInit } from "./assistant/mentions.js";
import type { MentionSource } from "./assistant/Composer.js";
import { Icon, ICON } from "./icons.js";
import { AgentBoardSettings } from "./agents/AgentBoardSettings.js";
import { AgentPermissionSettings } from "./agents/AgentPermissionSettings.js";
import { LiveUsageSettings } from "./statusbar/LiveUsageSettings.js";
import { AgentOrchestrationSettings } from "./orchestration/OrchestrationSettings.js";
import { ProjectSetupContext, type OpenProjectSetup } from "./create/ProjectSetup.js";
import { ProjectSettingsPage } from "./projectSettings/ProjectSettingsPage.js";
import { OpenUrlContext } from "./openUrl.js";
import { AvatarClientContext, iconOf, ProjectIcon } from "./projectIcon/index.js";
import { AddProjectContext, AddProjectDialog, ProjectsFolderSettings, type AddProjectMachine, type AddProjectTab, type OpenAddProject } from "./addProject/index.js";
import { StatusBar, useStatusBarVisible } from "./statusbar/index.js";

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
  /** Desktop only: open a host file with its default app, or show it in its folder. */
  hostFiles?: HostFiles;
  /** Opens a URL in the user's default browser (desktop: shell.openExternal). Default: window.open. */
  openExternal?: (url: string) => void;
  /** Puts text on the system clipboard (desktop: the bridge to main). Default: navigator.clipboard. */
  copyText?: (text: string) => Promise<void>;
  /**
   * Desktop: the system clipboard's image as PNG bytes (null when it has
   * none) and whether it has one. Terminals upload a pasted image to the
   * session's machine and paste its path. Without them (web, mobile)
   * terminals use the browser's paste event and clipboard API.
   */
  readClipboardImage?: () => Promise<Uint8Array | null>;
  clipboardHasImage?: () => Promise<boolean>;
  /** Embedded web views (desktop). Without one, browser tabs offer a link instead. */
  browserHost?: BrowserHost;
  /** The desktop shell's in-app updater. Web clients have none. */
  updates?: UpdatesHost;
  /** The desktop shell's check of the background service's version after an update. */
  daemonHost?: DaemonHost;
  /** System notifications and the Dock count (desktop on macOS). */
  osNotifications?: OsNotificationsHost;
  /** Opens DevTools websockets to headless browsers; tests and the harness pass a fake. */
  cdpSocket?: CdpSocketFactory;
  /**
   * The client reaches the host daemon over its local socket (desktop).
   * Remote access settings are local-socket only; paired web clients get
   * an explanation instead.
   */
  localClient?: boolean;
  /** Where user themes and the theme choice are kept (desktop: its data folder). Default: localStorage. */
  themeHost?: ThemeHost;
}

/** What "Distill selection" and similar entry points hand to the knowledge flow. */
export type KnowledgeRequest = { kind: "terminal"; text: string; worktreeId: string; machine: string; sessionId?: string | undefined };

/** The knowledge view's source and a key that remounts the panel for each new request. */
interface KnowledgeOpen {
  seq: number;
  machine: string;
  source?: KnowledgeSource;
  /** The terminal session the source text was selected in. */
  sessionId?: string | undefined;
}

let toastSeq = 0;

export function App({
  connection,
  pickDirectory,
  hostPathForFile,
  hostFiles,
  openExternal,
  copyText,
  readClipboardImage,
  clipboardHasImage,
  browserHost,
  updates,
  daemonHost,
  osNotifications,
  cdpSocket = browserSocket,
  localClient = false,
  themeHost,
}: AppProps) {
  const status = useConnection(connection);
  const lostAt = useLostAt(status);
  // Themes are per device; the shell keeps them (theme/engine.ts).
  useEffect(() => connectThemeHost(themeHost ?? localThemeHost()), [themeHost]);
  const updateView = useUpdates(updates);
  const daemonNotice = useDaemonNotice(daemonHost);
  const client = status.state === "connected" ? status.client : null;
  const [fleet] = useState(() => new Fleet());
  useEffect(() => {
    fleet.setClient(client);
  }, [fleet, client]);
  useEffect(() => () => fleet.setClient(null), [fleet]);
  const entries = useSyncExternalStore(fleet.subscribe, fleet.entries);
  const hostState = entries[0]!.state;

  const nav = useNav();
  const { machine, view, setView, tabs, lastWorktree } = nav;
  const statusBar = useStatusBarVisible();
  /** File tabs per `${machine}/${worktreeId}`, beside that worktree's terminals. */
  const [fileTabs, setFileTabs] = useState<Record<string, FileTabs>>({});
  const updateFileTabs = useCallback((key: string, fn: (t: FileTabs) => FileTabs) => setFileTabs((all) => {
    const cur = all[key] ?? noFileTabs;
    const next = fn(cur);
    return next === cur ? all : { ...all, [key]: next };
  }), []);
  /** A path the Files tab shows ("Reveal in Files" on a diff). */
  const [revealRequest, setRevealRequest] = useState<{ path: string; dir?: boolean; seq: number } | null>(null);
  /** The worktree whose Delete worktree dialog is open (sidebar row menu, palette). */
  const [deleting, setDeleting] = useState<{ machine: string; worktreeId: string } | null>(null);
  /** The project whose Remove from Aven dialog is open (sidebar project row menu). */
  const [removingProject, setRemovingProject] = useState<{ machine: string; projectId: string } | null>(null);
  /** Cmd/Ctrl+P or Cmd/Ctrl+Shift+F: the Files tab's search box should take focus. */
  const [searchRequest, setSearchRequest] = useState<SearchRequest | null>(null);
  const searchHandled = useCallback(() => setSearchRequest(null), []);
  const [panes] = useState(() => new BrowserPanes(browserHost ?? null));
  const [previews] = useState(() => new HtmlPreviews(fleet.host));
  /** The page last opened: a double click in the tree opens it once. */
  const lastPage = useRef({ key: "", at: 0 });
  useEffect(() => panes.listen(), [panes]);
  const paneStates = useSyncExternalStore(panes.subscribe, panes.getState);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [knowledge, setKnowledge] = useState<KnowledgeOpen>({ seq: 0, machine: HOST });
  /** A session with no worktree (instant, machine-wide) to show in the instant-session window, on any machine. */
  const [instant, setInstant] = useState<{ machine: string; sessionId: string; seq: number } | null>(null);
  /** Opens the knowledge view for a worktree, with a source when one was picked. */
  const openKnowledge = (r: KnowledgeRequest) => {
    setKnowledge((k) => ({ seq: k.seq + 1, machine: r.machine, source: terminalSource(r.text), sessionId: r.sessionId }));
    setView({ kind: "knowledge", worktreeId: r.worktreeId });
  };

  // Code split off the first load comes once the first listings are in, so it never competes with them.
  useEffect(() => {
    if (hostState.loaded) void preloadViews();
  }, [hostState.loaded]);

  const remote = machine ? hostState.machines.get(machine) : undefined;
  const entry = entries.find((e) => e.id === machine);
  const store = entry ? fleet.store(machine) : null;
  const state = entry?.state ?? null;

  const machineLabel = (id: string) =>
    id === HOST ? (hostState.info?.hostname ?? "This computer") : (hostState.machines.get(id)?.name ?? id);
  const knowledgeCount = useDraftCount();

  // --- Add project: one dialog for every entry point ---
  const [adding, setAdding] = useState<{ machine: string; tab: AddProjectTab } | null>(null);
  // Project settings: the page, opened from the sidebar's project menu, Projects and setup-script links.
  const settingsSeq = useRef(0);
  const openProjectSetup: OpenProjectSetup = (m, projectId, section = "worktrees") => {
    const v: View = { kind: "project", projectId, section, seq: ++settingsSeq.current };
    if (m === machine) go(v);
    else nav.selectMachine(m, v);
  };
  const openAddProject: OpenAddProject = (m = machine, tab = "folder") => {
    nav.setDrawerOpen(false);
    setAdding({ machine: m, tab });
  };
  const addTargets: AddProjectMachine[] = [
    { id: HOST, label: machineLabel(HOST), os: hostState.info?.os ?? "", store: hostState.client ? fleet.host : null },
    ...[...hostState.machines.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((m) => {
        const st = m.state === MachineState.CONNECTED && fleet.has(m.id) ? fleet.store(m.id) : null;
        return { id: m.id, label: m.name, os: m.os || st?.getState().info?.os || "", store: st?.getState().client ? st : null };
      }),
  ];
  /** A project was added or cloned: open its main checkout. */
  const projectAdded = (m: string, p: Project) => {
    setAdding(null);
    const wts = fleet.has(m) ? [...fleet.store(m).getState().worktrees.values()].filter((w) => w.projectId === p.id) : [];
    const main = wts.find((w) => w.isMain) ?? wts[0];
    if (main) nav.openWorktree(m, main.id);
    else nav.selectMachine(m, { kind: "projects" });
    toast({ text: `Added ${p.name} on ${machineLabel(m)}` });
  };
  // Home's Needs you list: the sidebar badge counts the same items (agents and PRs alike).
  /** Connected remotes for the instant window, by name: their machine-wide sessions show there after the host's. */
  const instantMachines = entries
    .filter((e) => e.id !== HOST && e.state.client && hostState.machines.get(e.id)?.state === MachineState.CONNECTED)
    .map((e) => ({ id: e.id, label: machineLabel(e.id), state: e.state }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const needs = needsYou(shownEntries(entries), machineLabel);
  const needsText = needs.length ? needsLabel(needs) : "";

  const { selectMachine } = nav;
  /** A bot (a template run machine-wide) opens in the main area, in its chat. */
  const openBot = (machineId: string, agentId: string) => go({ kind: "bot", machine: machineId, agentId });
  /** Stop a bot on its machine. */
  const stopBot = (machineId: string, agentId: string) => fleet.store(machineId).stopAgent(agentId);
  /**
   * A machine-wide session just started elsewhere (a Start dialog) may not be in its machine's store yet: whether
   * it is a bot (its own view) or an instant session (the instant window) is decided once its agent arrives.
   */
  const [pendingOpen, setPendingOpen] = useState<{ machine: string; sessionId: string; at: number } | null>(null);
  /** "bot" with its agent id, "instant", or null while the store does not know the session yet. */
  const machineWide = (machineId: string, sessionId: string): { bot: string } | "instant" | null => {
    const st = entries.find((e) => e.id === machineId)?.state;
    const agent = st ? [...st.agents.values()].find((a) => a.sessionId === sessionId) : undefined;
    if (agent) return isBot(agent) ? { bot: agent.id } : "instant";
    const s = st?.sessions.get(sessionId);
    return s && !s.agentId ? "instant" : null;
  };
  const openMachineWide = (machineId: string, sessionId: string, kind: { bot: string } | "instant") => {
    if (kind === "instant") setInstant((i) => ({ machine: machineId, sessionId, seq: (i?.seq ?? 0) + 1 }));
    else openBot(machineId, kind.bot);
  };
  useEffect(() => {
    if (!pendingOpen) return;
    const kind = machineWide(pendingOpen.machine, pendingOpen.sessionId);
    const late = Date.now() - pendingOpen.at > 3000;
    if (kind || late) {
      setPendingOpen(null);
      openMachineWide(pendingOpen.machine, pendingOpen.sessionId, kind ?? "instant");
      return;
    }
    const t = setTimeout(() => setPendingOpen((p) => (p ? { ...p } : p)), 3100 - (Date.now() - pendingOpen.at));
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingOpen, entries]);
  const openSession = (machineId: string, worktreeId: string, sessionId: string) => {
    if (!worktreeId) {
      // An instant (machine-wide) session, on this computer or a remote: the instant-session window shows it;
      // a bot's opens its view under Agents.
      const kind = machineWide(machineId, sessionId);
      if (kind) return openMachineWide(machineId, sessionId, kind);
      return setPendingOpen({ machine: machineId, sessionId, at: Date.now() });
    }
    // A tab closed with "Keep running in background" comes back when the session is opened.
    showTab(sessionId);
    nav.openWorktree(machineId, worktreeId, sessionId);
  };

  /**
   * Restart or resume an ended agent and open its new session; a failure is
   * a toast. Resolves false when it failed.
   */
  const restartAgent = async (machineId: string, agentId: string, resume: boolean): Promise<boolean> => {
    try {
      const a = await fleet.store(machineId).restartAgent(agentId, resume);
      if (a.sessionId) openSession(machineId, a.worktreeId, a.sessionId);
      return true;
    } catch (e) {
      toast({ text: `Could not ${resume ? "resume" : "restart"} the agent: ${describeError(e)}`, bad: true });
      return false;
    }
  };

  /** A candidate's source as a link: its session while that exists, else its worktree. */
  const sourceLink: ResolveSource = (s) => {
    const m = s.machine ?? HOST;
    if (!fleet.has(m)) return undefined;
    const st = fleet.store(m).getState();
    const sessionId = s.sessionId || (s.agentId ? st.agents.get(s.agentId)?.sessionId : undefined);
    const session = sessionId ? st.sessions.get(sessionId) : undefined;
    if (session) {
      const agent = [...st.agents.values()].find((a) => a.sessionId === session.id);
      return { label: `${sessionLabel(session, agent)} session`, open: () => openSession(m, session.worktreeId, session.id) };
    }
    const w = s.worktreeId ? st.worktrees.get(s.worktreeId) : undefined;
    if (w) return { label: worktreeLabel(w, st.projects.get(w.projectId)?.name), open: () => nav.openWorktree(m, w.id) };
    return undefined;
  };

  const inbox = useNotifications(fleet);

  // The Aven assistant: its store outlives the panel, so a reply keeps streaming while it is closed.
  const [assistant] = useState(() => new AssistantStore());
  useEffect(() => assistant.setClient(hostState.client), [assistant, hostState.client]);
  const assistantOpen = useSyncExternalStore(assistant.subscribe, () => assistant.getState().open);
  /** The panel is a column at the right edge (wide) or a full-screen sheet (phone). */
  const assistantColumn = assistantOpen && !nav.narrow;
  const addNotices = inbox.add;
  useEffect(
    () =>
      assistant.onFinished((r) => {
        if (assistant.getState().open) return;
        const at = Date.now();
        addNotices([
          {
            id: `assistant:${r.threadId}:${at}`,
            kind: r.ok ? "assistant-done" : "assistant-error",
            machine: HOST,
            title: r.title || "Aven",
            verb: r.ok ? "Aven answered" : "Aven could not answer",
            where: "",
            detail: r.detail,
            atUnixMs: at,
            target: { kind: "assistant", threadId: r.threadId },
          },
        ]);
      }),
    [assistant, addNotices],
  );
  useEffect(
    () =>
      assistant.onProposed((c) => {
        const at = Date.now();
        addNotices([
          {
            id: `assistant:card:${c.actionId}`,
            kind: "assistant-action",
            machine: HOST,
            title: c.title,
            verb: "Aven proposes an action",
            where: c.machine,
            detail: "Waiting for Run or Dismiss",
            atUnixMs: at,
            target: { kind: "assistant", threadId: c.threadId },
          },
        ]);
      }),
    [assistant, addNotices],
  );
  const openNotice = (t: NoticeTarget) => {
    nav.setDrawerOpen(false);
    if (t.kind === "session") return openSession(t.machine, t.worktreeId, t.sessionId);
    if (t.kind === "worktree") return nav.openWorktree(t.machine, t.worktreeId);
    if (t.kind === "assistant") {
      assistant.selectThread(t.threadId);
      return assistant.open();
    }
    // The copy may have been cleared from the list since.
    if (hostState.transfers.has(t.transferId)) nav.setTransfersOpen(true);
  };
  /** Bumped to open the inbox. */
  const [inboxRequest, setInboxRequest] = useState(0);
  const osNotify = useOsNotifications({
    host: osNotifications,
    inbox,
    machineLabel: hostState.machines.size > 0 ? machineLabel : null,
    onOpen: openNotice,
    onOpenInbox: () => {
      if (nav.narrow) nav.setDrawerOpen(true);
      setInboxRequest((n) => n + 1);
    },
  });

  // A machine that was removed: back to the host.
  useEffect(() => {
    if (machine && hostState.listed.has("machines") && !hostState.machines.has(machine)) selectMachine(HOST);
  }, [machine, hostState]);

  const worktree = view.kind === "worktree" ? state?.worktrees.get(view.worktreeId) : undefined;
  // The selected worktree went away (removed here or elsewhere), or its machine
  // is not connected: back to its machine. A view restored at launch waits for
  // the host's machine list, and for a remote machine that is still connecting.
  /** The selected remote's connection (fleet.ts remoteLink); "live" for the host. */
  const remoteConn = machine === HOST ? "live" : remoteLink(remote, state, status.state === "connected");
  const machineSettling = !state && machine !== HOST && (!hostState.listed.has("machines") || remoteConn === "connecting");
  useEffect(() => {
    if (view.kind === "worktree" && (state ? state.listed.has("worktrees") && !worktree : !machineSettling)) setView({ kind: "home" });
  }, [view, worktree, state, machineSettling]);
  const graphProject = view.kind === "graph" ? state?.projects.get(view.projectId) : undefined;
  useEffect(() => {
    if (view.kind === "graph" && (state ? state.listed.has("projects") && !graphProject : !machineSettling)) setView({ kind: "home" });
  }, [view, graphProject, state, machineSettling]);
  /** The open board's name, once its project is known; the board of no project needs none. */
  const board = view.kind === "board" && state && (!view.projectId || state.projects.has(view.projectId)) ? boardName(state, view.projectId) : undefined;
  useEffect(() => {
    if (view.kind === "board" && (state ? state.listed.has("projects") && !board : !machineSettling)) setView({ kind: "home" });
  }, [view, board, state, machineSettling]);
  const settingsProject = view.kind === "project" ? state?.projects.get(view.projectId) : undefined;
  useEffect(() => {
    if (view.kind === "project" && (state ? state.listed.has("projects") && !settingsProject : !machineSettling)) setView({ kind: "home" });
  }, [view, settingsProject, state, machineSettling]);

  const pageTitles: Partial<Record<View["kind"], string>> = {
    home: "Home",
    agents: "Bots",
    bot: "Bots",
    settings: "Settings",
    knowledge: "Knowledge",
    projects: "Projects",
    machines: "Machines",
  };
  const title = settingsProject ? `${settingsProject.name} settings` : view.kind === "project" ? "Project settings" : (pageTitles[view.kind] ?? machineLabel(machine));
  const showWorktree = view.kind === "worktree" && !!worktree && !!store && !!state;
  const showBoard = board !== undefined && !!state && !!store;
  const showGraph = view.kind === "graph" && !!graphProject && !!state;
  const project = worktree ? state?.projects.get(worktree.projectId) : undefined;

  const env: FileEnv = {
    machines: entries.filter((e) => e.state.client).map((e) => ({ id: e.id, label: machineLabel(e.id), client: e.state.client })),
    label: machineLabel,
    client: (id) => entries.find((e) => e.id === id)?.state.client ?? null,
    host: fleet.host,
    hostPathForFile,
    hostFiles,
    // openSystem is declared further down; called only after render.
    openLink: (url) => openSystem(url),
  };

  /** The open worktree's uncommitted changes: the Changes tab, its count, Info and open diff tabs share them. */
  const gitClient = worktree ? env.client(machine) : null;
  const git = useGitChanges(gitClient, machine, worktree?.id ?? "", worktree?.path ?? "");
  /** Stage, unstage, discard and commit in that worktree (the Changes tab). */
  const worktreeId = worktree?.id ?? "";
  const gitActionsFor = useMemo(() => (gitClient && worktreeId ? gitActions(gitClient, worktreeId) : null), [gitClient, worktreeId]);

  /** A diff from the Changes tab, as a tab beside the file tabs (preview: replaced by the next single click). */
  const openDiff = (spec: DiffSpec, preview: boolean) => {
    if (worktree) updateFileTabs(`${machine}/${worktree.id}`, (t) => openFile(t, diffKey(spec), { preview, focus: false, diff: spec }));
  };

  /**
   * The file explorer is the worktree's Files tab (the right sidebar): shows it, opening the panel, in the open
   * worktree or else the machine's last one, and reveals path in the tree when given.
   */
  const showFiles = (reveal?: string, dir = false) => {
    const id = view.kind === "worktree" ? view.worktreeId : lastWorktree[machine];
    if (!id || !state?.worktrees.has(id)) {
      toast({ text: "Open a worktree first: its files are in the Files tab of the worktree details." });
      return;
    }
    if (view.kind !== "worktree" || view.worktreeId !== id) nav.openWorktree(machine, id);
    if (assistantColumn) assistant.close();
    nav.setPanelTab("files");
    nav.setPanelOpen(true);
    if (reveal) setRevealRequest((r) => ({ path: reveal, dir, seq: (r?.seq ?? 0) + 1 }));
  };

  /** A file or folder dragged from the Files tab onto a machine in the sidebar: copy it to that machine's last worktree, else home. */
  const dropOnMachine = (machineId: string, p: DragPayload) => {
    const last = lastWorktree[machineId];
    const dir = (last && fleet.has(machineId) ? fleet.store(machineId).getState().worktrees.get(last)?.path : undefined) ?? "~";
    transferInto(env, p, machineId, dir)
      .then((t) => t && nav.setTransfersOpen(true))
      .catch(() => {
      // The transfer shows its own error in the Transfers panel when it starts;
      // a refused start (UNIMPLEMENTED, not connected) has nowhere better to go.
    });
  };

  /** Every navigation goes through here: the sidebar, the shortcuts, page links. */
  const go = (v: View) => {
    nav.setDrawerOpen(false);
    if (v.kind === "knowledge" && !v.worktreeId) {
      setKnowledge((k) => ({ seq: k.seq + 1, machine }));
      return setView({ kind: "knowledge", worktreeId: lastWorktree[machine] });
    }
    if (v.kind === "worktree") {
      // An agent of the worktree waits for input: open on its tab rather than the last one used.
      const sid = state ? waitingTab(state.agents.values(), v.worktreeId, tabs[`${machine}/${v.worktreeId}`]) : undefined;
      if (sid) showTab(sid);
      return nav.openWorktree(machine, v.worktreeId, sid);
    }
    setView(v);
  };

  /** A board on any machine; with an item, that item ready to answer. */
  const openBoard = (m: string, projectId: string, itemId?: string) => {
    const v: View = { kind: "board", projectId, ...(itemId ? { itemId, seq: Date.now() } : {}) };
    if (m === machine) go(v);
    else nav.selectMachine(m, v);
  };

  // Cmd/Ctrl+1..4, Alt+Up/Down, Cmd/Ctrl+B (nav.ts). Capture phase, so a
  // focused terminal or form does not swallow them first.
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** The palette's "Forward port…" dialog. */
  const [forwarding, setForwarding] = useState(false);
  /** Bumped to open the instant-session start menu. */
  const [instantStart, setInstantStart] = useState(0);
  const create = useQuickCreate({
    machineName: machineLabel(machine),
    store,
    state,
    worktree,
    hostConnected: Boolean(hostState.client),
    openWorktree: (id, sessionId) => (sessionId && showTab(sessionId), nav.openWorktree(machine, id, sessionId)),
    startInstant: () => setInstantStart((n) => n + 1),
    newProfile: () => go({ kind: "agents", tab: "settings", templates: { newProfile: Date.now() } }),
    addProject: () => openAddProject(machine),
    onError: (text) => toast({ text, bad: true }),
  });
  const paletteItems = paletteOpen
    ? [
        ...actionItems(create.actions, {
          toggleSidebar: () => (nav.narrow ? nav.setDrawerOpen(!nav.drawerOpen) : nav.toggleSidebar()),
          sidebarCollapsed: nav.collapsed,
          togglePanel: view.kind === "worktree" ? () => nav.setPanelOpen(!nav.panel.open) : null,
          panelOpen: nav.panel.open,
          markAllRead: inbox.markAllRead,
          unread: inbox.unread,
          updates: updates && updateView ? { view: updateView, send: (c) => updates.send(c) } : null,
        }),
        {
          id: "action:files",
          group: "Actions" as const,
          label: "Files",
          keywords: ["files", "browse", "explorer", "open in files", "file tree"],
          ...(view.kind === "worktree" || (lastWorktree[machine] && state?.worktrees.has(lastWorktree[machine])) ? {} : { reason: "Open a worktree first" }),
          run: () => showFiles(),
        },
        {
          id: "action:forward-port",
          group: "Actions" as const,
          label: "Forward port…",
          keywords: ["port forward", "tunnel", "ssh -L", "localhost"],
          ...(hostState.client ? {} : { reason: "Not connected to the daemon" }),
          run: () => setForwarding(true),
        },
        ...(view.kind === "worktree" && worktree
          ? (() => {
              const key = `${machine}/${worktree.id}`;
              const open = (paneStates[key] ?? panes.pane(key)).open;
              return [
                { id: "action:wt-browser", group: "Actions" as const, label: open ? "Hide browser" : "Show browser", keywords: ["browser", "preview", "web", "headless"], run: () => panes.setOpen(key, !open) },
                ...(worktree.isMain
                  ? []
                  : [{ id: "action:wt-remove", group: "Actions" as const, label: "Remove worktree…", keywords: ["delete worktree"], run: () => setDeleting({ machine, worktreeId: worktree.id }) }]),
              ];
            })()
          : []),
        { id: "action:assistant", group: "Actions" as const, label: assistantOpen ? "Close Aven assistant" : "Ask Aven", keywords: ["assistant", "chat", "question"], run: () => assistant.toggle() },
        ...navigationItems(entries, machineLabel, {
          go,
          openWorktree: (m, id, sid) => (sid && showTab(sid), nav.openWorktree(m, id, sid)),
          openSession,
          openProjects: (m) => nav.selectMachine(m, { kind: "projects" }),
          openBoard: (m, id) => openBoard(m, id),
          restartAgent: (m, id, resume) => void restartAgent(m, id, resume),
        }),
      ]
    : [];

  const shortcut = useRef<(e: KeyboardEvent) => void>(() => {});
  shortcut.current = (e) => {
    const el = document.activeElement;
    const s = navShortcut(e, isMac(), Boolean(el?.closest(".xterm")));
    if (!s) return;
    // Alt+Up/Down moves lines in the code editor; Cmd/Ctrl+K starts its chords.
    if ((s.kind === "worktree" || s.kind === "palette") && el?.closest(".monaco-editor")) return;
    e.preventDefault();
    e.stopPropagation();
    if (s.kind === "palette") return setPaletteOpen((o) => !o);
    if (s.kind === "region") return void focusRegion(s.dir);
    if (s.kind === "assistant") return assistant.toggle();
    if (s.kind === "destination") return go({ kind: s.to });
    if (s.kind === "graph") {
      if (worktree) return go({ kind: "graph", projectId: worktree.projectId });
      if (view.kind === "graph") {
        // Back to the worktree of that project used last, else its main checkout.
        const last = state?.worktrees.get(lastWorktree[machine] ?? "");
        const back = last?.projectId === view.projectId ? last : [...(state?.worktrees.values() ?? [])].filter((w) => w.projectId === view.projectId).sort(worktreeOrder)[0];
        if (back) go({ kind: "worktree", worktreeId: back.id });
      }
      return;
    }
    if (s.kind === "toggle-panel") {
      if (view.kind === "worktree") togglePanel();
      return;
    }
    if (s.kind === "find-file" || s.kind === "find-text") {
      if (view.kind !== "worktree") return;
      if (assistantColumn) assistant.close();
      nav.setPanelTab("files");
      nav.setPanelOpen(true);
      setSearchRequest((r) => ({ mode: s.kind === "find-file" ? "name" : "text", seq: (r?.seq ?? 0) + 1 }));
      return;
    }
    if (s.kind === "toggle-sidebar") {
      if (nav.narrow) return nav.setDrawerOpen(!nav.drawerOpen);
      return nav.toggleSidebar();
    }
    if (!state) return;
    const next = adjacentWorktree(state, worktree?.id, s.dir, (pid) => nav.isProjectClosed(machine, pid));
    if (next) go({ kind: "worktree", worktreeId: next });
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => shortcut.current(e);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // --- URLs: agents' xdg-open/open, Open buttons ---

  const toast = (t: Omit<Toast, "id">) => {
    const id = ++toastSeq;
    setToasts((ts) => [...ts.slice(-3), { ...t, id }]);
  };
  const dismiss = (id: number) => setToasts((ts) => ts.filter((t) => t.id !== id));

  // The background service was updated in place: once per update (at).
  const upgradeShown = useRef(0);
  useEffect(() => {
    if (daemonNotice.state !== "upgraded" || daemonNotice.at === upgradeShown.current) return;
    upgradeShown.current = daemonNotice.at;
    toast(upgradeToast(daemonNotice));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [daemonNotice]);

  // A remote's avend was updated in place: once per machine and update (at).
  const machineUpgradesShown = useRef(new Map<string, bigint>());
  useEffect(() => {
    for (const m of hostState.machines.values()) {
      const t = machineUpgradedText(m);
      const at = m.daemonUpdate?.atUnixMs;
      if (!t || at === undefined || machineUpgradesShown.current.get(m.id) === at) continue;
      machineUpgradesShown.current.set(m.id, at);
      toast(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostState.machines]);

  /** Copies text and says so ("Copied <what>"); resolves true once copied, false when the clipboard refused. */
  const copy = (text: string, what = text): Promise<boolean> => {
    const write = copyText ?? ((t: string) => navigator.clipboard.writeText(t));
    // A clipboard that is missing (an insecure origin) throws at once: still a failure to say.
    return new Promise<void>((resolve) => resolve(write(text))).then(
      () => (toast({ text: `Copied ${what}` }), true),
      (e: unknown) => (toast({ text: `Could not copy ${what}: ${copyFailure(e)}.`, bad: true }), false),
    );
  };
  /** Copies a forward's URL and says so. */
  const copyUrl = (url: string) => copy(url);
  const openSystem = (url: string) => {
    if (!isExternal(url)) {
      toast({ text: `Not opening ${url}: outside the app, Aven opens only web, mail and Obsidian note links.`, bad: true });
      return;
    }
    if (openExternal) openExternal(url);
    else window.open(url, "_blank", "noopener,noreferrer");
  };
  /** Shows url in a new tab of the worktree's browser pane, and shows that worktree. */
  const openInAven = (machineId: string, worktreeId: string, url: string) => {
    nav.openWorktree(machineId, worktreeId);
    panes.openTab(`${machineId}/${worktreeId}`, url);
  };
  /**
   * An HTML file, rendered, where Settings › Browser says: a tab of the worktree's browser pane (the one already
   * showing it, reloaded) or the system browser. A client with no embedded browser (the phone's) uses a tab of its own.
   */
  const openPage = async (m: string, wt: Worktree, path: string) => {
    const key = `${m}/${wt.id}`;
    const page = `${key}:${path}`;
    if (lastPage.current.key === page && Date.now() - lastPage.current.at < 600) return;
    lastPage.current = { key: page, at: Date.now() };
    // Browsers open a window only during the click, so before the daemon has answered.
    const tab = openExternal ? null : window.open("", "_blank");
    try {
      const url = await previews.open(m, path, wt.path);
      if (tab) {
        tab.opener = null;
        tab.location.replace(url);
      } else if (getSettings().openUrlsIn === "aven" && panes.host) {
        const shown = panes.pane(key).tabs.find((t) => previews.fileOf(t.url)?.path === path);
        if (!shown) return openInAven(m, wt.id, url);
        nav.openWorktree(m, wt.id);
        panes.setOpen(key, true);
        panes.activate(key, shown.id);
        panes.show(key, shown.id, url);
      } else if (openExternal) openSystem(url);
      // The browser refused the window: its button is a click of its own.
      else toast({ text: `${baseName(path)} is ready`, action: { label: "Open", run: () => openSystem(url) } });
    } catch (e) {
      tab?.close();
      lastPage.current = { key: "", at: 0 };
      toast({
        text: `Could not show ${baseName(path)} in the browser: ${describeError(e)}`,
        bad: true,
        action: { label: "Edit source", run: () => void openPath(m, wt, path, { preview: false, focus: true, source: true }) },
      });
    }
  };
  /** Opens a file of a worktree: a tab beside its terminals, or for HTML the page in the browser, unless its source or a line of it is asked for. False when no tab was opened. */
  const openPath = (m: string, wt: Worktree, path: string, how: OpenOptions): boolean => {
    if (isHtml(path) && !how.source && !how.line && !how.link?.find) {
      void openPage(m, wt, path);
      return false;
    }
    updateFileTabs(`${m}/${wt.id}`, (t) => openFile(t, path, how));
    return true;
  };
  /** Loads a served page again; the daemon may serve it at a new URL since it restarted. */
  const reloadPage = async (key: string, tab: WebTab, wt: Worktree) => {
    const file = previews.fileOf(tab.url);
    if (!file) return;
    try {
      panes.show(key, tab.id, await previews.open(file.machine, file.path, wt.path));
    } catch (e) {
      toast({ text: `Could not reload ${baseName(file.path)}: ${describeError(e)}`, bad: true });
    }
  };
  /** A file was saved in the editor: the browser tabs showing it load it again. */
  const pageSaved = (m: string, wt: Worktree, path: string) => {
    const key = `${m}/${wt.id}`;
    for (const t of panes.pane(key).tabs) {
      const f = previews.fileOf(t.url);
      if (f?.machine === m && f.path === path) void reloadPage(key, t, wt);
    }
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
    if (!isOpenable(url)) {
      return toast({
        text: `Not opening ${r.url} from ${from}: a session can open only http, https and mailto links, since a file: or app link could start a program on this computer.`,
        bad: true,
      });
    }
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
  /**
   * A link the user clicked in a terminal. A localhost link on a remote
   * machine is forwarded first (same number here when free, else the next
   * one up; the toast says when it changed); one on the host opens as is.
   */
  const openTerminalLink = async (url: string, where: "system" | "aven" | "default", from: { machineId: string; sessionId: string }) => {
    const m = from.machineId;
    const on = machineLabel(m);
    if (!isOpenable(url)) {
      return toast({ text: `Not opening ${url}: a terminal link opens only http, https and mailto links, since a file: or app link could start a program on this computer.`, bad: true });
    }
    const target = where === "default" ? getSettings().openUrlsIn : where;
    let reached;
    try {
      reached = await reachFromHost(url, m, fleet.host, true);
    } catch (e) {
      return toast({ text: `Could not forward ${url} from ${on}: ${describeError(e)}`, bad: true });
    }
    const note = reached.forward ? forwardNotice(reached.forward, on) : null;
    const st = fleet.has(m) ? fleet.store(m).getState() : null;
    const wt = st?.sessions.get(from.sessionId)?.worktreeId || undefined;
    if (target === "aven" && isWebUrl(reached.url)) {
      const pane: [string, string] | undefined = wt ? [m, wt] : fallbackPane(m);
      if (pane) {
        openInAven(pane[0], pane[1], reached.url);
        if (note) toast({ text: note });
        return;
      }
      toast({ text: `Opened ${reached.url} in the system browser: open a worktree first to use Aven's browser pane` });
    }
    openSystem(reached.url);
    if (note) toast({ text: note, action: wt && isWebUrl(reached.url) ? { label: "Open in Aven", run: () => openInAven(m, wt, reached.url) } : undefined });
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

  /** The worktree panel's toggle: while the assistant holds the right edge, it gives the edge back. */
  const togglePanel = () => {
    if (assistantColumn) {
      assistant.close();
      return nav.setPanelOpen(true);
    }
    nav.setPanelOpen(!nav.panel.open);
  };
  const baseRoute = routeContext(view, machine, state, machineLabel(machine), worktree ? tabs[`${machine}/${worktree.id}`] : undefined);
  // The @ picker of Ask Aven: every machine's items, and the current worktree's files.
  const mentionNow = useRef({ machine, worktreeId: worktree?.id ?? "", machineLabel });
  mentionNow.current = { machine, worktreeId: worktree?.id ?? "", machineLabel };
  const filesClient = state?.client ?? null;
  const filesRoot = worktree?.path ?? "";
  const filesWorktree = worktree?.id ?? "";
  const mentionSource = useMemo<MentionSource>(
    () => ({
      items: () => mentionItems(fleet.entries(), mentionNow.current.machineLabel, mentionNow.current),
      ...(filesClient && filesRoot
        ? {
            files: (q: string, signal: AbortSignal) =>
              filesClient.findFiles({ root: filesRoot, query: q, limit: 8 }, signal).then((r) => r.files.map((f, i) => fileItem(machine === HOST ? "" : machine, filesWorktree, f.path, i))),
          }
        : {}),
    }),
    [fleet, filesClient, filesRoot, filesWorktree, machine],
  );
  /** "Ask Aven about this": the selection quoted, and its terminal (the agent's, when an agent runs there) as a reference. */
  const askAboutSelection = (text: string, sessionId: string) => {
    const st = state;
    const s = st?.sessions.get(sessionId);
    let ref: RefInit | null = null;
    if (st && s) {
      const machineId = machine === HOST ? "" : machine;
      const wt = st.worktrees.get(s.worktreeId);
      const where = wt ? ` · ${worktreeLabel(wt, st.projects.get(wt.projectId)?.name)}` : "";
      const agent = s.agentId ? st.agents.get(s.agentId) : undefined;
      ref = agent
        ? { kind: "agent", machineId, id: agent.id, path: "", label: `${agent.profile || kindLabel(agent.kind, st.agentKinds)}${where}` }
        : { kind: "terminal", machineId, id: s.id, path: "", label: `${sessionLabel(s, undefined)}${where}` };
    }
    assistant.open(undefined, selectionAttachments(text, ref));
  };
  // The current theme rides along for get_theme; read when a message is sent.
  const route = {
    ...baseRoute,
    context: {
      ...baseRoute.context,
      get themeJson() {
        return themeContext();
      },
    },
  };
  /** An in-app link in a reply. On phones the sheet closes so the target shows. */
  const openAppLink = (l: AppLink) => {
    const m = l.machine && fleet.has(l.machine) ? l.machine : HOST;
    if (nav.narrow) assistant.close();
    const st = fleet.has(m) ? fleet.store(m).getState() : null;
    switch (l.kind) {
      case "project":
        return nav.selectMachine(m, { kind: "projects" });
      case "worktree":
        return nav.openWorktree(m, l.id);
      case "pr":
        nav.setPanelTab("pr");
        return nav.openWorktree(m, l.id);
      case "agent": {
        const a = st?.agents.get(l.id);
        if (!a) return toast({ text: `That agent is gone from ${machineLabel(m)}`, bad: true });
        // Ended and its terminal closed (e.g. a shell command that exited): say so, rather than open nothing.
        if (!st?.sessions.has(a.sessionId) && (a.status === AgentStatus.DONE || a.status === AgentStatus.ERROR)) {
          toast({ text: `That agent has ended${a.statusDetail ? ` (${a.statusDetail})` : ""} and its terminal is closed`, bad: a.status === AgentStatus.ERROR });
          return a.worktreeId ? nav.openWorktree(m, a.worktreeId) : undefined;
        }
        return openSession(m, a.worktreeId, a.sessionId);
      }
      case "note":
        return go({ kind: "knowledge" });
      case "page": {
        // The daemon still offers "files": the file explorer is the worktree's Files tab now.
        if (l.id === "files") return showFiles();
        const pages: Record<string, View> = {
          home: { kind: "home" },
          projects: { kind: "projects" },
          agents: { kind: "agents" },
          // The Providers tab became Settings › Agents (Agent CLIs); Profiles is the Bots page's Settings tab.
          providers: { kind: "settings", section: "agents" },
          profiles: { kind: "agents", tab: "settings" },
          knowledge: { kind: "knowledge" },
          machines: { kind: "machines" },
          settings: { kind: "settings" },
        };
        const v = pages[l.id];
        // Profiles are per machine: a link to another machine's page goes there.
        if (v && l.id === "profiles" && m !== machine) return nav.selectMachine(m, v);
        if (v) return go(v);
      }
    }
  };

  /** save_agent_profile cards: Save goes to the action's machine with the normal call; Edit… opens the editor there. */
  const assistantProfiles = {
    save: async (machineId: string, profile: AgentProfile, create: boolean) => {
      const m = machineId && fleet.has(machineId) ? machineId : HOST;
      if (machineId && m === HOST) throw new Error("That machine is no longer in Aven");
      const client = fleet.store(m).getState().client;
      if (!client) throw new Error(`${machineLabel(m)} is not connected`);
      await client.saveAgentProfile(profile, { create });
      // The Bots page of that machine, if open, shows what was saved.
      if (view.kind === "agents" && view.tab === "settings" && m === machine) setView({ ...view, templates: { savedProfile: { name: profile.name, seq: Date.now() } } });
    },
    edit: (machineId: string, profile: AgentProfile, replace: boolean) => {
      const m = machineId && fleet.has(machineId) ? machineId : HOST;
      if (nav.narrow) assistant.close();
      nav.selectMachine(m, { kind: "agents", tab: "settings", templates: { profileDraft: { profile, replace, seq: Date.now() } } });
    },
  };

  const paneKey = worktree ? `${machine}/${worktree.id}` : "";
  const pane = paneKey ? (paneStates[paneKey] ?? panes.pane(paneKey)) : null;

  const terminalEnv: TerminalEnv = {
    readClipboardImage,
    clipboardHasImage,
    hostPathForFile,
    toast,
    machineLabel,
    openLink: (url, where, from) => void openTerminalLink(url, where, from),
    copyText: (text) => (copyText ?? ((t: string) => navigator.clipboard.writeText(t)))(text),
  };

  // Worktree views stay mounted after the user leaves them (keptViews.ts): the most recent few, hidden, so coming
  // back shows the terminals as they were, with no replay from the daemon. Only the shown one is active.
  const currentKey = showWorktree && worktree ? `${machine}/${worktree.id}` : null;
  const splitKey = (key: string): [string, string] => {
    const i = key.lastIndexOf("/");
    return [key.slice(0, i), key.slice(i + 1)];
  };
  const keptRef = useRef<Kept>(noKept);
  keptRef.current = nextKept(keptRef.current, currentKey, (key) => {
    const [m, id] = splitKey(key);
    return fleet.has(m) && !!entries.find((e) => e.id === m)?.state.worktrees.has(id);
  });
  /** The last git change count each kept worktree saw while shown: its diff tabs refetch only when it is shown again. */
  const gitSeqs = useRef(new Map<string, number>());
  if (currentKey) gitSeqs.current.set(currentKey, git.seq);
  for (const k of gitSeqs.current.keys()) if (!keptRef.current.order.includes(k)) gitSeqs.current.delete(k);

  /**
   * One worktree view. Hidden ones (active false) keep their terminals and editors but have no panel, browser
   * pane, shortcuts or focus, and their tab changes are remembered without opening the worktree.
   */
  const renderWorktree = (key: string, m: string, wtStore: Store, st: StoreState, wt: Worktree, active: boolean) => {
    const shown = active && worktree && store && state ? { worktree, store, state } : null;
    return (
      <WorktreeView
        key={key}
        active={active}
        store={wtStore}
        state={st}
        worktree={wt}
        project={st.projects.get(wt.projectId)}
        layoutKey={key}
        machine={{ name: machineLabel(m), host: m === HOST }}
        onOpenElsewhere={(other, id) => openSession(m, other, id)}
        activeSessionId={tabs[key]}
        onActivate={(id) => {
          updateFileTabs(key, (t) => activateFile(t, null));
          if (active) openSession(m, wt.id, id);
          else nav.rememberTab(m, wt.id, id);
        }}
        fileTabs={fileTabs[key] ?? noFileTabs}
        fileActions={{
          activate: (p) => updateFileTabs(key, (t) => activateFile(t, p)),
          pin: (p) => updateFileTabs(key, (t) => pinFile(t, p)),
          close: (p) => updateFileTabs(key, (t) => closeFile(t, p)),
        }}
        fileLinks={{
          open: (p, how) => openPath(m, wt, p, how),
          changeOf: (p) => (active && git.data ? changeOf(git.data, wt.path, p) : null),
          reveal: showFiles,
          system: (p) => {
            // A name without an extension may be a program's, and those never open with the system.
            return m === HOST && hostFiles && extOf(p) && !isProgram(p, typeByName(p)) ? () => orToast(toast, () => hostFiles.open(p)) : null;
          },
          copy: (text) => (copyText ?? ((t: string) => navigator.clipboard.writeText(t)))(text),
          toast,
        }}
        renderFile={(tab, visible, control) =>
          tab.diff ? (
            <DiffView
              key={tab.path}
              client={st.client}
              worktreeId={wt.id}
              worktreePath={wt.path}
              spec={tab.diff}
              seq={active ? git.seq : (gitSeqs.current.get(key) ?? 0)}
              onOpenFile={tab.diff.status === "D" ? undefined : () => void openPath(m, wt, joinPath(wt.path, tab.diff!.path), { preview: false, focus: true })}
              onReveal={() => {
                const p = joinPath(wt.path, tab.diff!.path);
                showFiles(tab.diff!.status === "D" ? parentPath(p) : p);
              }}
            />
          ) : (
            <FileViewer
              key={tab.path}
              env={env}
              machine={m}
              path={tab.path}
              reveal={tab.reveal}
              autoFocus={tab.focus && visible}
              control={control}
              onDirty={(d) => updateFileTabs(key, (t) => setDirty(t, tab.path, d))}
              onPreview={isHtml(tab.path) ? () => void openPage(m, wt, tab.path) : undefined}
              onSaved={() => pageSaved(m, wt, tab.path)}
            />
          )
        }
        {...(shown ? shownProps(shown.worktree, shown.store, shown.state) : {})}
      />
    );
  };
  /** The shown worktree's panel, browser pane and terminal actions. */
  const shownProps = (worktree: Worktree, store: Store, state: StoreState) => ({
    panelOpen: nav.panel.open && !assistantColumn,
    panelSheet: nav.panel.sheet,
    onTogglePanel: togglePanel,
    panel: (
      <WorktreePanel
        tab={nav.panel.tab}
        onTab={nav.setPanelTab}
        width={nav.panel.width}
        onWidth={nav.setPanelWidth}
        sheet={nav.panel.sheet}
        onClose={() => nav.setPanelOpen(false)}
        portsCount={new Set((state.ports ?? []).filter((p) => p.worktreeId === worktree.id).map((p) => p.port)).size}
        changesCount={git.data ? changedPaths(git.data) : null}
        scope={{ worktree: worktreeLabel(worktree, project?.name), project: project?.name ?? "project", machine: machineLabel(machine) }}
        files={
          <PanelFiles
            key={`${machine}/${worktree.id}`}
            env={env}
            machine={machine}
            worktree={worktree}
            activePath={fileTabs[`${machine}/${worktree.id}`]?.active ?? null}
            onOpen={(p, how) => {
              openPath(machine, worktree, p, how);
              // A sheet covers the file: get it out of the way.
              if (nav.panel.sheet) nav.setPanelOpen(false);
            }}
            reveal={revealRequest}
            onMoved={(from, to) => updateFileTabs(`${machine}/${worktree.id}`, (t) => movePath(t, from, to))}
            onCopy={(text, what) => copy(text, what)}
            request={searchRequest}
            onRequestHandled={searchHandled}
          />
        }
        changes={
          <ChangesPanel
            git={git}
            actions={gitActionsFor}
            draftKey={`${machine}/${worktree.id}`}
            activeKey={fileTabs[`${machine}/${worktree.id}`]?.active ?? null}
            onOpen={(spec, preview) => {
              openDiff(spec, preview);
              if (nav.panel.sheet) nav.setPanelOpen(false);
            }}
          />
        }
        pr={
          <PrPanel
            store={store}
            state={state}
            worktree={worktree}
            onActivate={(id) => openSession(machine, worktree.id, id)}
            fallback={
              <EmptyState>
                {worktree.branch ? (
                  <>
                    No pull request for <code>{worktree.branch}</code>. Pull requests show here once the branch has one on GitHub.
                  </>
                ) : (
                  "No pull request: HEAD is detached, so there is no branch to track."
                )}
              </EmptyState>
            }
          />
        }
        ports={
          <PortsStrip
            hostStore={fleet.host}
            hostState={hostState}
            state={state}
            machine={machine}
            machineName={machineLabel(machine)}
            worktree={worktree}
            onOpenUrl={(url, wt) => openUrl(machine, url, wt)}
            onCopyUrl={copyUrl}
          />
        }
        portsFoot={
          <button type="button" className="btn ghost small-btn ctx-foot-link" title={`All ports on ${machineLabel(machine)}, on the Machines page`} onClick={() => nav.selectMachine(machine, { kind: "machines" })}>
            <Icon icon={Network} size={ICON.sm} />
            <span className="ellipsis">All ports on {machineLabel(machine)}</span>
          </button>
        }
        info={
          <InfoPanel
            client={state.client}
            worktree={worktree}
            projectName={project?.name ?? "—"}
            machineName={machineLabel(machine)}
            git={git}
            onChanges={() => nav.setPanelTab("changes")}
            onCopy={(text, what) => copy(text, what)}
          />
        }
      />
    ),
    browserOpen: pane?.open ?? false,
    onBrowserTab: () => void panes.openTab(paneKey, ""),
    onDistill: (text: string, sessionId: string) => openKnowledge({ kind: "terminal", text, worktreeId: worktree.id, machine, sessionId }),
    onAskAven: askAboutSelection,
    browser: (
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
          served={(tab) => {
            const file = previews.fileOf(tab.url);
            if (!file) return null;
            const text = (typeByName(file.path)?.view ?? "text") === "text";
            return {
              path: file.path,
              reload: () => void reloadPage(paneKey, tab, worktree),
              edit: text ? () => void openPath(machine, worktree, file.path, { preview: false, focus: true, source: true }) : undefined,
            };
          }}
        />
      ) : null
    ),
  });


  return (
    <AddProjectContext.Provider value={openAddProject}>
    <AvatarClientContext.Provider value={hostState.client}>
    <ProjectSetupContext.Provider value={openProjectSetup}>
    <OpenUrlContext.Provider value={openSystem}>
    <TerminalEnvContext.Provider value={terminalEnv}>
    <div
      className={`shell ${nav.drawerOpen ? "nav-open" : ""} ${nav.collapsed ? "rail" : ""} ${assistantColumn ? "asst-open" : ""} ${statusBar ? "has-statusbar" : ""}`}
      style={{ "--sidebar-w": `${nav.sidebarWidth}px` } as CSSProperties}
    >
      {/* Phones only: the drawer's Menu button and where you are. Wide windows have no top bar. */}
      <header className="mobile-bar">
        <IconButton
          icon={Menu}
          label="Menu"
          iconSize={ICON.nav}
          className="nav-toggle"
          aria-expanded={nav.drawerOpen}
          onClick={() => nav.setDrawerOpen(!nav.drawerOpen)}
        />
        <span className="mobile-title ellipsis" title={worktree ? worktreeBranch(worktree) : undefined}>
          {worktree ? worktreeLabel(worktree, project?.name) : graphProject ? `${graphProject.name} graph` : (board ?? title)}
        </span>
        {needs.length > 0 ? (
          <button type="button" className="badge attention mobile-badge" aria-label={needsText} onClick={() => go({ kind: "home" })}>
            {needs.length}
          </button>
        ) : null}
      </header>
      {nav.drawerOpen ? <div className="nav-scrim" aria-hidden onClick={() => nav.setDrawerOpen(false)} /> : null}
      <Sidebar
        nav={nav}
        hostStore={fleet.host}
        hostState={hostState}
        store={store}
        state={state}
        machineLabel={machineLabel}
        needs={needs.length}
        needsLabel={needsText}
        status={status}
        onView={go}
        onDropPath={dropOnMachine}
        tools={
          <>
            <PaletteButton onOpen={() => setPaletteOpen(true)} />
            <QuickCreateMenu actions={create.actions} collapsed={nav.collapsed} />
            <AssistantButton store={assistant} />
          </>
        }
        inbox={<Inbox inbox={inbox} machineLabel={machineLabel} showMachine={hostState.machines.size > 0} onOpen={openNotice} openRequest={inboxRequest} />}
        onCopyPath={copyUrl}
        onDeleteWorktree={(w) => setDeleting({ machine, worktreeId: w.id })}
        onRemoveProject={(p) => setRemovingProject({ machine, projectId: p.id })}
        bots={runningBots(shownEntries(entries))}
        onStopBot={stopBot}
        update={updates ? <UpdatePill host={updates} view={updateView} collapsed={nav.collapsed} /> : null}
      />
      {/* Flush only once the worktree is there: a restored worktree view whose machine is still connecting (or
          whose lists are loading) is an ordinary padded page until then, never Home's content without its padding. */}
      <main className={`main ${showWorktree || showGraph || showBoard || view.kind === "bot" ? "flush" : ""}`}>
        {/* macOS inset title bar: a strip to drag the window by; worktree views drag by their tab strip. */}
        {showWorktree || showGraph || showBoard ? null : <div className="page-drag" aria-hidden />}
        <ConnectionBanner status={status} connection={connection} lostAt={lostAt} remote={view.kind === "machines" ? undefined : remote}
          onMachines={() => go({ kind: "machines" })}
          onRetryRemote={remote ? () => void fleet.host.connectMachine(remote.id).catch(() => {}) : undefined}
          remoteStale={!!state && state.listed.size > 0}
        />
        {daemonHost ? <DaemonBanner host={daemonHost} notice={daemonNotice} /> : null}
        {keptRef.current.order.map((key) => {
          const [m, id] = splitKey(key);
          const st = entries.find((e) => e.id === m)?.state;
          const wt = st?.worktrees.get(id);
          return st && wt && fleet.has(m) ? renderWorktree(key, m, fleet.store(m), st, wt, key === currentKey) : null;
        })}
        {view.kind === "bot" ? (
          <BotView
            key={`${view.machine}/${view.agentId}`}
            machine={view.machine}
            machineLabel={machineLabel(view.machine)}
            store={fleet.has(view.machine) ? fleet.store(view.machine) : null}
            state={entries.find((e) => e.id === view.machine)?.state ?? null}
            agentId={view.agentId}
            onBack={() => go({ kind: "agents" })}
            onRestart={(id, resume) => restartAgent(view.machine, id, resume)}
          />
        ) : showGraph && graphProject && state ? (
          <ProjectGraph
            key={`${machine}/${graphProject.id}`}
            state={state}
            project={graphProject}
            prefsKey={`${machine}/${graphProject.id}`}
            narrow={nav.narrow}
            onOpenWorktree={(id) => go({ kind: "worktree", worktreeId: id })}
            onOpenSession={(wt, id) => openSession(machine, wt, id)}
          />
        ) : showBoard && view.kind === "board" ? (
          <BoardPage
            key={`${machine}/${view.projectId}`}
            store={store}
            state={state}
            projectId={view.projectId}
            focus={view.itemId ? { itemId: view.itemId, seq: view.seq ?? 0 } : undefined}
            narrow={nav.narrow}
            onOpenSession={(wt, id) => openSession(machine, wt, id)}
            onToast={toast}
          />
        ) : showWorktree ? null : (
          <>
            <header className="main-header">
              {view.kind === "projects" || view.kind === "agents" || view.kind === "knowledge" ? (
                <IconButton icon={ArrowLeft} label="Back to Home" className="back-home" onClick={() => go({ kind: "home" })} />
              ) : null}
              <h1>
                {settingsProject ? <ProjectIcon {...iconOf(settingsProject)} size={ICON.lg} /> : null}
                {title}
              </h1>
            </header>
            {view.kind === "agents" ? (
              <AgentsPage
                tab={view.tab ?? "running"}
                onTab={(tab) => go({ kind: "agents", tab })}
                entries={entries}
                machineLabel={machineLabel}
                onOpen={openBot}
                onStop={stopBot}
                onPicked={(p) => openBot(p.machine, p.agent.id)}
                templates={
                  <AgentTemplates
                    entries={entries}
                    linkOf={(id) => (id === HOST ? "live" : remoteLink(hostState.machines.get(id), entries.find((e) => e.id === id)?.state, status.state === "connected"))}
                    machine={machine}
                    machineLabel={machineLabel}
                    newProfile={view.templates?.newProfile}
                    profileDraft={view.templates?.profileDraft}
                    savedProfile={view.templates?.savedProfile}
                    onOpen={openSession}
                    onOpenBot={openBot}
                  />
                }
              />
            ) : view.kind === "settings" ? (
              <SettingsView
                hostState={hostState}
                localClient={localClient}
                embeddedBrowser={Boolean(browserHost)}
                onProfiles={() => go({ kind: "agents", tab: "settings" })}
                agentClis={<AgentClis entries={entries} machineLabel={machineLabel} />}
                pickDirectory={pickDirectory}
                assistant={<AssistantSettingsSection store={assistant} kinds={hostState.agentKinds} />}
                telegram={<TelegramSettings machines={env.machines} />}
                projectsFolder={<ProjectsFolderSettings machines={env.machines} />}
                agentPermissions={
                  <>
                    <AgentPermissionSettings machines={env.machines} />
                    <AgentBoardSettings machines={env.machines} />
                    <AgentOrchestrationSettings machines={env.machines} />
                  </>
                }
                liveUsage={<LiveUsageSettings machines={env.machines} />}
                jumpTo={view.section ? { section: view.section, seq: view.seq ?? 0 } : undefined}
                updates={updates}
                updateView={updateView}
                osNotifications={osNotify}
                daemonWaiting={daemonHost ? <DaemonWaiting host={daemonHost} notice={daemonNotice} /> : undefined}
              />
            ) : view.kind === "knowledge" ? (
              <KnowledgeView
                key={knowledge.seq}
                hostState={hostState}
                state={state}
                machine={knowledge.machine}
                machineLabel={machineLabel(knowledge.machine)}
                worktreeId={view.worktreeId}
                source={knowledge.source}
                openExternal={localClient ? openSystem : undefined}
                sourceSessionId={knowledge.sessionId}
                sourceLink={sourceLink}
                onClose={() =>
                  setView(view.worktreeId && state?.worktrees.has(view.worktreeId) ? { kind: "worktree", worktreeId: view.worktreeId } : { kind: "home" })
                }
              />
            ) : view.kind === "projects" ? (
              <ProjectsPage
                entries={entries}
                machine={machine}
                machineLabel={machineLabel}
                        onOpen={(m, id) => nav.openWorktree(m, id)}
                onGraph={(m, id) => (m === machine ? go({ kind: "graph", projectId: id }) : nav.selectMachine(m, { kind: "graph", projectId: id }))}
              />
            ) : view.kind === "machines" ? (
              <MachinesPage
                hostStore={fleet.host}
                hostState={hostState}
                status={status}
                machine={machine}
                remote={remote}
                state={state}
                onSelect={(id) => nav.selectMachine(id, { kind: "machines" })}
                onAdded={(id) => nav.selectMachine(id, { kind: "machines" })}
                onDropPath={dropOnMachine}
              >
                {state ? (
                  <PortsPanel
                    hostStore={fleet.host}
                    hostState={hostState}
                    state={state}
                    machine={machine}
                    label={machineLabel}
                    onOpenUrl={(url, wt) => openUrl(machine, url, wt)}
                    onCopyUrl={copyUrl}
                    onWorktree={(id) => go({ kind: "worktree", worktreeId: id })}
                  />
                ) : null}
              </MachinesPage>
            ) : view.kind === "project" && settingsProject && store ? (
              <ProjectSettingsPage
                key={`${machine}/${settingsProject.id}`}
                store={store}
                project={settingsProject}
                machineName={hostState.machines.size > 0 ? machineLabel(machine) : undefined}
                homeDir={state?.info?.homeDir ?? ""}
                jumpTo={view.section ? { section: view.section, seq: view.seq ?? 0 } : undefined}
                onRemove={() => setRemovingProject({ machine, projectId: settingsProject.id })}
                onOpenUrl={openSystem}
                onCopy={(text) => copy(text)}
                onReveal={machine === HOST && hostFiles ? (p) => hostFiles.reveal(p) : undefined}
                revealLabel={revealLabel()}
              />
            ) : view.kind === "worktree" || view.kind === "graph" || view.kind === "board" || view.kind === "project" ? (
              // The worktree view or a project graph restored at launch, before its machine connects or its lists load.
              <div className="page">
                <LoadingState
                  label={
                    remoteConn === "connecting"
                      ? `Connecting to ${machineLabel(machine)}… The ${view.kind === "graph" ? "project graph" : view.kind === "board" ? "board" : view.kind === "project" ? "project settings" : "worktree"} open${view.kind === "project" ? "" : "s"} once it is connected.`
                      : view.kind === "graph"
                        ? "Loading the project graph…"
                        : view.kind === "board"
                        ? "Loading the board…"
                        : view.kind === "project"
                          ? "Loading the project…"
                          : "Loading the worktree…"
                  }
                />
              </div>
            ) : (
              <Home
                entries={entries}
                hostState={hostState}
                status={status}
                lostAt={lostAt}
                machineLabel={machineLabel}
                storeOf={(id) => fleet.store(id)}
                knowledgeCount={knowledgeCount}
                onView={go}
                onOpenSession={openSession}
                onRestartAgent={restartAgent}
                onOpenWorktree={(m, id) => nav.openWorktree(m, id)}
                onOpenBoard={openBoard}
                onOpenPr={(m, id) => {
                  nav.setPanelTab("pr");
                  nav.setPanelOpen(true);
                  nav.openWorktree(m, id);
                }}
                forwards={
                  <ForwardsCard
                    entries={entries}
                    hostState={hostState}
                    hostStore={fleet.host}
                    live={status.state === "connected"}
                    machineLabel={machineLabel}
                    onOpenUrl={(m, url) => openUrl(m, url)}
                    onCopyUrl={copyUrl}
                    onManage={() => nav.selectMachine(HOST, { kind: "machines" })}
                  />
                }
              />
            )}
          </>
        )}
      </main>
      {statusBar ? <StatusBar
          fleet={fleet}
          entries={entries}
          machine={machine}
          machineLabel={machineLabel}
          narrow={nav.narrow}
          onOpenSettings={() => go({ kind: "settings", section: "status-bar", seq: Date.now() })}
        /> : null}
      <InstantSessions
        state={hostState}
        machines={instantMachines}
        pickDirectory={pickDirectory}
        reveal={instant}
        startRequest={instantStart}
        browser={browserHost ? panes : undefined}
      />
      {assistantOpen ? (
        <AssistantPanel
          store={assistant}
          route={route}
          suggestions={suggestions(view, route)}
          kinds={hostState.agentKinds}
          sheet={nav.narrow}
          onOpenLink={openAppLink}
          onOpenUrl={openSystem}
          onProviders={() => {
            if (nav.narrow) assistant.close();
            go({ kind: "settings", section: "agents" });
          }}
          mentions={mentionSource}
          profiles={assistantProfiles}
        />
      ) : null}
      {paletteOpen ? <CommandPalette items={paletteItems} onClose={() => setPaletteOpen(false)} onAsk={(text) => assistant.open(text)} /> : null}
      {create.dialog}
      {forwarding ? <ForwardPortDialog hostStore={fleet.host} hostState={hostState} machine={machine} label={machineLabel} onClose={() => setForwarding(false)} /> : null}
      {adding ? (
        <AddProjectDialog
          machines={addTargets}
          initialMachine={adding.machine}
          initialTab={adding.tab}
          pickDirectory={pickDirectory}
          onDone={projectAdded}
          onClose={() => setAdding(null)}
          onManageMachines={() => {
            setAdding(null);
            go({ kind: "machines" });
          }}
        />
      ) : null}
      {updates ? <UpdateCard host={updates} view={updateView} live={liveSessions(entries.map((e) => e.state))} onOpenSettings={() => go({ kind: "settings" })} /> : null}
      {deleting && fleet.has(deleting.machine) ? (
        (() => {
          const st = fleet.store(deleting.machine);
          const w = st.getState().worktrees.get(deleting.worktreeId);
          if (!w) return null;
          const name = worktreeLabel(w, st.getState().projects.get(w.projectId)?.name);
          return (
            <DeleteWorktreeDialog
              store={st}
              worktree={w}
              name={name}
              onCancel={() => setDeleting(null)}
              onRemoved={() => {
                setDeleting(null);
                if (view.kind === "worktree" && view.worktreeId === w.id && machine === deleting.machine) setView({ kind: "home" });
                toast({ text: `Deleted worktree ${name}` });
              }}
            />
          );
        })()
      ) : null}
      {removingProject && fleet.has(removingProject.machine) ? (
        (() => {
          const on = removingProject.machine;
          const st = fleet.store(on);
          const p = st.getState().projects.get(removingProject.projectId);
          if (!p) return null;
          return (
            <RemoveProjectDialog
              store={st}
              project={p}
              onCancel={() => setRemovingProject(null)}
              onError={(e) => {
                setRemovingProject(null);
                toast({ text: `Could not remove ${p.name} from Aven: ${describeError(e)}`, bad: true });
              }}
              onRemoved={(worktreeIds) => {
                setRemovingProject(null);
                if (machine === on) {
                  const off = (view.kind === "worktree" && worktreeIds.includes(view.worktreeId)) || ((view.kind === "graph" || view.kind === "project") && view.projectId === p.id);
                  if (off) setView({ kind: "home" });
                }
                toast({ text: `Removed ${p.name} from Aven; its folder stays on disk` });
              }}
            />
          );
        })()
      ) : null}
      <Toasts toasts={toasts} onDismiss={dismiss} />
    </div>
    </TerminalEnvContext.Provider>
    </OpenUrlContext.Provider>
    </ProjectSetupContext.Provider>
    </AvatarClientContext.Provider>
    </AddProjectContext.Provider>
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
  machine,
  machineLabel,
  worktreeId,
  source,
  openExternal,
  sourceSessionId,
  sourceLink,
  onClose,
}: {
  hostState: StoreState;
  state: StoreState | null;
  /** Machine id of the worktree ("" = host). */
  machine: string;
  machineLabel: string;
  worktreeId?: string | undefined;
  source?: KnowledgeSource | undefined;
  /** Desktop on the host only: opens notes in the host's Obsidian. */
  openExternal?: ((url: string) => void) | undefined;
  sourceSessionId?: string | undefined;
  sourceLink: ResolveSource;
  onClose: () => void;
}) {
  const client = hostState.client;
  if (!client) return <EmptyState title="Not connected to the daemon">Knowledge needs this computer's daemon: notes are distilled and saved here.</EmptyState>;
  const remote = machine !== HOST;
  const wt = worktreeId ? state?.worktrees.get(worktreeId) : undefined;
  const projectId = !remote ? wt?.projectId : undefined;
  return (
    <KnowledgePage
      client={client}
      transcriptsClient={remote ? (state?.client ?? undefined) : undefined}
      machine={machine}
      machineLabel={machineLabel}
      worktree={wt ? { id: wt.id, path: wt.path } : undefined}
      projectId={projectId}
      projectName={wt ? state?.projects.get(wt.projectId)?.name : undefined}
      initialSource={source}
      openExternal={openExternal}
      sourceLink={sourceLink}
      sourceSessionId={sourceSessionId}
      onClose={onClose}
    />
  );
}
