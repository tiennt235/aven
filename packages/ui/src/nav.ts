import { useCallback, useEffect, useRef, useState } from "react";
import { AgentStatus, type Agent, type Project, type Worktree } from "@aven/protocol";
import { guardLeave } from "./leaveGuard.js";
import { HOST } from "./fleet.js";
import { bySortOrder, worktreeOrder } from "./model.js";
import { visibleEntries, worktreeTree } from "./orchestration/nesting.js";
import type { StoreState } from "./store.js";
import { destinations, type Destination, type View } from "./view.js";

/** Sidebar preferences kept on this client. */
export interface NavPrefs {
  /** The 64px icon rail instead of the 240px sidebar. */
  collapsed: boolean;
  /** Projects whose worktrees are hidden in the tree, as `${machine}/${projectId}`. */
  closedProjects: string[];
  /** Worktrees whose workers' worktrees are hidden in the tree, as `${machine}/${worktreeId}`. */
  closedWorktrees: string[];
  /** The worktree context panel beside the terminals (wide windows). */
  panelOpen: boolean;
  /** Its width in px, PANEL_MIN to PANEL_MAX. */
  panelWidth: number;
  /** Its selected tab. */
  panelTab: PanelTab;
  /** The sidebar's width in px when expanded, SIDEBAR_MIN to SIDEBAR_MAX (the rail is always 64px). */
  sidebarWidth: number;
}

/** Remembered keys from before (knowledge) fall back to Files. */
export const panelTabs = ["files", "changes", "pr", "ports", "info"] as const;
export type PanelTab = (typeof panelTabs)[number];
export const PANEL_MIN = 280;
export const PANEL_MAX = 340;
export const PANEL_DEFAULT = 300;
export const clampPanel = (w: number) => Math.round(Math.min(PANEL_MAX, Math.max(PANEL_MIN, w)));
/** The sidebar: 240px by default; narrower clips the brand row and bottom tools, wider than 400 crowds the page. */
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 400;
export const SIDEBAR_DEFAULT = 240;
export const clampSidebar = (w: number) => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)));

const PREFS_KEY = "aven.nav";
const defaults: NavPrefs = { collapsed: false, closedProjects: [], closedWorktrees: [], panelOpen: true, panelWidth: PANEL_DEFAULT, panelTab: "files", sidebarWidth: SIDEBAR_DEFAULT };

export function loadNavPrefs(): NavPrefs {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(PREFS_KEY) ?? "null") as Partial<NavPrefs> | null;
    return {
      collapsed: raw?.collapsed === true,
      closedProjects: Array.isArray(raw?.closedProjects) ? raw.closedProjects.filter((x): x is string => typeof x === "string") : [],
      closedWorktrees: Array.isArray(raw?.closedWorktrees) ? raw.closedWorktrees.filter((x): x is string => typeof x === "string") : [],
      panelOpen: raw?.panelOpen !== false,
      panelWidth: typeof raw?.panelWidth === "number" && Number.isFinite(raw.panelWidth) ? clampPanel(raw.panelWidth) : defaults.panelWidth,
      panelTab: panelTabs.includes(raw?.panelTab as PanelTab) ? (raw!.panelTab as PanelTab) : defaults.panelTab,
      sidebarWidth: typeof raw?.sidebarWidth === "number" && Number.isFinite(raw.sidebarWidth) ? clampSidebar(raw.sidebarWidth) : defaults.sidebarWidth,
    };
  } catch {
    return { ...defaults };
  }
}

function saveNavPrefs(p: NavPrefs): void {
  try {
    globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    // Storage full or blocked: the preference lasts until reload.
  }
}

/**
 * Where the user was on this client: the machine, the view, the active
 * terminal tab per worktree and the last worktree per machine. Kept so a
 * restart (Restart to update, quit and relaunch, a reload) opens on the same
 * page; App drops a view whose worktree or machine is gone once it knows.
 */
export interface NavPlace {
  machine: string;
  view: View;
  tabs: Record<string, string>;
  lastWorktree: Record<string, string>;
}

const PLACE_KEY = "aven.nav.place";
/** Entries kept per map: the most recent ones (insertion order). */
const PLACE_MAX = 200;

function stringMap(v: unknown): Record<string, string> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const entries = Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== "");
  return Object.fromEntries(entries.slice(-PLACE_MAX));
}

/** A remembered view, without one-shot requests (Profiles' New menu); null when it is not one. */
export function restoreView(v: unknown): View | null {
  const o = v as { kind?: unknown; worktreeId?: unknown; projectId?: unknown; tab?: unknown } | null;
  if (!o || typeof o !== "object") return null;
  switch (o.kind) {
    case "home":
    case "projects":
    case "machines":
    case "settings":
      return { kind: o.kind };
    case "agents":
      // The Settings tab comes back; a saved Runs, Profiles or Providers tab (older versions) lands on Running.
      return (o as { tab?: unknown }).tab === "settings" ? { kind: "agents", tab: "settings" } : { kind: "agents" };
    case "bot": {
      const b = v as { machine?: unknown; agentId?: unknown };
      return typeof b.machine === "string" && typeof b.agentId === "string" && b.agentId ? { kind: "bot", machine: b.machine, agentId: b.agentId } : null;
    }
    case "knowledge":
      return typeof o.worktreeId === "string" && o.worktreeId ? { kind: "knowledge", worktreeId: o.worktreeId } : { kind: "knowledge" };
    case "worktree":
      return typeof o.worktreeId === "string" && o.worktreeId ? { kind: "worktree", worktreeId: o.worktreeId } : null;
    case "board":
      return typeof o.projectId === "string" ? { kind: "board", projectId: o.projectId } : null;
    case "graph":
    case "project":
      return typeof o.projectId === "string" && o.projectId ? { kind: o.kind, projectId: o.projectId } : null;
    default:
      return null;
  }
}

export function loadNavPlace(): NavPlace {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(PLACE_KEY) ?? "null") as Partial<Record<keyof NavPlace, unknown>> | null;
    const view = restoreView(raw?.view);
    return {
      machine: typeof raw?.machine === "string" ? raw.machine : HOST,
      view: view ?? { kind: "home" },
      tabs: stringMap(raw?.tabs),
      lastWorktree: stringMap(raw?.lastWorktree),
    };
  } catch {
    return { machine: HOST, view: { kind: "home" }, tabs: {}, lastWorktree: {} };
  }
}

function saveNavPlace(p: NavPlace): void {
  try {
    const view = restoreView(p.view) ?? { kind: "home" };
    globalThis.localStorage?.setItem(PLACE_KEY, JSON.stringify({ ...p, view }));
  } catch {
    // Storage full or blocked: the next start opens on Home.
  }
}

/** Projects in sidebar order: the user's order (bySortOrder), then by name. */
export function sortedProjects(state: StoreState): Project[] {
  return [...state.projects.values()].sort((a, b) => bySortOrder(a, b) || a.name.localeCompare(b.name));
}

/** A project's worktrees in sidebar order (worktreeOrder). */
export function projectWorktrees(state: StoreState, projectId: string): Worktree[] {
  return [...state.worktrees.values()].filter((w) => w.projectId === projectId).sort(worktreeOrder);
}

/**
 * The worktree before or after current in sidebar order, wrapping around.
 * Worktrees of closed projects, and workers' worktrees under a closed
 * worktree, are skipped unless current is one of them.
 * With no current worktree, down picks the first and up the last.
 */
export function adjacentWorktree(
  state: StoreState,
  current: string | undefined,
  dir: 1 | -1,
  isClosed: (projectId: string) => boolean,
  isWorktreeClosed: (worktreeId: string) => boolean = () => false,
): string | undefined {
  const all = sortedProjects(state).flatMap((p) => visibleEntries(worktreeTree(state, p.id), isWorktreeClosed, current).map((e) => e.worktree));
  const list = all.filter((w) => !isClosed(w.projectId) || w.id === current);
  if (list.length === 0) return undefined;
  const i = current ? list.findIndex((w) => w.id === current) : -1;
  if (i < 0) return (dir === 1 ? list[0] : list.at(-1))!.id;
  return list[(i + dir + list.length) % list.length]!.id;
}

/**
 * The tab to open a worktree on (from the sidebar or Alt+Up/Down) when one of its agents needs input: the
 * remembered tab if that agent is one of them, else the one waiting longest (the first in the store's order).
 * Undefined when none waits, so the remembered tab stays.
 */
export function waitingTab(agents: Iterable<Pick<Agent, "worktreeId" | "sessionId" | "status">>, worktreeId: string, current?: string): string | undefined {
  const waiting = [...agents].filter((a) => a.worktreeId === worktreeId && a.status === AgentStatus.NEEDS_INPUT && a.sessionId);
  if (waiting.length === 0) return undefined;
  return waiting.find((a) => a.sessionId === current)?.sessionId ?? waiting[0]!.sessionId;
}

/** The width at and below which the sidebar is a drawer (styles.css). */
export const DRAWER_QUERY = "(max-width: 720px)";
/** At and below this width the context panel is a sheet over the terminals (styles.css). */
export const SHEET_QUERY = "(max-width: 1024px)";

export function useMedia(query: string): boolean {
  const get = () => globalThis.matchMedia?.(query).matches ?? false;
  const [match, setMatch] = useState(get);
  useEffect(() => {
    const m = globalThis.matchMedia?.(query);
    if (!m) return;
    const on = () => setMatch(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return match;
}

export type NavShortcut =
  | { kind: "destination"; to: Destination }
  | { kind: "worktree"; dir: 1 | -1 }
  | { kind: "toggle-sidebar" }
  | { kind: "toggle-panel" }
  | { kind: "palette" }
  | { kind: "find-file" }
  | { kind: "find-text" }
  | { kind: "assistant" }
  | { kind: "graph" }
  | { kind: "region"; dir: 1 | -1 };

export const isMac = () => /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");

/**
 * The navigation shortcut a key press means, if any: Cmd/Ctrl+1..4 for the
 * destinations, Alt+Up/Down for the previous or next worktree, Cmd/Ctrl+B
 * for the sidebar, Cmd/Ctrl+K for the command palette, Cmd/Ctrl+P and
 * Cmd/Ctrl+Shift+F for the Files tab's search, Cmd/Ctrl+Shift+G between a
 * worktree and its project's graph. On Linux and Windows
 * Ctrl+B, Ctrl+K and Ctrl+P stay with a focused terminal (readline, tmux), so
 * inTerminal turns them off there. F6 and Shift+F6 move focus to the next or
 * previous region (focusRegion), from a terminal too: the terminal keeps Tab.
 */
export function navShortcut(
  e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  mac: boolean,
  inTerminal: boolean,
): NavShortcut | null {
  const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && !e.altKey && !e.shiftKey) {
    const n = /^Digit([1-4])$/.exec(e.code)?.[1];
    if (n) return { kind: "destination", to: destinations[Number(n) - 1]! };
    if (e.code === "KeyB" && (mac || !inTerminal)) return { kind: "toggle-sidebar" };
    if (e.code === "KeyK" && (mac || !inTerminal)) return { kind: "palette" };
    // Ctrl+J is a newline in a terminal (readline's accept-line), so a focused one keeps it off macOS.
    if (e.code === "KeyJ" && (mac || !inTerminal)) return { kind: "assistant" };
    // Ctrl+P is readline's previous-history: a focused terminal keeps it off macOS.
    if (e.code === "KeyP" && (mac || !inTerminal)) return { kind: "find-file" };
  }
  if (mod && e.shiftKey && !e.altKey && e.code === "KeyF") return { kind: "find-text" };
  // Cmd/Ctrl+Shift+G: the open worktree's project graph and back, from a focused terminal too.
  if (mod && e.shiftKey && !e.altKey && e.code === "KeyG") return { kind: "graph" };
  // Cmd/Ctrl+Alt+B: the context panel (VS Code's secondary side bar key).
  // Ctrl+Alt is AltGr on Windows layouts, so a focused terminal keeps it there.
  if (mod && e.altKey && !e.shiftKey && e.code === "KeyB" && (mac || !inTerminal)) return { kind: "toggle-panel" };
  if (e.key === "F6" && !e.metaKey && !e.ctrlKey && !e.altKey) return { kind: "region", dir: e.shiftKey ? -1 : 1 };
  if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
    return { kind: "worktree", dir: e.key === "ArrowDown" ? 1 : -1 };
  }
  return null;
}

/**
 * The window's regions in F6 order (VS Code's and the browsers' "next part" key): the phone's top bar, the
 * sidebar, the page or worktree (its terminals), the worktree details, the assistant, the status bar.
 */
export const REGIONS = [".mobile-bar", ".sidebar", "main.main", ".ctx-panel", ".asst-panel", ".statusbar"] as const;

// a[href], not [href]: SVG <use href> (the Aven mark) is not a control.
const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Shown: laid out and not inside a hidden ancestor (jsdom has no layout, so only the hidden attribute counts there). */
function shown(el: Element): boolean {
  if (el.closest("[hidden], [inert]")) return false;
  const v = (el as HTMLElement).checkVisibility as ((o?: object) => boolean) | undefined;
  return v ? v.call(el, { visibilityProperty: true }) : true;
}

/**
 * The control F6 lands on in a region: the shown terminal's input, else the selected tab or the tree's current
 * row (their roving stop), else the first control.
 */
function regionTarget(region: Element): HTMLElement | null {
  const prefer = [".terminal-pane:not([hidden]) .xterm-helper-textarea", '[role="tab"][aria-selected="true"]', '[role="treeitem"][tabindex="0"]', FOCUSABLE];
  for (const sel of prefer) {
    const el = [...region.querySelectorAll<HTMLElement>(sel)].find(shown);
    if (el) return el;
  }
  return null;
}

/**
 * Moves focus to the next (dir 1) or previous region that is shown and has a control, wrapping; from outside
 * every region, the main area. The sidebar counts only while it is on screen (a closed phone drawer is not).
 * Returns the element focused, or null.
 */
export function focusRegion(dir: 1 | -1, doc: Document = document): HTMLElement | null {
  const drawer = globalThis.matchMedia?.(DRAWER_QUERY).matches ?? false;
  const regions = REGIONS.map((sel) => doc.querySelector(sel)).filter((el): el is Element => {
    if (!el || !shown(el)) return false;
    if (el.matches(".sidebar") && drawer && !el.closest(".shell")?.classList.contains("nav-open")) return false;
    if (el.matches(".mobile-bar") && !drawer) return false;
    return regionTarget(el) !== null;
  });
  if (regions.length === 0) return null;
  const active = doc.activeElement;
  let i = regions.findIndex((r) => active && r.contains(active));
  if (i < 0) {
    const main = regions.findIndex((r) => r.matches("main.main"));
    i = main >= 0 ? main - dir : dir === 1 ? -1 : 0;
  }
  const next = regions[(((i + dir) % regions.length) + regions.length) % regions.length]!;
  const target = regionTarget(next);
  target?.focus();
  return target;
}

/**
 * Where the user is: the machine, the view, the active terminal tab per
 * worktree, the last worktree per machine, the drawer, and the sidebar
 * preferences (remembered in localStorage).
 */
export function useNav() {
  /** Where the last run left off (read once). */
  const [place] = useState(loadNavPlace);
  /** The machine whose projects the sidebar and pages show. */
  const [machine, setMachine] = useState<string>(place.machine);
  const [view, setRawView] = useState<View>(place.view);
  // Leaving the Agents page's Settings tab asks its template editor first (unsaved edits wait on Discard).
  const viewRef = useRef(view);
  viewRef.current = view;
  const onTemplates = () => isTemplates(viewRef.current);
  const setView = useCallback((next: View) => {
    if (onTemplates() && !isTemplates(next)) guardLeave(() => setRawView(next));
    else setRawView(next);
  }, []);
  /** Narrow screens: the sidebar is a drawer (styles.css, max-width 720px). */
  const [drawerOpen, setDrawerOpen] = useState(false);
  /** Active terminal tab per `${machine}/${worktreeId}`. */
  const [tabs, setTabs] = useState<Record<string, string>>(place.tabs);
  /** Last worktree opened per machine: where the Files view and knowledge start. */
  const [lastWorktree, setLastWorktree] = useState<Record<string, string>>(place.lastWorktree);
  const [prefs, setPrefs] = useState<NavPrefs>(loadNavPrefs);
  /** In the drawer the sidebar is always full width; the rail preference waits for a wide window. */
  const narrow = useMedia(DRAWER_QUERY);
  /** Context panel as a sheet: open only on request, not remembered. */
  const sheet = useMedia(SHEET_QUERY);
  const [sheetOpen, setSheetOpen] = useState(false);
  /** The transfers popover in the sidebar's bottom row. */
  const [transfersOpen, setTransfersOpen] = useState(false);

  useEffect(() => saveNavPrefs(prefs), [prefs]);
  useEffect(() => saveNavPlace({ machine, view, tabs, lastWorktree }), [machine, view, tabs, lastWorktree]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setDrawerOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  const openWorktree = useCallback((machineId: string, worktreeId: string, sessionId?: string) => {
    const open = () => {
      setMachine(machineId);
      setLastWorktree((w) => ({ ...w, [machineId]: worktreeId }));
      if (sessionId) setTabs((t) => ({ ...t, [`${machineId}/${worktreeId}`]: sessionId }));
      setRawView({ kind: "worktree", worktreeId });
    };
    if (onTemplates()) guardLeave(open);
    else open();
  }, []);

  /** A worktree's active tab changed while it is not shown (a kept, hidden view): remember it, go nowhere. */
  const rememberTab = useCallback((machineId: string, worktreeId: string, sessionId: string) => {
    const key = `${machineId}/${worktreeId}`;
    setTabs((t) => (t[key] === sessionId ? t : { ...t, [key]: sessionId }));
  }, []);

  /** Shows machine id's Home, or next (the Machines page keeps itself). */
  const selectMachine = useCallback((id: string, next: View = { kind: "home" }) => {
    const select = () => {
      setMachine(id);
      setRawView(next);
    };
    // Another machine (or another page) drops the open template editor: ask first.
    if (onTemplates()) guardLeave(select);
    else select();
  }, []);

  const isProjectClosed = useCallback((m: string, projectId: string) => prefs.closedProjects.includes(`${m}/${projectId}`), [prefs]);
  const toggleProject = useCallback((m: string, projectId: string) => {
    const key = `${m}/${projectId}`;
    setPrefs((p) => ({
      ...p,
      closedProjects: p.closedProjects.includes(key) ? p.closedProjects.filter((k) => k !== key) : [...p.closedProjects, key],
    }));
  }, []);
  const toggleSidebar = useCallback(() => setPrefs((p) => ({ ...p, collapsed: !p.collapsed })), []);
  /** Opened together with a view change (Home's "open PR"): the change does not close it. */
  const keepSheet = useRef(false);
  const setPanelOpen = useCallback(
    (open: boolean) => {
      keepSheet.current = open;
      if (sheet) setSheetOpen(open);
      else setPrefs((p) => ({ ...p, panelOpen: open }));
    },
    [sheet],
  );
  const panelOpen = sheet ? sheetOpen : prefs.panelOpen;
  const setPanelWidth = useCallback((w: number) => setPrefs((p) => ({ ...p, panelWidth: clampPanel(w) })), []);
  const setPanelTab = useCallback((t: PanelTab) => setPrefs((p) => ({ ...p, panelTab: t })), []);
  const setSidebarWidth = useCallback((w: number) => setPrefs((p) => ({ ...p, sidebarWidth: clampSidebar(w) })), []);
  // The sheet closes when the view changes.
  useEffect(() => {
    if (!keepSheet.current) setSheetOpen(false);
  }, [view]);
  // The flag lasts one render: a later view change closes the sheet again.
  useEffect(() => {
    keepSheet.current = false;
  });

  return {
    machine,
    view,
    setView,
    drawerOpen,
    setDrawerOpen,
    tabs,
    lastWorktree,
    openWorktree,
    rememberTab,
    selectMachine,
    narrow,
    collapsed: prefs.collapsed && !narrow,
    toggleSidebar,
    /** The expanded sidebar's width (wide windows; the drawer is always full width). */
    sidebarWidth: prefs.sidebarWidth,
    setSidebarWidth,
    isProjectClosed,
    toggleProject,
    /** A worktree's workers' worktrees folded away in the tree (per device, like projects). */
    transfersOpen,
    setTransfersOpen,
    /** The context panel: a column beside the terminals, or a sheet over them (sheet true). */
    panel: { open: panelOpen, sheet, width: prefs.panelWidth, tab: prefs.panelTab },
    setPanelOpen,
    setPanelWidth,
    setPanelTab,
  };
}

export type Nav = ReturnType<typeof useNav>;

/** The template editor is on screen: the Agents page's Settings tab. */
function isTemplates(v: View): boolean {
  return v.kind === "agents" && v.tab === "settings";
}
