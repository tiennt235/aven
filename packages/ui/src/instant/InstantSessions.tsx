import { Check, ChevronDown, ChevronRight, Globe, Maximize2, Minimize2, Minus, Plus, SquareTerminal, X } from "lucide-react";
import { onInstantRequest } from "./request.js";
import { IconButton } from "../primitives/IconButton.js";
import { tablistKeys } from "../primitives/Tabs.js";
import { Icon, ICON } from "../icons.js";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { AgentStatus, SessionState, type Session } from "@aven/protocol";
import type { BrowserPanes, PaneState, WebTab } from "../browserHost.js";
import { WebTabView } from "../BrowserPane.js";
import { describeError } from "../errors.js";
import type { PickDirectory } from "../forms.js";
import { bannerDetail, tooltipDetail, isExited, sessionLabel, statusClass } from "../model.js";
import { RestartActions, agentEnded } from "../agents/Restart.js";
import { StoppedBy, stoppedByAgent } from "../agents/StoppedBy.js";
import { isBotSession } from "../bots/bots.js";
import { useOverlay } from "../overlay.js";
import { AgentTabLabel, agentTabFacts } from "../agents/AgentTabLabel.js";
import { KindRow, newTabChoices, type KindChoice } from "../kinds/KindRow.js";
import type { StoreState } from "../store.js";
import { HOST } from "../fleet.js";
import { TerminalPane } from "../LazyTerminalPane.js";
import { useSettings } from "../settings.js";
import { CloseRunningDialog } from "../CloseRunningDialog.js";
import { tildify } from "./InstantSettings.js";
import { isWebUrl } from "../urls.js";
import {
  clampLayout,
  loadLayout,
  loadWebTabs,
  resizeBy,
  saveLayout,
  saveWebTabs,
  type Edge,
  type WindowLayout,
} from "./layout.js";
import {
  CORNERS,
  DEFAULT_PLACE,
  FAB_INSET,
  FAB_SIZE,
  FAB_STEP,
  FAB_STEP_BIG,
  inCorner,
  loadFabPlace,
  placeAt,
  saveFabPlace,
  useFabPosition,
  type Corner,
  type FabPlace,
} from "./fab.js";
import "./instant.css";

type Choice = KindChoice;
/** The BrowserPanes key of the instant window's web tabs. */
export const INSTANT_PANE = "instant";
const noPanes: Record<string, PaneState> = {};
const noSubscribe = () => () => {};

const INITIAL_COLS = 100;
const INITIAL_ROWS = 28;
const NARROW = "(max-width: 640px)";
const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
const shortcutLabel = isMac ? "⇧⌘`" : "Ctrl+Shift+`";

/** A connected remote machine whose instant (machine-wide) sessions the window also shows. */
export interface InstantMachine {
  id: string;
  /** Its name, on its tabs. */
  label: string;
  state: StoreState;
}

export interface InstantSessionsProps {
  /** The host daemon's state: sessions started from the window run on this computer. */
  state: StoreState;
  /**
   * Connected remote machines, in the order their tabs follow the host's: their instant sessions (a saved agent
   * started machine-wide there) show here too, named by machine. Nothing is started on them from the window.
   */
  machines?: readonly InstantMachine[] | undefined;
  /** Desktop folder picker; without it (web) the folder is typed. */
  pickDirectory?: PickDirectory | undefined;
  /**
   * Bring this session's tab forward (e.g. picked in the agents dashboard); seq makes repeats count. machine is
   * the session's (HOST when left out).
   */
  reveal?: { machine?: string; sessionId: string; seq: number } | null | undefined;
  /** Opens the start menu (quick create, the palette); a new number each time. */
  startRequest?: number | undefined;
  /** The embedded browser's tabs (desktop); without it there are no browser tabs. */
  browser?: BrowserPanes | undefined;
}

/** An instant session and the machine it runs on. */
interface Entry {
  machine: string;
  session: Session;
}
/** One tab of the window: a daemon session or an embedded web page. id is the session's key (keyOf) or the tab's id. */
type Item =
  | { kind: "session"; id: string; machine: string; session: Session; at: number; rank: number }
  | { kind: "web"; id: string; tab: WebTab; at: number; rank: number };

/** A session's key in the window: its id on the host, machine/id on a remote (ids are per daemon). */
export const keyOf = (machine: string, sessionId: string) => (machine === HOST ? sessionId : `${machine}/${sessionId}`);
const noMachines: readonly InstantMachine[] = [];

/**
 * The instant-session button and its floating window: a terminal, Claude
 * Code or Codex on the host, with no project or worktree. The sessions are
 * daemon sessions marked instant, so they outlive the window and a reload.
 */
export function InstantSessions({ state, machines = noMachines, pickDirectory, reveal, startRequest, browser }: InstantSessionsProps) {
  const client = state.client;
  /** Each connected machine's state by id, the host's under HOST. */
  const stateOf = (machine: string): StoreState | undefined => (machine === HOST ? state : machines.find((m) => m.id === machine)?.state);
  const clientOf = (machine: string) => stateOf(machine)?.client ?? null;
  const labelOf = (machine: string) => machines.find((m) => m.id === machine)?.label ?? machine;
  const agentOf = (e: Entry | undefined) => (e?.session.agentId ? stateOf(e.machine)?.agents.get(e.session.agentId) : undefined);
  const [layout, setLayoutState] = useState<WindowLayout>(loadLayout);
  const setLayout = useCallback((fn: (l: WindowLayout) => WindowLayout) => {
    setLayoutState((l) => {
      const next = fn(l);
      saveLayout(next);
      return next;
    });
  }, []);
  /** Settings › Instant sessions: the folder new sessions start in. */
  const { instantCwd: cwd, closeRunningTab } = useSettings();
  /** Sessions learnt from our own calls and the startup list, before the store has them. */
  const [extra, setExtra] = useState<ReadonlyMap<string, Entry>>(new Map());
  /** Closed with "Keep running in background": not shown until the window reopens. */
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  /** Stopped from the window: forgotten once they exit. */
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [menu, setMenu] = useState<"fab" | "tabs" | null>(null);
  const [confirm, setConfirm] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const narrow = useMedia(NARROW);
  // The button: anywhere in the window above the status bar (fab.ts), dragged, or moved from its menu.
  const [place, setPlaceState] = useState<FabPlace>(loadFabPlace);
  const setPlace = (p: FabPlace | null) => {
    saveFabPlace(p);
    setPlaceState(p ?? DEFAULT_PLACE);
  };
  const fabAt = useFabPosition(place, narrow);
  const [fabDrag, setFabDrag] = useState<{ left: number; top: number } | null>(null);
  const fabPointer = useRef<{ id: number; x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  /** A drag just ended: the click that follows does not open the menu. */
  const dragged = useRef(false);
  const [moveOpen, setMoveOpen] = useState(false);
  /** Move with arrow keys, from the menu: arrows move the focused button until Enter, Escape or a blur. */
  const [keyMove, setKeyMove] = useState(false);
  /** A corner picked in the menu: the menu closes (the button moves away from under it); focus stays on the button. */
  const movedTo = (p: FabPlace | null) => {
    setPlace(p);
    setMoveOpen(false);
    setMenu(null);
  };

  // Browser tabs live in the shared BrowserPanes under INSTANT_PANE; when each opened orders them among the sessions.
  const paneStates = useSyncExternalStore(browser?.subscribe ?? noSubscribe, browser?.getState ?? (() => noPanes));
  const webTabs = browser ? (paneStates[INSTANT_PANE]?.tabs ?? []) : [];
  const openedAt = useRef(new Map<string, number>());
  /** The tab whose address field takes focus: one just opened from the row. */
  const [focusTab, setFocusTab] = useState<string | null>(null);
  const restored = useRef(false);
  // Reopen the browser tabs of the last run; the shell closed their views when the page went away.
  useEffect(() => {
    if (!browser || restored.current) return;
    restored.current = true;
    if (browser.pane(INSTANT_PANE).tabs.length > 0) return;
    for (const t of loadWebTabs()) {
      if (t.url && !isWebUrl(t.url)) continue;
      openedAt.current.set(browser.openTab(INSTANT_PANE, t.url), t.at);
    }
  }, [browser]);
  useEffect(() => {
    if (!browser || !restored.current) return;
    saveWebTabs(webTabs.map((t) => ({ url: t.url, at: atOf(t.id) })));
  });
  const atOf = (id: string) => {
    let at = openedAt.current.get(id);
    if (at === undefined) openedAt.current.set(id, (at = Date.now()));
    return at;
  };

  // All instant sessions of every connected machine, keyed by keyOf: the store's copy (kept live by events) wins.
  // The host's come first, then each machine's in the order given.
  const rankOf = (machine: string) => (machine === HOST ? 0 : machines.findIndex((m) => m.id === machine) + 1);
  const all = new Map([...extra].filter(([, e]) => rankOf(e.machine) >= 0));
  for (const [machine, st] of [[HOST, state] as const, ...machines.map((m) => [m.id, m.state] as const)]) {
    // A bot's session (a template run machine-wide) belongs to its view under Agents.
    for (const s of st.sessions.values()) if (s.instant && !isBotSession(st, s)) all.set(keyOf(machine, s.id), { machine, session: s });
  }
  const sessions = [...all]
    .filter(([key]) => !stopping.has(key))
    .sort(([ka, a], [kb, b]) => rankOf(a.machine) - rankOf(b.machine) || Number(a.session.createdAtUnixMs - b.session.createdAtUnixMs) || ka.localeCompare(kb));
  const visible = sessions.filter(([key]) => !hidden.has(key));
  const background = sessions.filter(([key, e]) => hidden.has(key) && !isExited(e.session));
  const running = sessions.filter(([, e]) => e.session.state === SessionState.RUNNING).length;
  const items: Item[] = [
    ...visible.map(([key, e]): Item => ({ kind: "session", id: key, machine: e.machine, session: e.session, at: Number(e.session.createdAtUnixMs), rank: rankOf(e.machine) })),
    ...webTabs.map((t): Item => ({ kind: "web", id: t.id, tab: t, at: atOf(t.id), rank: 0 })),
  ].sort((a, b) => a.rank - b.rank || a.at - b.at);
  const activeItem = items.find((i) => i.id === activeId) ?? items.at(-1);
  const activeEntry = activeItem?.kind === "session" ? { machine: activeItem.machine, session: activeItem.session } : undefined;
  const active = activeEntry?.session;
  const activeWeb = activeItem?.kind === "web" ? activeItem.tab : undefined;
  const open = items.length > 0 && !layout.minimized;

  // Forget extra entries once their machine's store has them, so removals there are not shadowed.
  const inStore = (e: Entry) => Boolean(stateOf(e.machine)?.sessions.has(e.session.id));
  useEffect(() => {
    if ([...extra.values()].some(inStore)) setExtra((m) => new Map([...m].filter(([, e]) => !inStore(e))));
  });

  // A remote machine's instant sessions arrive with its first listing: like the host's after a reconnect, they
  // join minimized rather than opening the window unasked. Later ones (a start, a reveal) show it as usual.
  const listed = useRef(new Set<string>());
  const hadItems = useRef(false);
  useEffect(() => {
    for (const m of machines) {
      if (!m.state.loaded || listed.current.has(m.id)) continue;
      listed.current.add(m.id);
      const pending = reveal && (reveal.machine ?? HOST) === m.id;
      if (!hadItems.current && !pending && [...m.state.sessions.values()].some((s) => s.instant && !isBotSession(m.state, s))) setLayout((l) => ({ ...l, minimized: true }));
    }
    for (const id of listed.current) if (!machines.some((m) => m.id === id)) listed.current.delete(id);
    hadItems.current = items.length > 0;
  });

  // On each (re)connect, list instant sessions from the daemon and restore
  // their tabs minimized: they kept running while no window showed them.
  useEffect(() => {
    if (!client) return;
    let live = true;
    client
      .listSessions({ instant: true })
      .then((list) => {
        if (!live || list.length === 0) return;
        setExtra((m) => new Map([...m, ...list.map((s) => [keyOf(HOST, s.id), { machine: HOST, session: s }] as const)]));
        setLayout((l) => ({ ...l, minimized: true }));
      })
      .catch(() => {
        // An older daemon without the filter, or a dropped link: the store's list still applies.
      });
    return () => {
      live = false;
    };
  }, [client, setLayout]);

  // Sessions being stopped are forgotten once they have exited.
  useEffect(() => {
    for (const key of stopping) {
      const e = all.get(key);
      if (!e || isExited(e.session)) {
        setStopping((st) => without(st, key));
        setExtra((m) => without(m, key));
        if (e) clientOf(e.machine)?.killSession(e.session.id, true).catch(() => {});
      }
    }
  });

  const showWindow = useCallback(() => {
    setHidden(new Set());
    setLayout((l) => ({ ...l, minimized: false }));
  }, [setLayout]);

  useEffect(() => {
    if (!reveal) return;
    showWindow();
    setActiveId(keyOf(reveal.machine ?? HOST, reveal.sessionId));
  }, [reveal, showWindow]);

  // Quick create: the start menu, by the tabs when the window shows, else by the button.
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (startRequest) setMenu(openRef.current ? "tabs" : "fab");
  }, [startRequest]);

  // The button and Ctrl/Cmd+Shift+`: hide the window when it shows, show it when there is something to show,
  // else start a terminal at once (no menu: the other kinds are in the window's + and the button's right-click
  // menu). In the capture phase so a focused terminal does not swallow it.
  const toggle = useRef<() => void>(() => {});
  toggle.current = () => {
    setMenu(null);
    if (open) return setLayout((l) => ({ ...l, minimized: true }));
    if (items.length > 0 || background.length > 0) return showWindow();
    void start("terminal");
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.type === "keydown" && e.shiftKey && (isMac ? e.metaKey : e.ctrlKey) && e.code === "Backquote") {
        e.preventDefault();
        e.stopPropagation();
        toggle.current();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  const start = async (choice: Choice) => {
    if (choice === "browser") {
      if (!browser) return;
      setMenu(null);
      setError(null);
      const id = browser.openTab(INSTANT_PANE, "");
      openedAt.current.set(id, Date.now());
      setActiveId(id);
      setFocusTab(id);
      return showWindow();
    }
    if (!client) return;
    setMenu(null);
    setBusy(true);
    setError(null);
    try {
      let session: Session | undefined;
      if (choice === "terminal") {
        session = await client.createSession({ instant: true, cwd, cols: INITIAL_COLS, rows: INITIAL_ROWS });
      } else {
        // Whether it skips permission prompts is the machine's setting (Settings › Agents), applied by the daemon.
        const a = await client.startAgent({ kind: choice, instant: true, cwd, cols: INITIAL_COLS, rows: INITIAL_ROWS });
        session = (await client.listSessions({ instant: true })).find((s) => s.id === a.sessionId);
      }
      if (session) {
        const s = session;
        setExtra((m) => new Map(m).set(keyOf(HOST, s.id), { machine: HOST, session: s }));
        setActiveId(keyOf(HOST, s.id));
      }
      showWindow();
    } catch (e) {
      setError(describeError(e));
      // Show the error where the user looks: in the window when it is open, else by the button.
      if (items.length === 0) setMenu("fab");
    } finally {
      setBusy(false);
    }
  };

  // "Start Claude Code" from the usage empty states (status bar, Settings): the same path as the buttons here.
  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => onInstantRequest((kind) => void startRef.current(kind)), []);

  /** Closes tabs: browser and exited ones go at once, running ones ask first. */
  const requestClose = (ids: string[]) => {
    for (const id of ids) if (webTabs.some((t) => t.id === id)) closeWeb(id);
    ids = ids.filter((id) => all.has(id));
    const live = ids.filter((id) => {
      const e = all.get(id);
      return e && !isExited(e.session);
    });
    for (const id of ids) if (!live.includes(id)) forget(id);
    if (live.length === 0) return;
    // Settings › Terminal: ask (CloseRunningDialog), or stop, or keep, without asking.
    if (closeRunningTab === "stop") stop(live);
    else if (closeRunningTab === "keep") keep(live);
    else setConfirm(live);
  };
  /** The tabs the dialog asks about: those still running. */
  const asking = (confirm ?? []).flatMap((key) => {
    const e = all.get(key);
    return e && !isExited(e.session) ? [{ key, ...e }] : [];
  });
  /** After the dialog: the first asked tab if it is still shown, else the tab in front. */
  const focusStrip = (ids: readonly string[]) => {
    const tabs = win.current?.querySelector(".instant-tabs");
    const own = ids.map((id) => tabs?.querySelector<HTMLElement>(`[data-key="${CSS.escape(id)}"] [role="tab"]`)).find(Boolean);
    (own ?? tabs?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'))?.focus();
  };
  const closeWeb = (id: string) => {
    browser?.closeTab(INSTANT_PANE, id);
    openedAt.current.delete(id);
  };
  const forget = (key: string) => {
    const e = all.get(key);
    setExtra((m) => without(m, key));
    if (e) clientOf(e.machine)?.killSession(e.session.id, true).catch(() => {});
  };
  const stop = (keys: string[]) => {
    setConfirm(null);
    for (const key of keys) {
      const e = all.get(key);
      if (!e) continue;
      const c = clientOf(e.machine);
      setStopping((st) => new Set(st).add(key));
      const call = e.session.agentId ? c?.stopAgent(e.session.agentId) : c?.killSession(e.session.id, false);
      call?.catch((err) => setError(describeError(err)));
    }
  };
  const keep = (ids: string[]) => {
    setConfirm(null);
    setHidden((h) => new Set([...h, ...ids]));
  };

  const fab = useRef<HTMLDivElement>(null);
  useOverlay(fab, menu === "fab");
  const win = useRef<HTMLDivElement>(null);
  useOverlay(win, open);

  // --- drag and resize (pointer capture on the handle) ---
  const drag = useRef<{ x: number; y: number; start: WindowLayout; edge: Edge | null } | null>(null);
  const [live, setLive] = useState<WindowLayout | null>(null);
  const shown = live ?? layout;
  const beginDrag = (edge: Edge | null) => (e: ReactPointerEvent<HTMLElement>) => {
    if (narrow || layout.maximized || e.button !== 0) return;
    if (edge === null && (e.target as HTMLElement).closest("button, input, a, [role=tab]")) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, start: layout, edge };
  };
  const moveDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    setLive(clampLayout(d.edge ? resizeBy(d.start, d.edge, dx, dy) : { ...d.start, x: d.start.x + dx, y: d.start.y + dy }));
  };
  const endDrag = (e: ReactPointerEvent<HTMLElement>) => {
    if (!drag.current) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    if (live) setLayout(() => live);
    setLive(null);
  };
  const dragProps = (edge: Edge | null) => ({
    onPointerDown: beginDrag(edge),
    onPointerMove: moveDrag,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
  });

  // Keep the window on screen when the viewport shrinks.
  useEffect(() => {
    const fit = () => setLayout((l) => clampLayout(l));
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [setLayout]);

  const activeAgent = agentOf(activeEntry);
  const activeClient = activeEntry ? clientOf(activeEntry.machine) : null;
  const activeEnded = Boolean(activeAgent && agentEnded(activeAgent) && activeAgent.sessionId === active?.id);
  /** Restart or resume the ended agent in front, on its machine; its new session replaces the ended tab. */
  const restart = async (machine: string, agentId: string, resume: boolean) => {
    const c = clientOf(machine);
    if (!c) return;
    setBusy(true);
    setError(null);
    try {
      const a = await c.restartAgent(agentId, resume, INITIAL_COLS, INITIAL_ROWS);
      const s = (await c.listSessions({ instant: true })).find((x) => x.id === a.sessionId);
      if (s) {
        setExtra((m) => new Map(m).set(keyOf(machine, s.id), { machine, session: s }));
        setActiveId(keyOf(machine, s.id));
      }
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const style = narrow
    ? undefined
    : shown.maximized
      ? { left: 12, top: 12, right: 12, bottom: 12 }
      : { left: shown.x, top: shown.y, width: shown.w, height: shown.h };

  return (
    <>
      <div
        className={`instant-fab-root fab-${narrow ? "br" : place.corner} ${fabDrag ? "dragging" : ""} ${keyMove ? "key-moving" : ""}`}
        ref={fab}
        hidden={narrow && open}
        style={{ left: (fabDrag ?? fabAt).left, top: (fabDrag ?? fabAt).top }}
      >
        {menu === "fab" ? (
          <InstantKindRow
            state={state}
            onPick={(c) => void start(c)}
            error={items.length === 0 ? error : null}
            background={background}
            onShowBackground={showWindow}
            placement="fab"
            browser={Boolean(browser)}
            onClose={() => (setMenu(null), setMoveOpen(false))}
          >
            {narrow ? null : (
              <FabPlaceItems
                place={place}
                open={moveOpen}
                onToggle={() => setMoveOpen((v) => !v)}
                onMove={(corner) => movedTo({ corner, dx: FAB_INSET, dy: FAB_INSET })}
                onKeyMove={() => {
                  setMoveOpen(false);
                  setMenu(null);
                  setKeyMove(true);
                  fab.current?.querySelector<HTMLElement>(".instant-fab")?.focus();
                }}
                onReset={() => movedTo(null)}
              />
            )}
          </InstantKindRow>
        ) : null}
        <button
          type="button"
          className={`instant-fab ${open ? "active" : ""}`}
          aria-label={items.length > 0 || background.length > 0 ? (open ? "Hide instant sessions" : "Show instant sessions") : "New instant terminal"}
          title={`${items.length > 0 || background.length > 0 ? (open ? "Hide instant sessions" : "Show instant sessions") : "New instant terminal"} (${shortcutLabel})\nRight-click for more`}
          aria-keyshortcuts={isMac ? "Shift+Meta+Backquote" : "Shift+Control+Backquote"}
          aria-expanded={menu === "fab" ? true : undefined}
          aria-description={keyMove ? "Moving: arrow keys move the button, Shift+arrow further; Enter or Escape when done." : undefined}
          disabled={!client || busy}
          onKeyDown={(e) => {
            if (!keyMove) return;
            const step = e.shiftKey ? FAB_STEP_BIG : FAB_STEP;
            const by = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
            if (by) {
              e.preventDefault();
              setPlace(placeAt(fabAt.area, fabAt.left + by[0]!, fabAt.top + by[1]!));
            } else if (e.key === "Enter" || e.key === "Escape") {
              // Ends the move; does not also open the window or close an overlay.
              e.preventDefault();
              e.stopPropagation();
              setKeyMove(false);
            }
          }}
          onBlur={() => setKeyMove(false)}
          onClick={() => {
            if (dragged.current) return void (dragged.current = false);
            toggle.current();
          }}
          // Right-click, the context-menu key or Shift+F10 (a long press on touch screens): the menu, with
          // every kind, sessions running in the background and, on wide windows, Move to corner.
          onContextMenu={(e) => {
            e.preventDefault();
            setMoveOpen(false);
            setMenu((m) => (m === "fab" ? null : "fab"));
          }}
          // Drag anywhere in the window: it stays where it is dropped; under 5px it stays a click. The pointer is
          // captured on press, so a quick drag whose first move already leaves the button still moves it.
          onPointerDown={(e) => {
            if (narrow || e.button !== 0) return;
            dragged.current = false;
            setKeyMove(false);
            fabPointer.current = { id: e.pointerId, x: e.clientX, y: e.clientY, left: fabAt.left, top: fabAt.top, moved: false };
            try {
              e.currentTarget.setPointerCapture?.(e.pointerId);
            } catch {
              // Not an active pointer (a synthetic event): the drag still follows moves over the button.
            }
          }}
          onPointerMove={(e) => {
            const p = fabPointer.current;
            if (!p || p.id !== e.pointerId) return;
            const dx = e.clientX - p.x;
            const dy = e.clientY - p.y;
            if (!p.moved && Math.hypot(dx, dy) < 5) return;
            if (!p.moved) {
              p.moved = true;
              setMenu(null);
            }
            const a = fabAt.area;
            setFabDrag({ left: Math.min(Math.max(p.left + dx, a.left), a.right - FAB_SIZE), top: Math.min(Math.max(p.top + dy, a.top), a.bottom - FAB_SIZE) });
          }}
          onPointerUp={(e) => {
            const p = fabPointer.current;
            fabPointer.current = null;
            if (p && e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
            if (!p?.moved) return;
            dragged.current = true;
            setPlace(placeAt(fabAt.area, p.left + e.clientX - p.x, p.top + e.clientY - p.y));
            setFabDrag(null);
          }}
          onPointerCancel={() => {
            fabPointer.current = null;
            setFabDrag(null);
          }}
        >
          {keyMove ? (
            <span aria-hidden className="instant-fab-hint">
              Arrow keys move it · Enter when done
            </span>
          ) : null}
          <span aria-hidden className="instant-fab-glyph">
            <Icon icon={SquareTerminal} size={ICON.lg} />
          </span>
          {!open && running > 0 ? (
            <span className="instant-badge" aria-label={`${running} running`}>
              {running}
            </span>
          ) : null}
        </button>
      </div>

      {items.length > 0 ? (
        <div
          ref={win}
          className={`instant-window ${narrow ? "sheet" : ""} ${shown.maximized ? "maximized" : ""}`}
          role="dialog"
          aria-label="Instant sessions"
          hidden={layout.minimized}
          style={style}
        >
          <div className="instant-titlebar" {...dragProps(null)} onDoubleClick={() => !narrow && setLayout((l) => ({ ...l, maximized: !l.maximized }))}>
            <div className="tabs instant-tabs" role="tablist" aria-label="Instant sessions" onKeyDown={tablistKeys}>
              {items.map((item) => {
                if (item.kind === "web") {
                  const t = item.tab;
                  const label = t.title || hostOf(t.url) || "New tab";
                  return (
                    <div key={t.id} className={`tab ${t.id === activeItem?.id ? "active" : ""}`}>
                      <button type="button" role="tab" aria-selected={t.id === activeItem?.id} className="tab-label" onClick={() => setActiveId(t.id)} title={t.url || "New tab"}>
                        {t.loading ? (
                          <span className="spinner" aria-label="loading" />
                        ) : (
                          <span className="tab-glyph" aria-hidden>
                            <Icon icon={Globe} size={ICON.sm} />
                          </span>
                        )}
                        <span className="ellipsis instant-web-label">{label}</span>
                      </button>
                      <button type="button" className="tab-close" aria-label={`Close ${label}`} onClick={() => closeWeb(t.id)}>
                        <Icon icon={X} />
                      </button>
                    </div>
                  );
                }
                const s = item.session;
                const agent = agentOf(item);
                const remote = item.machine !== HOST;
                const label = instantLabel(s, agent);
                const named = remote ? `${label} on ${labelOf(item.machine)}` : label;
                const home = stateOf(item.machine)?.info?.homeDir ?? "";
                const exited = isExited(s);
                return (
                  <div key={item.id} data-key={item.id} data-session={s.id} className={`tab ${item.id === activeItem?.id ? "active" : ""} ${exited ? "exited" : ""}`}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={item.id === activeItem?.id}
                      className="tab-label"
                      onClick={() => setActiveId(item.id)}
                      title={[`${remote ? `${labelOf(item.machine)}: ` : ""}${tildify(s.cwd, home)} · ${s.argv.join(" ")}`, ...(agent ? agentTabFacts(agent) : []), tooltipDetail(agent)].filter(Boolean).join("\n")}
                    >
                      {remote ? <span className="tab-machine">{labelOf(item.machine)}</span> : null}
                      {agent ? (
                        <AgentTabLabel agent={agent} label={label} />
                      ) : (
                        <>
                          <span className="tab-glyph" aria-hidden>
                            <Icon icon={SquareTerminal} size={ICON.sm} />
                          </span>
                          <span className="tab-title">{label}</span>
                        </>
                      )}
                      {exited ? <span className="tab-status">{stoppedByAgent(agent) ? "stopped" : `exited ${s.exitCode}`}</span> : null}
                    </button>
                    <button type="button" className="tab-close" aria-label={`Close ${named}`} onClick={() => requestClose([item.id])}>
                      <Icon icon={X} />
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                className="tab-new instant-add"
                aria-label="New instant session"
                aria-haspopup="menu"
                aria-expanded={menu === "tabs"}
                disabled={!client || busy}
                onClick={() => setMenu((m) => (m === "tabs" ? null : "tabs"))}
              >
                <Icon icon={Plus} />
              </button>
            </div>
            <div className="instant-controls">
              {!narrow ? (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={layout.maximized ? "Restore" : "Maximize"}
                  title={layout.maximized ? "Restore" : "Maximize"}
                  onClick={() => setLayout((l) => ({ ...l, maximized: !l.maximized }))}
                >
                  <Icon icon={layout.maximized ? Minimize2 : Maximize2} size={ICON.sm} />
                </button>
              ) : null}
              <IconButton icon={Minus} label="Minimize" onClick={() => setLayout((l) => ({ ...l, minimized: true }))} />
            </div>
            {menu === "tabs" ? (
              <InstantKindRow
                state={state}
                onPick={(c) => void start(c)}
                error={null}
                background={[]}
                onShowBackground={showWindow}
                placement="tabs"
                browser={Boolean(browser)}
                onClose={() => setMenu(null)}
              />
            ) : null}
          </div>

          {asking.length > 0 ? (
            <CloseRunningDialog
              labels={asking.map((e) => instantLabel(e.session, agentOf(e)) + (e.machine === HOST ? "" : ` on ${labelOf(e.machine)}`))}
              reopenFrom="the instant button's menu (right-click it)"
              onStop={() => stop(asking.map((e) => e.key))}
              onKeep={() => keep(asking.map((e) => e.key))}
              onCancel={() => setConfirm(null)}
              returnFocus={() => focusStrip(confirm ?? [])}
            />
          ) : null}
          {error ? (
            <p className="form-error instant-error" role="alert">
              {error}
            </p>
          ) : null}
          {activeAgent && activeEntry && activeEnded && stoppedByAgent(activeAgent) ? (
            <div className="agent-banner ended stopped">
              <StoppedBy agent={activeAgent} state={stateOf(activeEntry.machine) ?? state} />
              <RestartActions
                agent={activeAgent}
                busy={busy || !activeClient}
                onRestart={(resume) => void restart(activeEntry.machine, activeAgent.id, resume)}
                onClose={() => activeItem && requestClose([activeItem.id])}
              />
            </div>
          ) : activeAgent && (bannerDetail(activeAgent) || activeEnded) ? (
            <div className={`agent-banner ${activeAgent.status === AgentStatus.ERROR ? "error" : ""} ${activeEnded ? "ended" : ""}`}>
              <span className={`dot small ${statusClass(activeAgent.status)}`} aria-hidden />
              <span className="grow">{bannerDetail(activeAgent)}</span>
              {activeEnded && activeEntry ? (
                <RestartActions agent={activeAgent} busy={busy || !activeClient} onRestart={(resume) => void restart(activeEntry.machine, activeAgent.id, resume)} />
              ) : null}
            </div>
          ) : null}

          <div className="terminals" hidden={Boolean(activeWeb)}>
            {visible.map(([key, e]) => (
              <TerminalPane key={key} client={clientOf(e.machine)} session={e.session} visible={!layout.minimized && !activeWeb && key === activeItem?.id} onClose={() => requestClose([key])} />
            ))}
          </div>
          {browser && activeWeb && !layout.minimized ? (
            <WebTabView key={activeWeb.id} panes={browser} paneKey={INSTANT_PANE} tab={activeWeb} autoFocus={focusTab === activeWeb.id} />
          ) : null}

          {!narrow && !shown.maximized
            ? (["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const).map((edge) => (
                <div key={edge} className={`instant-resize ${edge}`} data-edge={edge} aria-hidden {...dragProps(edge)} />
              ))
            : null}
        </div>
      ) : null}
    </>
  );
}

/** The instant window's KindRow: Browser tab on the desktop, and a "running in background" item. */
function InstantKindRow({
  state,
  onPick,
  error,
  background,
  onShowBackground,
  placement,
  browser,
  onClose,
  children,
}: {
  state: StoreState;
  onPick: (choice: Choice) => void;
  children?: ReactNode;
  error: string | null;
  background: readonly unknown[];
  onShowBackground: () => void;
  placement: "fab" | "tabs";
  /** Offer a browser tab (the desktop shell's embedded browser). */
  browser: boolean;
  onClose: () => void;
}) {
  return (
    <KindRow
      state={state}
      choices={newTabChoices(state, browser)}
      label="Start instant session"
      className={`instant-menu at-${placement}`}
      opener=".instant-fab, .instant-add"
      onPick={onPick}
      onClose={onClose}
    >
      {background.length > 0 ? (
        <button type="button" role="menuitem" className="menu-item instant-background" onClick={onShowBackground}>
          Show {background.length === 1 ? "1 session" : `${background.length} sessions`} running in background
        </button>
      ) : null}
      {error ? (
        <p className="form-error menu-note instant-menu-error" role="alert">
          {error}
        </p>
      ) : null}
      {children}
    </KindRow>
  );
}

/**
 * The button's menu, for the keyboard: Move to corner ▸ (the four corners; one is checked only while the button
 * sits in it), Move with arrow keys, and Reset position (the bottom-right corner).
 */
function FabPlaceItems({
  place,
  open,
  onToggle,
  onMove,
  onKeyMove,
  onReset,
}: {
  place: FabPlace;
  open: boolean;
  onToggle: () => void;
  onMove: (c: Corner) => void;
  onKeyMove: () => void;
  onReset: () => void;
}) {
  return (
    <div className="instant-fab-place" role="group" aria-label="Button position">
      <button type="button" role="menuitem" className="menu-item" aria-haspopup="true" aria-expanded={open} onClick={onToggle}>
        <span className="grow">Move to corner</span>
        <Icon icon={open ? ChevronDown : ChevronRight} size={ICON.sm} />
      </button>
      {open
        ? CORNERS.map((c) => (
            <button
              key={c.corner}
              type="button"
              role="menuitemradio"
              aria-checked={inCorner(place, c.corner)}
              className="menu-item instant-fab-corner"
              onClick={() => onMove(c.corner)}
            >
              <span className="instant-fab-check">{inCorner(place, c.corner) ? <Icon icon={Check} size={ICON.sm} /> : null}</span>
              {c.label}
            </button>
          ))
        : null}
      <button type="button" role="menuitem" className="menu-item" onClick={onKeyMove}>
        Move with arrow keys
      </button>
      <button type="button" role="menuitem" className="menu-item" onClick={onReset}>
        Reset position
      </button>
    </div>
  );
}

/** The session's title, else a saved agent's name (one started machine-wide from the Start dialog), else the kind's ("Claude Code"). */
function instantLabel(s: Session, agent: Parameters<typeof sessionLabel>[1]): string {
  if (agent?.title.trim()) return agent.title.trim();
  if (agent?.profile) return agent.profile;
  if (agent) return agent.kind === "claude-code" ? "Claude Code" : agent.kind === "codex" ? "Codex" : sessionLabel(s, agent);
  return sessionLabel(s, agent);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function without<K, V>(c: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V>;
function without<K>(c: ReadonlySet<K>, key: K): ReadonlySet<K>;
function without<K, V>(c: ReadonlyMap<K, V> | ReadonlySet<K>, key: K): ReadonlyMap<K, V> | ReadonlySet<K> {
  if (!c.has(key)) return c;
  if (c instanceof Map) {
    const m = new Map(c);
    m.delete(key);
    return m;
  }
  const s = new Set(c as ReadonlySet<K>);
  s.delete(key);
  return s;
}

function useMedia(query: string): boolean {
  const get = () => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia(query).matches : false);
  const [on, setOn] = useState(get);
  useEffect(() => {
    const m = window.matchMedia?.(query);
    if (!m) return;
    const cb = () => setOn(m.matches);
    m.addEventListener?.("change", cb);
    return () => m.removeEventListener?.("change", cb);
  }, [query]);
  return on;
}

