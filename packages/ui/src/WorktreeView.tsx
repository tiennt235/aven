import { GitCompareArrows, MessageSquare, PanelRight, SquareTerminal, X } from "lucide-react";
import { IconButton } from "./primitives/IconButton.js";
import { ContextMenu, MenuButton, MenuItem, MenuLabel, MenuSeparator, menuPoint } from "./primitives/Menu.js";
import { StatusBadge, StatusMark } from "./primitives/StatusBadge.js";
import { EmptyState, ErrorState, LoadingState } from "./primitives/States.js";
import { tablistKeys } from "./primitives/Tabs.js";
import { Icon, ICON } from "./icons.js";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { AgentStatus, SessionEndReason, type Agent, type Project, type Session, type Worktree } from "@aven/protocol";
import { hideTab, mainAgentSession, showTab, useHiddenTabs } from "./hiddenTabs.js";
import { useSettings } from "./settings.js";
import { CloseRunningDialog } from "./CloseRunningDialog.js";
import type { FileTab, FileTabs } from "./fileTabs.js";
import type { FileControl } from "./FileViewer.js";
import { baseName } from "./files.js";
import { fileIcon } from "./filetree/fileIcons.js";
import { Modal } from "./Modal.js";
import { StartWithProfile } from "./profiles/StartWithProfile.js";
import { agentStatusText, bannerDetail, byCreated, isExited, sessionLabel, worktreeLabel } from "./model.js";
import { StartAgentForm } from "./create/QuickCreate.js";
import { SkipsPromptsMark } from "./agents/SkipsPrompts.js";
import { KindIcon } from "./kinds/kindIcons.js";
import { RestartActions, agentEnded } from "./agents/Restart.js";
import { NoSetupHint, SetupWaitBanners } from "./create/SetupBanners.js";
import { NewTabButton } from "./kinds/NewTabButton.js";
import type { Store, StoreState } from "./store.js";
import { TerminalPane } from "./TerminalPane.js";
import { ChatView } from "./chat/ChatView.js";
import { chatSupported } from "./chat/model.js";
import { agentView, setAgentView, useAgentViews } from "./chat/viewMode.js";
import { useAction } from "./useAction.js";
import { DRAWER_QUERY, isMac, useMedia } from "./nav.js";
import { formatKeys } from "./shortcuts.js";
import { SplitView, type PaneSpec } from "./layout/SplitView.js";
import { useLayout } from "./layout/useLayout.js";
import { guestHideId, guestSessions } from "./orchestration/nesting.js";
import { ProjectGraph } from "./graph/ProjectGraph.js";
import { MorphLayer, nodeSessions, paneSessions, type MorphPair } from "./graph/morph.js";
import type { Rect } from "./graph/layout.js";
import { useGraphPrefs, type WorktreeMode } from "./graph/viewMode.js";
import { groupShortcut } from "./layout/keys.js";
import {
  activate,
  canMoveToward,
  closeGroup,
  fileKey,
  focus,
  focusedGroup,
  focusedTab,
  groupOf,
  groups,
  moveToward,
  neighbor,
  parseKey,
  rects,
  sessionKey,
  splitWith,
  type Dir,
  type Group,
  type Layout,
  type Space,
  type TabKey,
} from "./layout/tree.js";

/**
 * A worktree: a tab per terminal session and file in tab groups (split
 * horizontally and vertically, layout/), each strip ending in + (the
 * new-tab menu), the details-panel toggle at the top right, then the tabs.
 */
export function WorktreeView({
  store,
  state,
  worktree,
  project,
  activeSessionId,
  onActivate,
  panel,
  panelOpen,
  panelSheet,
  onTogglePanel,
  browser,
  browserOpen,
  onBrowserTab,
  onDistill,
  onAskAven,
  fileTabs,
  fileActions,
  renderFile,
  layoutKey,
  graphKey,
  onOpenElsewhere,
  machine,
}: {
  store: Store;
  state: StoreState;
  worktree: Worktree;
  project: Project | undefined;
  activeSessionId: string | undefined;
  onActivate: (sessionId: string) => void;
  /** The context panel (Files, Changes, PR, Ports, Info), shown when panelOpen. */
  panel?: ReactNode;
  panelOpen?: boolean;
  /** The panel is a sheet over the terminals (narrow windows). */
  panelSheet?: boolean;
  onTogglePanel?: () => void;
  /** The browser pane, shown beside the terminals when open. */
  browser?: ReactNode;
  browserOpen?: boolean;
  /** The new-tab menu's "Browser tab": a new tab in the worktree's browser pane (web tabs, headless browsers), opening the pane. */
  onBrowserTab?: () => void;
  /** "Distill selection" in a terminal, with that terminal's session id. */
  onDistill?: (text: string, sessionId: string) => void;
  /** "Ask Aven about this": the selected terminal text and its session. */
  onAskAven?: (text: string, sessionId: string) => void;
  /** Files open as tabs after the terminals (opened from the Files panel). */
  fileTabs?: FileTabs;
  fileActions?: {
    /** A file to front, or null for the terminals. */
    activate: (path: string | null) => void;
    pin: (path: string) => void;
    close: (path: string) => void;
  };
  /** The viewer of one file tab; visible is false while another tab is in front. */
  renderFile?: (tab: FileTab, visible: boolean, control: (c: FileControl | null) => void) => ReactNode;
  /** Where the tab-group layout is kept: `<machine>/<worktree id>`. */
  layoutKey?: string;
  /** Where Terminals | Graph is kept: `<machine>/<project id>` (per project per device). */
  graphKey?: string;
  /** The graph's Open terminal for a session in another worktree of the project. */
  onOpenElsewhere?: (worktreeId: string, sessionId: string) => void;
  /** The name of the machine this worktree is on and whether it is this computer (the saved-agent dialog's machine option). */
  machine?: { name: string; host: boolean };
}) {
  const [withProfile, setWithProfile] = useState(false);
  const labelOfKeyRef = useRef<(k: TabKey) => string>(() => "");
  // The + row's "…": an agent with a first prompt, or a profile.
  const [withPrompt, setWithPrompt] = useState(false);
  const action = useAction();
  const connected = state.client !== null;
  const settings = useSettings();
  const hidden = useHiddenTabs();
  const all = [...state.sessions.values()].filter((s) => s.worktreeId === worktree.id).sort(byCreated);
  // Workers that agents here started run in their own worktrees; their terminals are also tabs here, beside
  // the coordinator's (orchestration/nesting.ts). Closing one here hides it here only.
  const guests = guestSessions(state, worktree.id);
  const guestList = [...guests.values()].map((g) => g.session);
  const guestHidden = (id: string) => hidden.has(guestHideId(worktree.id, id));
  // Tabs closed with "Keep running in background" are left out until opened again.
  const sessions = [...all.filter((s) => !hidden.has(s.id)), ...guestList.filter((s) => !guestHidden(s.id))].sort(byCreated);
  const ownHidden = all.filter((s) => hidden.has(s.id));
  const hiddenHere = [...ownHidden, ...guestList.filter((s) => guestHidden(s.id))].sort(byCreated);
  /** Hide a tab in this window: a guest only here, an own session everywhere it shows. */
  const hideHere = (id: string) => hideTab(guests.has(id) ? guestHideId(worktree.id, id) : id);
  const showHere = (id: string) => showTab(guests.has(id) ? guestHideId(worktree.id, id) : id);
  const files = fileTabs?.tabs ?? [];
  // Opening a worktree whose main area would be empty shows its main agent, even one hidden with "Keep running in
  // background"; the other hidden ones stay in "N hidden". Once per opening, after the first session list: closing the
  // last tab while here leaves the area empty. Before paint, so the empty state does not flash.
  const openedWith = useRef(false);
  useLayoutEffect(() => {
    if (openedWith.current || !state.listed.has("sessions") || !state.listed.has("agents")) return;
    openedWith.current = true;
    if (sessions.length > 0 || files.length > 0) return;
    const main = mainAgentSession(ownHidden, state.agents);
    if (main) {
      showTab(main.id);
      onActivate(main.id);
    }
  });
  const narrow = useMedia(DRAWER_QUERY);
  useAgentViews();
  /** Whether an agent tab shows its chat (a Claude Code or Codex agent; the default on phones). */
  const chatOn = (s: Session | undefined) => {
    const a = s?.agentId ? state.agents.get(s.agentId) : undefined;
    return Boolean(s && a && chatSupported(a.kind) && agentView(s.id, narrow) === "chat");
  };
  const reducedMotion = useMedia("(prefers-reduced-motion: reduce)");
  // Terminals | Graph, per project per device (DESIGN.md, Project graph).
  const [graphPrefs, setGraphPrefs] = useGraphPrefs(graphKey ?? `${worktree.projectId}`);
  const graphOn = graphPrefs.mode === "graph";
  /** Pane rects the graph morphs its nodes from, on a switch to Graph. */
  const [morphIn, setMorphIn] = useState<ReadonlyMap<string, Rect> | undefined>(undefined);
  /** Node rects the panes grow back from, on a switch to Terminals; pairs once the panes are measured. */
  const [morphBack, setMorphBack] = useState<{ from: ReadonlyMap<string, Rect>; pairs: MorphPair[] | null } | null>(null);
  // A tab hidden in this window goes back where it spawned when shown: beside its parent when that is shown here
  // (placeChild, oldest first, so Show all restores [P | (C1 / C2 / C3)]), else in the focused group. It is not new:
  // no New mark, no announcement.
  const wasHidden = useRef(new Set<TabKey>());
  for (const s of hiddenHere) wasHidden.current.add(sessionKey(s.id));
  /** Sessions an agent opened (`aven terminal open`, `aven agent start`): child key → the key of the terminal that asked. */
  const parentKeys = new Map<TabKey, TabKey>();
  for (const s of sessions) {
    const parent = guests.get(s.id)?.parentSessionId ?? s.parentSessionId;
    if (parent) parentKeys.set(sessionKey(s.id), sessionKey(parent));
  }
  // The main area's size, for placement's room check (phones have no splits: no check).
  const mainEl = useRef<HTMLDivElement>(null);
  const space = useSize(mainEl);
  // Tab groups: every tab has a place in the layout; the tab in front of the focused group is the app's active tab.
  const { layout, update } = useLayout({
    storeKey: layoutKey ?? worktree.id,
    tabs: [...sessions.map((s) => sessionKey(s.id)), ...files.map((t) => fileKey(t.path))],
    appActive: fileTabs?.active ? fileKey(fileTabs.active) : activeSessionId ? sessionKey(activeSessionId) : undefined,
    onAppActivate: (k) => {
      const { kind, id } = parseKey(k);
      if (kind === "session") onActivate(id);
      else fileActions?.activate(id);
    },
    place: { parentOf: (k) => parentKeys.get(k), space: narrow ? undefined : space },
  });
  // Tabs an agent opened beside it while this worktree was open: marked new until they are in front of the focused group, and announced.
  const { unseen, announcement } = useArrivals(layoutKey ?? worktree.id, layout, parentKeys, wasHidden.current, (k) => labelOfKeyRef.current(k), narrow);
  /** Sessions this window closed itself (×, Stop): not announced when they go. */
  const closedHere = useRef(new Set<string>());
  const front = focusedGroup(layout).active;
  const active = front?.startsWith("s:") ? sessions.find((s) => sessionKey(s.id) === front) : undefined;
  /** Each file viewer's save, for "Save" when closing a tab with unsaved edits. */
  const controls = useRef(new Map<string, FileControl>());
  const controlFor = useRef(new Map<string, (c: FileControl | null) => void>());
  const control = (path: string) => {
    let fn = controlFor.current.get(path);
    if (!fn) {
      fn = (c) => (c ? controls.current.set(path, c) : controls.current.delete(path));
      controlFor.current.set(path, fn);
    }
    return fn;
  };
  /** The file tab whose × asked "Save / Discard / Cancel". */
  const [confirmFile, setConfirmFile] = useState<string | null>(null);
  const requestCloseFile = (t: FileTab) => {
    if (t.dirty) return setConfirmFile(t.path);
    fileActions?.close(t.path);
  };
  const saveAndClose = async (path: string) => {
    const ok = (await controls.current.get(path)?.save()) ?? false;
    setConfirmFile(null);
    if (ok) fileActions?.close(path);
    else fileActions?.activate(path); // the viewer shows why (conflict, error)
  };
  const confirmingFile = confirmFile ? files.find((t) => t.path === confirmFile) : undefined;
  /** The running tabs whose close asks "Stop it / Keep running in background / Cancel" (CloseRunningDialog). */
  const [confirm, setConfirm] = useState<readonly string[] | null>(null);
  /** Stopped from a tab: shown as "stopping…", forgotten once they exit. */
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  // Keep each group's tab in front visible when its strip overflows (many tabs, or the browser pane beside it).
  const rootEl = useRef<HTMLDivElement>(null);
  const fronts = groups(layout)
    .map((g) => g.active)
    .join("|");
  useEffect(() => {
    for (const el of rootEl.current?.querySelectorAll(".wt-tabs .tab.active") ?? []) el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [fronts, browserOpen]);
  /** After a move or a keyboard switch: focus that tab's terminal or editor once it has its place. */
  const pendingFocus = useRef<TabKey | null>(null);
  const focusKey = (k: TabKey) => {
    const pane = [...(rootEl.current?.querySelectorAll<HTMLElement>("[data-pane]") ?? [])].find((el) => el.dataset.pane === k);
    // An agent tab showing its chat: its composer (not on touch screens, where focus opens the keyboard).
    const chat = pane?.querySelector<HTMLElement>(".chat:not([hidden])");
    const coarse = globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;
    const target = chat ? (coarse ? tabButton(k) : chat.querySelector<HTMLElement>("textarea") ?? tabButton(k)) : (pane?.querySelector<HTMLElement>("textarea") ?? tabButton(k));
    target?.focus();
  };
  useEffect(() => {
    const k = pendingFocus.current;
    if (!k) return;
    pendingFocus.current = null;
    focusKey(k);
  });
  const departure = useDepartures(all, closedHere.current, (s) => labelOf(s), rootEl, () => {
    const k = focusedGroup(layout).active;
    if (k) focusKey(k);
  });
  const focusPane = (k: TabKey | null | undefined) => {
    if (k) pendingFocus.current = k;
  };
  const tabButton = (k: TabKey) =>
    [...(rootEl.current?.querySelectorAll<HTMLElement>("[data-tab]") ?? [])].find((el) => el.dataset.tab === k)?.querySelector<HTMLElement>('[role="tab"]') ?? null;

  const mac = isMac();
  const setMode = (mode: WorktreeMode, sessionId?: string) => {
    if (mode === graphPrefs.mode) {
      if (sessionId) onActivate(sessionId);
      return;
    }
    if (mode === "graph") {
      setMorphIn(reducedMotion ? undefined : paneSessions(mainEl.current));
      setMorphBack(null);
      setGraphPrefs({ mode });
      return;
    }
    const from = reducedMotion ? null : nodeSessions(mainEl.current);
    setGraphPrefs({ mode });
    setMorphIn(undefined);
    if (sessionId) onActivate(sessionId);
    setMorphBack(from && from.size > 0 ? { from, pairs: null } : null);
    if (sessionId) pendingFocus.current = sessionKey(sessionId);
    else if (front) pendingFocus.current = front;
  };
  // Back to Terminals: measure the panes once they are in place, then the frames travel there from the nodes.
  useLayoutEffect(() => {
    if (!morphBack || morphBack.pairs) return;
    const to = paneSessions(mainEl.current);
    const pairs: MorphPair[] = [];
    for (const [id, from] of morphBack.from) {
      const t = to.get(id);
      const s = sessions.find((x) => x.id === id);
      if (t && s) pairs.push({ key: id, from, to: t, label: labelOf(s) });
    }
    setMorphBack(pairs.length > 0 ? { ...morphBack, pairs } : null);
  });
  // Mod+Shift+G switches, from anywhere in the window (a focused terminal too).
  const modeKey = useRef<(e: KeyboardEvent) => void>(() => {});
  modeKey.current = (e) => {
    if (!(e.shiftKey && (mac ? e.metaKey : e.ctrlKey) && !e.altKey && e.code === "KeyG")) return;
    if (document.activeElement?.closest('[role="dialog"], [role="alertdialog"], .menu')) return;
    e.preventDefault();
    e.stopPropagation();
    if (graphOn) setMode("terminals");
    else {
      setMode("graph");
      requestAnimationFrame(() => rootEl.current?.querySelector<HTMLElement>(".pg-canvas, .pg-list [tabindex='0']")?.focus());
    }
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => modeKey.current(e);
    window.addEventListener("keydown", on, true);
    return () => window.removeEventListener("keydown", on, true);
  }, []);
  const viewSwitch = (
    <span className="segmented wt-view-switch" role="radiogroup" aria-label="View" aria-keyshortcuts={mac ? "Meta+Shift+G" : "Control+Shift+G"} title={`Terminals or graph · ${formatKeys("Mod+Shift+G", mac)}`}>
      {(
        [
          ["terminals", "Terminals"],
          ["graph", "Graph"],
        ] as const
      ).map(([v, label]) => (
        <label key={v} className={graphPrefs.mode === v ? "on" : ""}>
          <input type="radio" name={`wt-view-${worktree.id}`} checked={graphPrefs.mode === v} onChange={() => setMode(v)} />
          {label}
        </label>
      ))}
    </span>
  );
  const panelToggle = onTogglePanel ? (
    <IconButton
      icon={PanelRight}
      label={panelOpen ? "Hide worktree details" : "Show worktree details"}
      aria-pressed={panelOpen}
      aria-keyshortcuts="Control+Alt+B Meta+Alt+B"
      onClick={onTogglePanel}
    />
  ) : null;

  const newShell = async () => {
    const s = await action.run(() => store.createSession(worktree.id, 120, 32));
    if (s) onActivate(s.id);
  };
  /** The + row's Claude Code or Codex: the Start agent menu's call, no prompt; the daemon decides skip_permissions. */
  const newAgent = async (kind: string) => {
    const a = await action.run(() => store.startAgent(worktree.id, kind, "", 120, 32));
    if (a?.sessionId) onActivate(a.sessionId);
  };
  /** Restart or resume an ended agent: its new session takes the ended tab's place. */
  const restart = async (a: Agent, resume: boolean) => {
    const next = await action.run(() => store.restartAgent(a.id, resume));
    if (next?.sessionId) onActivate(next.sessionId);
  };
  const close = async (id: string) => {
    if (guests.has(id)) return hideHere(id);
    closedHere.current.add(id);
    await action.run(() => store.killSession(id, true));
  };
  const labelOf = (s: Session) => {
    const g = guests.get(s.id);
    // A worker's tab is named for its worktree: two Claude Code tabs side by side would not tell which is which.
    return g ? worktreeLabel(g.worktree, project?.name) : sessionLabel(s, s.agentId ? state.agents.get(s.agentId) : undefined);
  };
  /** A worker's tab tooltip: its task and where it runs. */
  const guestFacts = (s: Session) => {
    const g = guests.get(s.id);
    return g ? `Worker: ${g.dispatch.taskTitle}\nRuns in worktree ${worktreeLabel(g.worktree, project?.name)}; closing it here leaves it running` : "";
  };
  /**
   * × or middle-click (several ids: one question for all): exited tabs close; running ones ask
   * first, or stop, or hide, as Settings › Terminal says (closeRunningTab).
   */
  const requestClose = (asked: readonly Session[]) => {
    // A worker's tab here only hides: the worker and its own worktree's tab carry on.
    for (const s of asked) if (guests.has(s.id)) hideHere(s.id);
    const list = asked.filter((s) => !guests.has(s.id));
    for (const s of list) if (isExited(s)) void close(s.id);
    const live = list.filter((s) => !isExited(s) && !stopping.has(s.id));
    if (live.length === 0) return;
    if (settings.closeRunningTab === "stop") return void stopAll(live);
    if (settings.closeRunningTab === "keep") return keepAll(live);
    setConfirm(live.map((s) => s.id));
  };
  const stop = async (s: Session) => {
    setStopping((st) => new Set(st).add(s.id));
    const ok = await action.run(async () => {
      if (s.agentId) await store.stopAgent(s.agentId);
      else await store.killSession(s.id, false);
      return true;
    });
    if (!ok) setStopping((st) => without(st, s.id));
  };
  const stopAll = async (list: readonly Session[]) => {
    setConfirm(null);
    await Promise.all(list.map(stop));
  };
  const keepAll = (list: readonly Session[]) => {
    setConfirm(null);
    // Its group shows the tab beside it (useLayout tells the app).
    for (const s of list) hideHere(s.id);
  };
  /** After the dialog: the first asked tab if it is still there, else the focused group's tab in front. */
  const focusStrip = (ids: readonly string[]) => {
    const root = rootEl.current;
    const own = ids.map((id) => tabButton(sessionKey(id))).find(Boolean);
    (own ?? root?.querySelector<HTMLElement>('.tab-group.focused .tab.active [role="tab"]') ?? root?.querySelector<HTMLElement>('.wt-tabs .tab.active [role="tab"]'))?.focus();
  };
  // Tabs being stopped go away once their session has exited.
  useEffect(() => {
    for (const id of stopping) {
      const s = state.sessions.get(id);
      if (s && !isExited(s)) continue;
      setStopping((st) => without(st, id));
      closedHere.current.add(id);
      if (s) void store.killSession(id, true).catch(() => {});
    }
  }, [stopping, state.sessions, store]);
  const confirming = confirm ? sessions.filter((s) => confirm.includes(s.id) && !isExited(s)) : [];
  // The sessions exited or went away while asking: nothing left to ask.
  useEffect(() => {
    if (confirm && confirming.length === 0) setConfirm(null);
  }, [confirm, confirming.length]);

  // --- Tab groups (layout/): strips, panes, the tab menu and the group shortcuts ---

  const sessionOf = (k: TabKey) => (k.startsWith("s:") ? sessions.find((s) => s.id === k.slice(2)) : undefined);
  const fileOf = (k: TabKey) => (k.startsWith("f:") ? files.find((t) => t.path === k.slice(2)) : undefined);
  const fileName = (t: FileTab) => baseName(t.diff ? t.diff.path : t.path);
  const labelOfKey = (k: TabKey) => {
    const s = sessionOf(k);
    if (s) return labelOf(s);
    const t = fileOf(k);
    return t ? fileName(t) : "";
  };
  labelOfKeyRef.current = labelOfKey;
  const allGroups = groups(layout);
  const many = allGroups.length > 1;
  /** "New: opened by Claude Code" for a tab an agent opened that the user has not looked at yet. */
  const openedBy = (k: TabKey) => {
    const p = parentKeys.get(k);
    return p ? `New: opened by ${labelOfKey(p)}` : "New";
  };
  // The details toggle ends the strip at the top-right corner of the main area.
  const corner = (() => {
    if (narrow) return layout.focused;
    for (const [id, r] of rects(layout)) if (r.y < 1e-6 && r.x + r.w > 1 - 1e-6) return id;
    return allGroups.at(-1)!.id;
  })();
  /** A tab's click: in front of its group, which takes focus (useLayout tells the app). */
  const select = (k: TabKey) => update((l) => activate(l, k));

  /** The tab menu: right-click, the Menu key or Shift+F10 on a tab. */
  const [tabMenu, setTabMenu] = useState<{ key: TabKey; x: number; y: number } | null>(null);
  const tabMenuProps = (k: TabKey) => ({
    onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
      e.preventDefault();
      setTabMenu({ key: k, ...menuPoint(e) });
    },
    onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
      if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return;
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      setTabMenu({ key: k, x: r.left + 8, y: r.bottom });
    },
  });
  const keyHint = (keys: string) => <kbd className="tab-menu-key">{formatKeys(keys, mac)}</kbd>;
  const renderTabMenu = (m: { key: TabKey; x: number; y: number }) => {
    const g = groupOf(layout, m.key);
    if (!g) return null;
    const closeMenu = () => {
      setTabMenu(null);
      tabButton(m.key)?.focus();
    };
    const run = (fn: () => void) => () => {
      setTabMenu(null);
      fn();
    };
    const canSplit = g.tabs.length > 1;
    const dirs: [Dir, string][] = [
      ["left", "Move to group left"],
      ["right", "Move to group right"],
      ["up", "Move to group up"],
      ["down", "Move to group down"],
    ];
    return (
      <ContextMenu x={m.x} y={m.y} label={`${labelOfKey(m.key)} tab`} className="tab-menu" onClose={closeMenu}>
        {narrow ? null : (
          <>
            <MenuItem disabled={!canSplit} title={canSplit ? undefined : "Needs another tab in this group"} onClick={run(() => (update((l) => splitWith(l, m.key, g.id, "right")), focusPane(m.key)))}>
              <span>Split right</span>
              {keyHint("Mod+\\")}
            </MenuItem>
            <MenuItem disabled={!canSplit} title={canSplit ? undefined : "Needs another tab in this group"} onClick={run(() => (update((l) => splitWith(l, m.key, g.id, "bottom")), focusPane(m.key)))}>
              <span>Split down</span>
              {keyHint("Mod+Shift+\\")}
            </MenuItem>
            <MenuSeparator />
            {dirs.map(([d, label]) => (
              <MenuItem key={d} disabled={!canMoveToward(layout, m.key, d)} onClick={run(() => (update((l) => moveToward(l, m.key, d)), focusPane(m.key)))}>
                <span>{label}</span>
              </MenuItem>
            ))}
            <MenuSeparator />
          </>
        )}
        <MenuItem disabled={!many} title="Its tabs join the group beside it; nothing stops" onClick={run(() => (update((l) => closeGroup(l, g.id)), focusPane(g.active)))}>
          <span>Close group</span>
        </MenuItem>
      </ContextMenu>
    );
  };

  // Cmd/Ctrl+\ (split right), +Shift (down), +Alt+arrows (focus a group), +Alt+Shift+arrows (move the tab).
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    const el = document.activeElement;
    if (el?.closest('[role="dialog"], [role="alertdialog"], .menu')) return;
    const s = groupShortcut(e, mac, Boolean(el?.closest(".xterm")), Boolean(el?.closest(".monaco-editor")));
    if (!s || (narrow && s.kind !== "focus") || graphOn) return;
    const g = focusedGroup(layout);
    if (s.kind === "focus") {
      const n = neighbor(layout, g.id, s.dir);
      if (!n) return;
      e.preventDefault();
      e.stopPropagation();
      update((l) => focus(l, n.id));
      focusPane(n.active);
      return;
    }
    const k = g.active;
    if (!k) return;
    e.preventDefault();
    e.stopPropagation();
    if (s.kind === "split") update((l) => splitWith(l, k, g.id, s.side));
    else update((l) => moveToward(l, k, s.dir));
    focusPane(k);
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", on, true);
    return () => window.removeEventListener("keydown", on, true);
  }, []);

  const renderSessionTab = (s: Session, g: Group) => {
    const k = sessionKey(s.id);
    const agent = s.agentId ? state.agents.get(s.agentId) : undefined;
    const exited = isExited(s);
    const isStopping = stopping.has(s.id) && !exited;
    const selected = g.active === k;
    return (
      <div
        key={k}
        data-session={s.id}
        data-tab={k}
        className={`tab ${selected ? "active" : ""} ${exited ? "exited" : ""}`}
        onAuxClick={(e) => {
          if (e.button !== 1) return;
          e.preventDefault();
          requestClose([s]);
        }}
        // Middle button down would start autoscroll on some platforms.
        onMouseDown={(e) => e.button === 1 && e.preventDefault()}
        {...tabMenuProps(k)}
      >
        <button
          type="button"
          role="tab"
          aria-selected={selected}
          className="tab-label"
          onClick={() => select(k)}
          aria-description={unseen.has(k) ? openedBy(k) : undefined}
          title={[guestFacts(s), s.argv.join(" ") || s.title, bannerDetail(agent), unseen.has(k) ? openedBy(k) : ""].filter(Boolean).join("\n")}
        >
          {agent ? (
            <>
              <StatusMark status={agent.status} small decorative />
              <span className="tab-glyph" aria-hidden>
                <KindIcon kind={agent.kind} size={ICON.sm} />
              </span>
            </>
          ) : (
            <span className="tab-glyph" aria-hidden>
              <Icon icon={SquareTerminal} size={ICON.sm} />
            </span>
          )}
          <span>{labelOf(s)}</span>
          <SkipsPromptsMark agent={agent} />
          {isStopping ? (
            <span className="tab-status">stopping…</span>
          ) : agent ? (
            <span className="tab-status">{agentStatusText(agent)}</span>
          ) : null}
          {exited ? <span className="tab-status">exited {s.exitCode}</span> : null}
          {unseen.has(k) ? <span className="tab-new-mark" aria-hidden /> : null}
        </button>
        {selected && agent && chatSupported(agent.kind) ? (
          <button
            type="button"
            className="tab-view"
            data-on={chatOn(s) ? "" : undefined}
            aria-label={chatOn(s) ? `Show ${labelOf(s)} as a terminal` : `Show ${labelOf(s)} as a chat`}
            title={chatOn(s) ? "Show terminal" : "Show as chat"}
            onClick={() => {
              setAgentView(s.id, chatOn(s) ? "terminal" : "chat");
              focusPane(k);
            }}
          >
            <Icon icon={chatOn(s) ? SquareTerminal : MessageSquare} />
          </button>
        ) : null}
        <button
          type="button"
          className="tab-close"
          aria-label={`Close ${labelOf(s)}`}
          title="Close"
          data-asking={confirm?.includes(s.id) ? "" : undefined}
          disabled={isStopping}
          onClick={() => requestClose([s])}
        >
          <Icon icon={X} />
        </button>
      </div>
    );
  };

  const renderFileTab = (t: FileTab, g: Group) => {
    const k = fileKey(t.path);
    const name = fileName(t);
    const rel = t.diff ? t.diff.path : t.path.startsWith(worktree.path + "/") ? t.path.slice(worktree.path.length + 1) : t.path;
    const side = t.diff ? (t.diff.staged ? "staged" : "diff") : "";
    const selected = g.active === k;
    return (
      <div
        key={k}
        data-file={t.path}
        data-tab={k}
        className={`tab file-tab ${selected ? "active" : ""} ${t.preview ? "preview" : ""}`}
        onAuxClick={(e) => {
          if (e.button !== 1) return;
          e.preventDefault();
          requestCloseFile(t);
        }}
        onMouseDown={(e) => e.button === 1 && e.preventDefault()}
        {...tabMenuProps(k)}
      >
        <button
          type="button"
          role="tab"
          aria-selected={selected}
          className="tab-label"
          aria-label={`${name}${t.diff ? (t.diff.staged ? ", staged diff" : ", diff") : ""}${t.preview ? " (preview)" : ""}${t.dirty ? ", unsaved changes" : ""}`}
          title={`${rel}${t.diff ? (t.diff.staged ? " · staged changes" : " · changes") : ""}${t.preview ? " (preview: double-click to keep)" : ""}`}
          onClick={() => select(k)}
          onDoubleClick={() => fileActions?.pin(t.path)}
        >
          <span className="tab-glyph" aria-hidden>
            <Icon icon={t.diff ? GitCompareArrows : fileIcon(name)} size={ICON.sm} />
          </span>
          <span className="file-tab-name">{name}</span>
          {side ? <span className="tab-status">{side}</span> : null}
          {t.dirty ? <span className="dirty-dot" aria-hidden /> : null}
        </button>
        <button
          type="button"
          className="tab-close"
          aria-label={`Close ${name}`}
          title="Close"
          data-asking={confirmFile === t.path ? "" : undefined}
          onClick={() => requestCloseFile(t)}
        >
          <Icon icon={X} />
        </button>
      </div>
    );
  };

  const ghost = (k: TabKey) => {
    const s = sessionOf(k);
    const agent = s?.agentId ? state.agents.get(s.agentId) : undefined;
    const t = fileOf(k);
    return (
      <>
        {agent ? (
          <StatusMark status={agent.status} small decorative />
        ) : (
          <span className="tab-glyph">
            <Icon icon={t ? (t.diff ? GitCompareArrows : fileIcon(fileName(t))) : SquareTerminal} size={ICON.sm} />
          </span>
        )}
        <span>{labelOfKey(k)}</span>
      </>
    );
  };

  const renderStrip = (g: Group, n: number, count: number) => {
    const focusedHere = g.id === layout.focused;
    return (
      <>
        <div className="tabs wt-tabs" role="tablist" aria-label={count > 1 ? `Terminals, group ${n} of ${count}` : "Terminals"} onKeyDown={tablistKeys}>
          {g.tabs.map((k) => {
            const s = sessionOf(k);
            if (s) return renderSessionTab(s, g);
            const t = fileOf(k);
            return t ? renderFileTab(t, g) : null;
          })}
          <NewTabButton
            state={state}
            browser={Boolean(onBrowserTab)}
            disabled={!connected || action.busy}
            onPick={(c) => {
              // It opens into this group.
              update((l) => focus(l, g.id));
              if (c === "browser") onBrowserTab?.();
              else void (c === "terminal" ? newShell() : newAgent(c));
            }}
            onMore={() => (update((l) => focus(l, g.id)), setWithPrompt(true))}
          />
          {focusedHere && action.error ? <span className="quiet tab-error">{action.error}</span> : null}
        </div>
        {focusedHere && hiddenHere.length > 0 ? (
          <MenuButton
            label={`${hiddenHere.length} hidden`}
            buttonLabel={`${hiddenHere.length} hidden ${hiddenHere.length === 1 ? "tab" : "tabs"}`}
            menuLabel="Hidden tabs"
            buttonClassName="tab-hidden"
            menuClassName="tab-hidden-menu"
          >
            {(closeMenu) => (
              <>
                <MenuLabel>Hidden in this window</MenuLabel>
                {hiddenHere.map((s) => (
                  <MenuItem
                    key={s.id}
                    onClick={() => {
                      closeMenu();
                      // It goes back beside its parent when that is shown here, else into this group; in front and focused.
                      showHere(s.id);
                      onActivate(s.id);
                    }}
                  >
                    <span>Show {labelOf(s)}</span>
                    {isExited(s) ? <span className="muted">exited {s.exitCode}</span> : null}
                  </MenuItem>
                ))}
                {hiddenHere.length > 1 ? (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      onClick={() => {
                        closeMenu();
                        // Each goes back where it spawned, oldest first (the menu's order), as one layout change; the
                        // oldest is focused, as a single Show focuses the tab it shows.
                        for (const s of hiddenHere) showHere(s.id);
                        onActivate(hiddenHere[0]!.id);
                      }}
                    >
                      <span>Show all</span>
                    </MenuItem>
                  </>
                ) : null}
              </>
            )}
          </MenuButton>
        ) : null}
        {g.id === corner ? (
          <div className="wt-strip-actions">
            {viewSwitch}
            {panelToggle}
          </div>
        ) : null}
      </>
    );
  };

  const renderTop = (g: Group) => {
    const first = g.id === allGroups[0]!.id;
    const s = g.active ? sessionOf(g.active) : undefined;
    const agent = s?.agentId ? state.agents.get(s.agentId) : undefined;
    // Only the agent's current session restarts it (an older one is replaced on restart).
    const ended = Boolean(agent && agentEnded(agent) && agent.sessionId === s?.id);
    const confirmingFileHere = confirmingFile && g.tabs.includes(fileKey(confirmingFile.path)) ? confirmingFile : undefined;
    return (
      <>
        {confirmingFileHere ? (
          <FileCloseConfirm
            name={baseName(confirmingFileHere.path)}
            onSave={() => void saveAndClose(confirmingFileHere.path)}
            onDiscard={() => {
              setConfirmFile(null);
              fileActions?.close(confirmingFileHere.path);
            }}
            onCancel={() => {
              setConfirmFile(null);
              tabButton(fileKey(confirmingFileHere.path))?.focus();
            }}
          />
        ) : null}

        {/* The worktree's own lines sit under the first group's strip. */}
        {first ? (
          <>
            <SetupWaitBanners store={store} state={state} worktree={worktree} connected={connected} activeSessionId={active?.id} onActivate={onActivate} />
            <NoSetupHint key={worktree.id} store={store} worktree={worktree} project={project} />
          </>
        ) : null}

        {agent && (ended || (bannerDetail(agent) && !chatOn(s))) ? (
          <div className={`agent-banner ${agent.status === AgentStatus.ERROR ? "error" : ""} ${ended ? "ended" : ""}`}>
            <StatusBadge status={agent.status} />
            <span className="grow">{bannerDetail(agent)}</span>
            {ended ? <RestartActions agent={agent} busy={!connected || action.busy} onRestart={(resume) => void restart(agent, resume)} /> : null}
          </div>
        ) : null}
      </>
    );
  };

  const renderEmpty = () => (
    <div className="terminals-empty">
      {state.errors.sessions ? (
        <ErrorState message={state.errors.sessions} className="centered" />
      ) : !state.listed.has("sessions") ? (
        <LoadingState label="Loading terminals…" className="centered" />
      ) : (
        <EmptyState className="centered">
          {hiddenHere.length > 0
            ? `${hiddenHere.length} hidden in this window: show them from "${hiddenHere.length} hidden", or open a shell with +.`
            : "No terminals here. Open a shell with + or start an agent."}
        </EmptyState>
      )}
    </div>
  );

  const panes: PaneSpec[] = [
    ...sessions.map((s) => ({
      key: sessionKey(s.id),
      render: (visible: boolean, focused: boolean) => {
        const agent = s.agentId ? state.agents.get(s.agentId) : undefined;
        const chat = chatOn(s);
        return (
          <>
            <TerminalPane
              client={state.client}
              session={s}
              visible={visible && !chat}
              focusOnShow={focused}
              onClose={() => close(s.id)}
              onDistill={onDistill ? (text) => onDistill(text, s.id) : undefined}
              onAskAven={onAskAven ? (text) => onAskAven(text, s.id) : undefined}
            />
            {agent && chatSupported(agent.kind) ? (
              <ChatView client={state.client} agent={agent} visible={visible && chat} focusOnShow={focused} agentLabel={labelOf(s)} />
            ) : null}
          </>
        );
      },
    })),
    ...(renderFile
      ? files.map((t) => ({
          key: fileKey(t.path),
          render: (visible: boolean) => (
            <div className="file-tab-pane" data-pane={fileKey(t.path)} hidden={!visible}>
              {renderFile(t, visible, control(t.path))}
            </div>
          ),
        }))
      : []),
  ];

  return (
    <div className="worktree-view" ref={rootEl}>
      {/* No header row: the sidebar row's tooltip has the branch, path, sha and state; the strip ends in the actions. */}
      <h1 className="visually-hidden">{worktreeLabel(worktree, project?.name)}</h1>

      {withPrompt ? (
        <Modal title={`Start agent in ${worktreeLabel(worktree, project?.name)}`} onClose={() => setWithPrompt(false)}>
          <StartAgentForm
            store={store}
            state={state}
            worktreeId={worktree.id}
            onStarted={(a) => {
              setWithPrompt(false);
              if (a.sessionId) onActivate(a.sessionId);
            }}
            onCancel={() => setWithPrompt(false)}
          />
          {state.client ? (
            <button type="button" className="btn ghost" onClick={() => (setWithPrompt(false), setWithProfile(true))}>
              Start a saved agent…
            </button>
          ) : null}
        </Modal>
      ) : null}
      {withProfile && state.client ? (
        <Modal title="Start a saved agent" onClose={() => setWithProfile(false)}>
          <StartWithProfile
            client={state.client}
            worktreeId={worktree.id}
            machine={machine}
            onStarted={(a) => {
              setWithProfile(false);
              if (!a.sessionId) return;
              // Another worktree's tab, or the instant window for a machine-wide agent.
              if (a.worktreeId === worktree.id || !onOpenElsewhere) onActivate(a.sessionId);
              else onOpenElsewhere(a.worktreeId, a.sessionId);
            }}
          />
        </Modal>
      ) : null}

      <div className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </div>
      <div className="visually-hidden" role="status" aria-live="polite" data-departures>
        {departure}
      </div>

      <div className="wt-split">
      <div className={`wt-body ${browserOpen && browser ? "with-browser" : ""}`}>
        <div className={`wt-main ${graphOn ? "graph-on" : ""}`} ref={mainEl}>
          <SplitView
            layout={layout}
            update={update}
            narrow={narrow}
            panes={panes}
            renderStrip={renderStrip}
            renderTop={renderTop}
            renderEmpty={renderEmpty}
            ghost={ghost}
            groupLabel={(g) => (g.tabs.map(labelOfKey).join(", ") || "No tabs") + (g.tabs.some((k) => unseen.has(k)) ? " (new)" : "")}
            groupNew={(g) => g.tabs.some((k) => unseen.has(k))}
            onMoved={focusPane}
          />
          {graphOn ? (
            <ProjectGraph
              store={store}
              state={state}
              project={project}
              worktree={worktree}
              prefs={graphPrefs}
              onPrefs={setGraphPrefs}
              morphFrom={morphIn}
              narrow={narrow}
              onOpen={(n) => {
                if (!n.sessionId) return;
                if (n.worktreeId === worktree.id || !n.worktreeId || !onOpenElsewhere) {
                  if (hidden.has(n.sessionId)) showTab(n.sessionId);
                  setMode("terminals", n.sessionId);
                } else {
                  setGraphPrefs({ mode: "terminals" });
                  onOpenElsewhere(n.worktreeId, n.sessionId);
                }
              }}
              switcher={viewSwitch}
              panelToggle={panelToggle}
            />
          ) : null}
          {morphBack ? (
            morphBack.pairs ? (
              <MorphLayer pairs={morphBack.pairs} backdrop onDone={() => setMorphBack(null)} />
            ) : (
              <div className="morph-layer" aria-hidden>
                <div className="morph-backdrop" />
              </div>
            )
          ) : null}
        </div>
        {browserOpen ? browser : null}
      </div>
      {panelOpen && panelSheet && onTogglePanel ? <div className="ctx-scrim" aria-hidden onClick={onTogglePanel} /> : null}
      {panelOpen ? panel : null}
      </div>
      {tabMenu ? renderTabMenu(tabMenu) : null}
      {confirming.length > 0 ? (
        <CloseRunningDialog
          labels={confirming.map(labelOf)}
          reopenFrom={'Home, the palette or the strip\'s "N hidden" chip'}
          onStop={() => void stopAll(confirming)}
          onKeep={() => keepAll(confirming)}
          onCancel={() => setConfirm(null)}
          returnFocus={() => focusStrip(confirm ?? [])}
        />
      ) : null}
    </div>
  );
}

/** A file tab with unsaved edits asks before closing. Focus starts on Save; Escape cancels. */
function FileCloseConfirm({ name, onSave, onDiscard, onCancel }: { name: string; onSave: () => void; onDiscard: () => void; onCancel: () => void }) {
  const saveBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => saveBtn.current?.focus(), []);
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onCancel();
  };
  return (
    <div className="confirm wt-confirm" role="alertdialog" aria-label="Unsaved changes" aria-describedby="wt-file-confirm-text" onKeyDown={onKey}>
      <p id="wt-file-confirm-text">{name} has unsaved changes.</p>
      <div className="row">
        <button type="button" className="btn" ref={saveBtn} onClick={onSave}>
          Save
        </button>
        <button type="button" className="btn danger" onClick={onDiscard}>
          Discard
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** An element's size, kept current by a ResizeObserver; undefined before the first measure. */
function useSize(ref: RefObject<HTMLElement | null>): Space | undefined {
  const [size, setSize] = useState<Space | undefined>(undefined);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => {
      const r = e?.contentRect;
      if (r) setSize((s) => (s && s.w === Math.round(r.width) && s.h === Math.round(r.height) ? s : { w: Math.round(r.width), h: Math.round(r.height) }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

/**
 * Tabs that agents opened beside themselves while the worktree was open:
 * each is "unseen" until it is in front of the focused group (the user
 * clicked it, or moved focus there), and one polite announcement names the
 * latest ("Terminal opened beside Claude Code"; on phones "…in group 3").
 * Tabs already there when the worktree opened, and hidden tabs shown
 * again, are neither marked nor announced.
 */
function useArrivals(
  storeKey: string,
  layout: Layout,
  parents: ReadonlyMap<TabKey, TabKey>,
  reshown: ReadonlySet<TabKey>,
  label: (k: TabKey) => string,
  narrow: boolean,
) {
  const known = useRef<{ key: string; keys: Set<TabKey> } | null>(null);
  const [unseen, setUnseen] = useState<{ key: string; set: ReadonlySet<TabKey> }>({ key: storeKey, set: new Set() });
  const [announcement, setAnnouncement] = useState("");
  const all = groups(layout);
  const keys = all.flatMap((g) => g.tabs);
  const front = focusedTab(layout);
  const sig = keys.join("|");
  useEffect(() => {
    const prev = known.current;
    known.current = { key: storeKey, keys: new Set(keys) };
    if (!prev || prev.key !== storeKey) {
      setUnseen({ key: storeKey, set: new Set() });
      setAnnouncement("");
      return;
    }
    const arrived = keys.filter((k) => !prev.keys.has(k) && parents.has(k) && !reshown.has(k) && k !== front);
    if (arrived.length === 0) return;
    setUnseen((u) => ({ key: storeKey, set: new Set([...(u.key === storeKey ? u.set : []), ...arrived]) }));
    const k = arrived.at(-1)!;
    const at = all.findIndex((g) => g.tabs.includes(k));
    const where = narrow && all.length > 1 ? `, in group ${at + 1} of ${all.length}` : "";
    setAnnouncement(`${label(k)} opened beside ${label(parents.get(k)!)}${where}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeKey, sig]);
  // Seen: in front of the focused group, or gone.
  const live = unseen.key === storeKey ? unseen.set : new Set<TabKey>();
  useEffect(() => {
    if (live.size === 0) return;
    const left = [...live].filter((k) => k !== front && keys.includes(k));
    if (left.length !== live.size) setUnseen({ key: storeKey, set: new Set(left) });
  });
  return { unseen: live, announcement };
}

/**
 * Tabs that close without this window closing them: a terminal or agent an
 * agent opened that ended cleanly (Session.autoClose), or any session
 * someone closed or stopped on purpose elsewhere (endedBy CLOSED: an agent
 * through `aven`, another device). The daemon forgets the session, so the
 * tab simply leaves the layout and its group collapses; this adds one
 * polite announcement, and keyboard focus that was in the closed pane
 * moves to the tab in front of the focused group instead of falling to
 * the page.
 */
function useDepartures(
  sessions: readonly Session[],
  closedHere: Set<string>,
  label: (s: Session) => string,
  rootEl: RefObject<HTMLDivElement | null>,
  refocus: () => void,
): string {
  const last = useRef(new Map<string, Session>());
  /** The pane that last held keyboard focus. */
  const focusedPane = useRef<string | undefined>(undefined);
  const [message, setMessage] = useState("");
  useEffect(() => {
    const root = rootEl.current;
    if (!root) return;
    const onFocus = (e: FocusEvent) => {
      const el = e.target as HTMLElement | null;
      focusedPane.current = el?.closest<HTMLElement>("[data-pane]")?.dataset.pane ?? el?.closest<HTMLElement>("[data-tab]")?.dataset.tab;
    };
    root.addEventListener("focusin", onFocus);
    return () => root.removeEventListener("focusin", onFocus);
  }, [rootEl]);
  const sig = sessions.map((s) => s.id).join("|");
  useEffect(() => {
    const now = new Map(sessions.map((s) => [s.id, s]));
    const gone = [...last.current.values()].filter((s) => !now.has(s.id) && (s.autoClose || s.endedBy === SessionEndReason.CLOSED) && !closedHere.has(s.id));
    last.current = now;
    for (const id of closedHere) if (!now.has(id)) closedHere.delete(id);
    if (gone.length === 0) return;
    const s = gone.at(-1)!;
    setMessage(isExited(s) && s.endedBy !== SessionEndReason.CLOSED && s.exitCode === 0 ? `${label(s)} finished and closed` : `${label(s)} closed`);
    const active = document.activeElement;
    const lost = !active || active === document.body || !rootEl.current?.contains(active);
    if (lost && gone.some((g) => focusedPane.current === `s:${g.id}`)) refocus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);
  // The last state of every session, for the one that goes next.
  for (const s of sessions) if (last.current.has(s.id)) last.current.set(s.id, s);
  return message;
}

function without<T>(set: ReadonlySet<T>, v: T): ReadonlySet<T> {
  const next = new Set(set);
  next.delete(v);
  return next;
}

