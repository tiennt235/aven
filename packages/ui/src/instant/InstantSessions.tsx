import { CodeXml, Globe, Maximize2, Minimize2, Minus, Plus, Sparkles, SquareTerminal, X, type LucideIcon } from "lucide-react";
import { IconButton } from "../primitives/IconButton.js";
import { tablistKeys } from "../primitives/Tabs.js";
import { moveFocus } from "../primitives/focus.js";
import { useTooltip } from "../primitives/Tooltip.js";
import { Icon, ICON } from "../icons.js";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { SessionState, type Session } from "@aven/protocol";
import type { BrowserPanes, PaneState, WebTab } from "../browserHost.js";
import { WebTabView } from "../BrowserPane.js";
import { describeError } from "../errors.js";
import type { PickDirectory } from "../forms.js";
import { isExited, sessionLabel, statusClass, statusLabel } from "../model.js";
import { useOverlay } from "../overlay.js";
import { useSettings } from "../settings.js";
import type { StoreState } from "../store.js";
import { TerminalPane } from "../TerminalPane.js";
import { isWebUrl } from "../urls.js";
import {
  clampLayout,
  loadCwd,
  loadLayout,
  loadWebTabs,
  resizeBy,
  saveCwd,
  saveLayout,
  saveWebTabs,
  type Edge,
  type WindowLayout,
} from "./layout.js";
import "./instant.css";

/** What the row can start. Agent kinds are daemon AgentKind ids; "browser" is a web tab (desktop only). */
type Choice = "terminal" | "claude-code" | "codex" | "browser";
const CHOICES: readonly { id: Choice; label: string; icon: LucideIcon }[] = [
  { id: "terminal", label: "Terminal", icon: SquareTerminal },
  { id: "claude-code", label: "Claude Code", icon: Sparkles },
  { id: "codex", label: "Codex", icon: CodeXml },
  { id: "browser", label: "Browser tab", icon: Globe },
];
/** Claude Code's flag for running without permission prompts (Settings › Agents). */
export const SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";
/** The BrowserPanes key of the instant window's web tabs. */
export const INSTANT_PANE = "instant";
const noPanes: Record<string, PaneState> = {};
const noSubscribe = () => () => {};

const INITIAL_COLS = 100;
const INITIAL_ROWS = 28;
const NARROW = "(max-width: 640px)";
/** The button's distance from the right and bottom edges (instant.css), and its size. */
const FAB_INSET = 20;
const FAB_INSET_NARROW = 14;
const FAB_SIZE = 46;
const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
const shortcutLabel = isMac ? "⇧⌘`" : "Ctrl+Shift+`";

export interface InstantSessionsProps {
  /** The host daemon's state: instant sessions always run on this computer. */
  state: StoreState;
  /** Desktop folder picker; without it (web) the folder is typed. */
  pickDirectory?: PickDirectory | undefined;
  /** Bring this session's tab forward (e.g. picked in the agents dashboard); seq makes repeats count. */
  reveal?: { sessionId: string; seq: number } | null | undefined;
  /** Opens the start menu (quick create, the palette); a new number each time. */
  startRequest?: number | undefined;
  /** The embedded browser's tabs (desktop); without it there are no browser tabs. */
  browser?: BrowserPanes | undefined;
}

/** One tab of the window: a daemon session or an embedded web page. */
type Item = { kind: "session"; id: string; session: Session; at: number } | { kind: "web"; id: string; tab: WebTab; at: number };

/**
 * The instant-session button and its floating window: a terminal, Claude
 * Code or Codex on the host, with no project or worktree. The sessions are
 * daemon sessions marked instant, so they outlive the window and a reload.
 */
export function InstantSessions({ state, pickDirectory, reveal, startRequest, browser }: InstantSessionsProps) {
  const client = state.client;
  const settings = useSettings();
  const [layout, setLayoutState] = useState<WindowLayout>(loadLayout);
  const setLayout = useCallback((fn: (l: WindowLayout) => WindowLayout) => {
    setLayoutState((l) => {
      const next = fn(l);
      saveLayout(next);
      return next;
    });
  }, []);
  const [cwd, setCwdState] = useState(loadCwd);
  const setCwd = (v: string) => {
    saveCwd(v);
    setCwdState(v);
  };
  /** Sessions learnt from our own calls and the startup list, before the store has them. */
  const [extra, setExtra] = useState<ReadonlyMap<string, Session>>(new Map());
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
  const fabAt = useFabOffset(narrow ? FAB_INSET_NARROW : FAB_INSET);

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

  // All instant sessions: the store's copy (kept live by events) wins.
  const all = new Map(extra);
  for (const s of state.sessions.values()) if (s.instant) all.set(s.id, s);
  const sessions = [...all.values()]
    .filter((s) => !stopping.has(s.id))
    .sort((a, b) => Number(a.createdAtUnixMs - b.createdAtUnixMs) || a.id.localeCompare(b.id));
  const visible = sessions.filter((s) => !hidden.has(s.id));
  const background = sessions.filter((s) => hidden.has(s.id) && !isExited(s));
  const running = sessions.filter((s) => s.state === SessionState.RUNNING).length;
  const items: Item[] = [
    ...visible.map((s): Item => ({ kind: "session", id: s.id, session: s, at: Number(s.createdAtUnixMs) })),
    ...webTabs.map((t): Item => ({ kind: "web", id: t.id, tab: t, at: atOf(t.id) })),
  ].sort((a, b) => a.at - b.at);
  const activeItem = items.find((i) => i.id === activeId) ?? items.at(-1);
  const active = activeItem?.kind === "session" ? activeItem.session : undefined;
  const activeWeb = activeItem?.kind === "web" ? activeItem.tab : undefined;
  const open = items.length > 0 && !layout.minimized;

  // Forget extra entries once the store has them, so removals there are not shadowed.
  useEffect(() => {
    if ([...extra.keys()].some((id) => state.sessions.has(id))) {
      setExtra((m) => new Map([...m].filter(([id]) => !state.sessions.has(id))));
    }
  }, [extra, state.sessions]);

  // On each (re)connect, list instant sessions from the daemon and restore
  // their tabs minimized: they kept running while no window showed them.
  useEffect(() => {
    if (!client) return;
    let live = true;
    client
      .listSessions({ instant: true })
      .then((list) => {
        if (!live || list.length === 0) return;
        setExtra((m) => new Map([...m, ...list.map((s) => [s.id, s] as const)]));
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
    if (!client) return;
    for (const id of stopping) {
      const s = all.get(id);
      if (!s || isExited(s)) {
        setStopping((st) => without(st, id));
        setExtra((m) => without(m, id));
        if (s) client.killSession(id, true).catch(() => {});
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
    setActiveId(reveal.sessionId);
  }, [reveal, showWindow]);

  // Quick create: the start menu, by the tabs when the window shows, else by the button.
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (startRequest) setMenu(openRef.current ? "tabs" : "fab");
  }, [startRequest]);

  // Ctrl/Cmd+Shift+`: show the window, or the menu when nothing runs. In
  // the capture phase so a focused terminal does not swallow it.
  const toggle = useRef<() => void>(() => {});
  toggle.current = () => {
    if (open) return setLayout((l) => ({ ...l, minimized: true }));
    if (items.length > 0 || background.length > 0) return showWindow();
    setMenu((m) => (m ? null : "fab"));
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
        // Only instant Claude Code skips its prompts, and only while the setting is on.
        const argv = choice === "claude-code" && settings.instantClaudeSkipPermissions ? [SKIP_PERMISSIONS_FLAG] : [];
        const a = await client.startAgent({ kind: choice, instant: true, cwd, argv, cols: INITIAL_COLS, rows: INITIAL_ROWS });
        session = (await client.listSessions({ instant: true })).find((s) => s.id === a.sessionId);
      }
      if (session) {
        const s = session;
        setExtra((m) => new Map(m).set(s.id, s));
        setActiveId(s.id);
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

  /** Closes tabs: browser and exited ones go at once, running ones ask first. */
  const requestClose = (ids: string[]) => {
    for (const id of ids) if (webTabs.some((t) => t.id === id)) closeWeb(id);
    ids = ids.filter((id) => all.has(id));
    const live = ids.filter((id) => {
      const s = all.get(id);
      return s && !isExited(s);
    });
    for (const id of ids) if (!live.includes(id)) forget(id);
    if (live.length > 0) setConfirm(live);
  };
  const closeWeb = (id: string) => {
    browser?.closeTab(INSTANT_PANE, id);
    openedAt.current.delete(id);
  };
  const forget = (id: string) => {
    setExtra((m) => without(m, id));
    client?.killSession(id, true).catch(() => {});
  };
  const stop = (ids: string[]) => {
    setConfirm(null);
    for (const id of ids) {
      const agentId = all.get(id)?.agentId;
      setStopping((st) => new Set(st).add(id));
      const call = agentId ? client?.stopAgent(agentId) : client?.killSession(id, false);
      call?.catch((e) => setError(describeError(e)));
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

  const home = state.info?.homeDir ?? "";
  const cwdLabel = cwd ? tildify(cwd, home) : "~";
  const activeAgent = active?.agentId ? state.agents.get(active.agentId) : undefined;

  const style = narrow
    ? undefined
    : shown.maximized
      ? { left: 12, top: 12, right: 12, bottom: 12 }
      : { left: shown.x, top: shown.y, width: shown.w, height: shown.h };

  return (
    <>
      <div className="instant-fab-root" ref={fab} hidden={narrow && open} style={fabStyle(fabAt, narrow ? FAB_INSET_NARROW : FAB_INSET)}>
        {menu === "fab" ? (
          <KindRow
            state={state}
            onPick={(c) => void start(c)}
            error={items.length === 0 ? error : null}
            background={background}
            onShowBackground={showWindow}
            placement="fab"
            browser={Boolean(browser)}
            skipPermissions={settings.instantClaudeSkipPermissions}
            onClose={() => setMenu(null)}
          />
        ) : null}
        <button
          type="button"
          className={`instant-fab ${open ? "active" : ""}`}
          aria-label="Instant session"
          title={`Instant session (${shortcutLabel})`}
          aria-haspopup="menu"
          aria-expanded={menu === "fab"}
          disabled={!client || busy}
          onClick={() => {
            if (!open && items.length > 0) return showWindow();
            setMenu((m) => (m === "fab" ? null : "fab"));
          }}
        >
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
                const agent = s.agentId ? state.agents.get(s.agentId) : undefined;
                const label = instantLabel(s, agent);
                const exited = isExited(s);
                return (
                  <div key={s.id} className={`tab ${s.id === activeItem?.id ? "active" : ""} ${exited ? "exited" : ""}`}>
                    <button type="button" role="tab" aria-selected={s.id === activeItem?.id} className="tab-label" onClick={() => setActiveId(s.id)} title={`${tildify(s.cwd, home)} · ${s.argv.join(" ")}`}>
                      {agent ? (
                        <span className={`dot small ${statusClass(agent.status)}`} aria-hidden />
                      ) : (
                        <span className="tab-glyph" aria-hidden>
                          <Icon icon={SquareTerminal} size={ICON.sm} />
                        </span>
                      )}
                      <span>{label}</span>
                      {agent ? <span className="tab-status">{statusLabel(agent.status)}</span> : null}
                      {exited ? <span className="tab-status">exited {s.exitCode}</span> : null}
                    </button>
                    <button type="button" className="tab-close" aria-label={`Close ${label}`} onClick={() => requestClose([s.id])}>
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
              <KindRow
                state={state}
                onPick={(c) => void start(c)}
                error={null}
                background={[]}
                onShowBackground={showWindow}
                placement="tabs"
                browser={Boolean(browser)}
                skipPermissions={settings.instantClaudeSkipPermissions}
                onClose={() => setMenu(null)}
              />
            ) : null}
          </div>

          <FolderBar cwdLabel={cwdLabel} cwd={cwd} pickDirectory={pickDirectory} onChange={setCwd} />

          {confirm ? (
            <div className="confirm instant-confirm" role="alertdialog" aria-label="Session still running">
              <p>
                {confirm.length === 1
                  ? `${instantLabel(all.get(confirm[0]!)!, state.agents.get(all.get(confirm[0]!)?.agentId ?? ""))} is still running.`
                  : `${confirm.length} sessions are still running.`}
              </p>
              <div className="row">
                <button type="button" className="btn danger" onClick={() => stop(confirm)}>
                  Stop it
                </button>
                <button type="button" className="btn" onClick={() => keep(confirm)}>
                  Keep running in background
                </button>
                <button type="button" className="btn ghost" onClick={() => setConfirm(null)}>
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
          {error ? (
            <p className="form-error instant-error" role="alert">
              {error}
            </p>
          ) : null}
          {activeAgent?.statusDetail ? (
            <div className="agent-banner">
              <span className={`dot small ${statusClass(activeAgent.status)}`} aria-hidden />
              {activeAgent.statusDetail}
            </div>
          ) : null}

          <div className="terminals" hidden={Boolean(activeWeb)}>
            {visible.map((s) => (
              <TerminalPane key={s.id} client={client} session={s} visible={!layout.minimized && s.id === active?.id} onClose={() => requestClose([s.id])} />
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

const KIND = ".instant-kind";

/**
 * What a new tab can be, as a row of icon buttons: Terminal, Claude Code,
 * Codex and (desktop) Browser tab. An agent whose CLI is missing stays
 * focusable but disabled, its tooltip saying why. Arrow keys, Home and End
 * move along the row as Tab does; Enter starts; Escape, a click outside or
 * Tab past either end closes it.
 */
function KindRow({
  state,
  onPick,
  error,
  background,
  onShowBackground,
  placement,
  browser,
  skipPermissions,
  onClose,
}: {
  state: StoreState;
  onPick: (choice: Choice) => void;
  error: string | null;
  background: Session[];
  onShowBackground: () => void;
  placement: "fab" | "tabs";
  /** Offer a browser tab (the desktop shell's embedded browser). */
  browser: boolean;
  skipPermissions: boolean;
  onClose: () => void;
}) {
  const el = useRef<HTMLDivElement>(null);
  // Focus goes back to the button that opened the row (Safari does not focus a clicked button), else to where it was.
  const [opener] = useState(
    () => document.querySelector<HTMLElement>(placement === "fab" ? ".instant-fab" : ".instant-add") ?? (document.activeElement as HTMLElement | null),
  );
  useOverlay(el);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const outside = (t: Element | null) => Boolean(t && !el.current?.contains(t) && !t.closest(".instant-fab, .instant-add"));

  useEffect(() => {
    const row = el.current!;
    (row.querySelector<HTMLElement>(`${KIND}:not([aria-disabled="true"])`) ?? row.querySelector<HTMLElement>(KIND) ?? row).focus();
    const down = (e: MouseEvent) => outside(e.target as Element) && closeRef.current();
    document.addEventListener("mousedown", down);
    return () => {
      document.removeEventListener("mousedown", down);
      const now = document.activeElement;
      if ((!now || now === document.body || row.contains(now)) && opener?.isConnected && opener !== document.body) opener.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return closeRef.current();
    }
    const kinds = [...e.currentTarget.querySelectorAll<HTMLElement>(KIND)];
    // Tab moves along the row; past either end of the whole menu it closes it.
    if (e.key === "Tab") {
      const all = [...e.currentTarget.querySelectorAll<HTMLElement>("button")];
      if (e.target === (e.shiftKey ? all[0] : all.at(-1))) closeRef.current();
      return;
    }
    if (!kinds.includes(e.target as HTMLElement)) return;
    const key = e.key === "ArrowDown" ? "ArrowRight" : e.key === "ArrowUp" ? "ArrowLeft" : e.key;
    if (moveFocus(kinds, key, false)) e.preventDefault();
  };

  const kinds = state.agentKinds;
  const choices = CHOICES.filter((c) => c.id !== "browser" || browser);
  return (
    <div
      ref={el}
      className={`menu instant-menu ${placement}`}
      role="menu"
      aria-label="Start instant session"
      aria-orientation="horizontal"
      tabIndex={-1}
      onKeyDown={onKey}
    >
      <div className="instant-kinds">
        {choices.map((c) => {
          if (c.id === "terminal" || c.id === "browser") return <KindButton key={c.id} choice={c} tip={c.label} onPick={onPick} />;
          const k = kinds?.find((x) => x.id === c.id);
          const tip = !kinds
            ? (state.errors.agentKinds ?? "Checking…")
            : !k
              ? `${c.label}: not known to the daemon`
              : !k.installed
                ? `${k.command} not on PATH`
                : c.id === "claude-code" && skipPermissions
                  ? `${c.label} (skips permission prompts)`
                  : c.label;
          return <KindButton key={c.id} choice={c} tip={tip} disabled={!k?.installed} onPick={onPick} />;
        })}
      </div>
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
    </div>
  );
}

/** One icon of the row: its name is the label, the tooltip adds the state (missing CLI, skipped prompts). */
function KindButton({ choice, tip, disabled = false, onPick }: { choice: (typeof CHOICES)[number]; tip: string; disabled?: boolean; onPick: (c: Choice) => void }) {
  const { anchorProps, tooltip } = useTooltip<HTMLButtonElement>(tip, tip !== choice.label);
  return (
    <>
      <button
        type="button"
        role="menuitem"
        className="icon-btn instant-kind"
        aria-label={choice.label}
        aria-disabled={disabled || undefined}
        data-kind={choice.id}
        {...anchorProps}
        onClick={() => !disabled && onPick(choice.id)}
      >
        <Icon icon={choice.icon} size={ICON.md} />
      </button>
      {tooltip}
    </>
  );
}

/** The folder the next session starts in, with "Change folder…". */
function FolderBar({
  cwd,
  cwdLabel,
  pickDirectory,
  onChange,
}: {
  cwd: string;
  cwdLabel: string;
  pickDirectory?: PickDirectory | undefined;
  onChange: (cwd: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(cwd);
  const change = async () => {
    if (pickDirectory) {
      const dir = await pickDirectory().catch(() => null);
      if (dir) onChange(dir);
      return;
    }
    setText(cwd);
    setEditing(true);
  };
  return (
    <div className="instant-folder">
      {editing ? (
        <form
          className="row instant-folder-form"
          aria-label="Folder for new sessions"
          onSubmit={(e) => {
            e.preventDefault();
            onChange(text.trim());
            setEditing(false);
          }}
        >
          <input className="input mono" aria-label="Folder path" placeholder="Absolute path; empty for the home folder" value={text} onChange={(e) => setText(e.target.value)} autoFocus />
          <button type="submit" className="btn">
            Use
          </button>
          <button type="button" className="btn ghost" onClick={() => setEditing(false)}>
            Cancel
          </button>
        </form>
      ) : (
        <>
          <span className="muted">New sessions start in</span>
          <span className="mono instant-cwd" title={cwd || "home folder"}>
            {cwdLabel}
          </span>
          <button type="button" className="btn ghost small-btn" onClick={() => void change()}>
            Change folder…
          </button>
          {cwd ? (
            <button type="button" className="btn ghost small-btn" onClick={() => onChange("")}>
              Use home
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

function instantLabel(s: Session, agent: Parameters<typeof sessionLabel>[1]): string {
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

function tildify(path: string, home: string): string {
  if (home && (path === home || path.startsWith(home + "/"))) return "~" + path.slice(home.length);
  return path;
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

/** Things the button must not sit under: native web views (they draw above the page) and right-side panels and sheets that opt in. */
const FAB_AVOID = ".web-view-slot, [data-fab-avoid]";
const FAB_GAP = 16;

export interface FabOffset {
  right: number;
  bottom: number;
}

/**
 * Where the button goes so it covers none of rects: from the bottom-right
 * corner, left of an overlay when there is room beside it (a web view, the
 * worktree panel or its sheet), else above it (a phone's bottom sheet).
 */
export function fabOffset(rects: readonly Pick<DOMRect, "left" | "right" | "top" | "bottom">[], vw: number, vh: number, inset = FAB_INSET): FabOffset {
  let right = inset;
  let bottom = inset;
  for (let pass = 0; pass < 4; pass++) {
    const fab = { left: vw - right - FAB_SIZE, right: vw - right, top: vh - bottom - FAB_SIZE, bottom: vh - bottom };
    let moved = false;
    for (const b of rects) {
      if (!(b.left < fab.right && b.right > fab.left && b.top < fab.bottom && b.bottom > fab.top)) continue;
      const beside = vw - b.left + FAB_GAP;
      if (vw - beside - FAB_SIZE >= inset) right = Math.max(right, beside);
      else bottom = Math.max(bottom, vh - b.top + FAB_GAP);
      moved = true;
    }
    if (!moved) break;
  }
  return { right, bottom };
}

/**
 * The button's offset from the right and bottom edges. A native web view
 * (the embedded browser pane's slot) draws above the page, so a button
 * under one would be invisible, and registering the button as an overlay
 * instead would hide the browser for good; the worktree panel and its
 * sheet hold controls the button would cover. So the button moves aside
 * (fabOffset) while one of them is there. Only the button moves: the
 * window keeps the place the user gave it.
 */
function useFabOffset(inset: number): FabOffset {
  const [offset, setOffset] = useState<FabOffset>({ right: inset, bottom: inset });
  useEffect(() => {
    const check = () => {
      const rects: DOMRect[] = [];
      for (const el of document.querySelectorAll<HTMLElement>(FAB_AVOID)) {
        // The instant window's own web view: the window already leaves the button its corner.
        if (el.closest(".instant-window")) continue;
        const b = el.getBoundingClientRect();
        if (b.width > 0 && b.height > 0) rects.push(b);
      }
      const next = fabOffset(rects, window.innerWidth, window.innerHeight, inset);
      setOffset((o) => (o.right === next.right && o.bottom === next.bottom ? o : next));
    };
    check();
    // Slots and panels appear, move and resize with the layout; a cheap poll catches all of it.
    const timer = setInterval(check, 700);
    window.addEventListener("resize", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("resize", check);
    };
  }, [inset]);
  return offset;
}

/** Inline offsets only where they differ from instant.css. */
function fabStyle(o: FabOffset, inset: number): { right?: number; bottom?: number } | undefined {
  if (o.right === inset && o.bottom === inset) return undefined;
  return { ...(o.right !== inset ? { right: o.right } : {}), ...(o.bottom !== inset ? { bottom: o.bottom } : {}) };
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

