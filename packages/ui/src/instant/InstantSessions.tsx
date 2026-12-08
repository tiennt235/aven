import { Maximize2, Minimize2, Minus, Plus, SquareTerminal, X } from "lucide-react";
import { IconButton } from "../primitives/IconButton.js";
import { tablistKeys } from "../primitives/Tabs.js";
import { Icon, ICON } from "../icons.js";
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { SessionState, type Session } from "@aven/protocol";
import { describeError } from "../errors.js";
import type { PickDirectory } from "../forms.js";
import { isExited, sessionLabel, statusClass, statusLabel } from "../model.js";
import { useOverlay } from "../overlay.js";
import type { StoreState } from "../store.js";
import { TerminalPane } from "../TerminalPane.js";
import { clampLayout, loadCwd, loadLayout, resizeBy, saveCwd, saveLayout, type Edge, type WindowLayout } from "./layout.js";
import "./instant.css";

/** What the menu can start. Agent kinds are daemon AgentKind ids. */
const CHOICES = [
  { id: "terminal", label: "Terminal" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
] as const;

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
}

/**
 * The instant-session button and its floating window: a terminal, Claude
 * Code or Codex on the host, with no project or worktree. The sessions are
 * daemon sessions marked instant, so they outlive the window and a reload.
 */
export function InstantSessions({ state, pickDirectory, reveal, startRequest }: InstantSessionsProps) {
  const client = state.client;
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

  // All instant sessions: the store's copy (kept live by events) wins.
  const all = new Map(extra);
  for (const s of state.sessions.values()) if (s.instant) all.set(s.id, s);
  const sessions = [...all.values()]
    .filter((s) => !stopping.has(s.id))
    .sort((a, b) => Number(a.createdAtUnixMs - b.createdAtUnixMs) || a.id.localeCompare(b.id));
  const visible = sessions.filter((s) => !hidden.has(s.id));
  const background = sessions.filter((s) => hidden.has(s.id) && !isExited(s));
  const running = sessions.filter((s) => s.state === SessionState.RUNNING).length;
  const active = visible.find((s) => s.id === activeId) ?? visible.at(-1);
  const open = visible.length > 0 && !layout.minimized;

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
    if (visible.length > 0 || background.length > 0) return showWindow();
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

  const start = async (choice: string) => {
    if (!client) return;
    setMenu(null);
    setBusy(true);
    setError(null);
    try {
      let session: Session | undefined;
      if (choice === "terminal") {
        session = await client.createSession({ instant: true, cwd, cols: INITIAL_COLS, rows: INITIAL_ROWS });
      } else {
        const a = await client.startAgent({ kind: choice, instant: true, cwd, cols: INITIAL_COLS, rows: INITIAL_ROWS });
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
      if (visible.length === 0) setMenu("fab");
    } finally {
      setBusy(false);
    }
  };

  /** Closes tabs: exited ones go at once, running ones ask first. */
  const requestClose = (ids: string[]) => {
    const live = ids.filter((id) => {
      const s = all.get(id);
      return s && !isExited(s);
    });
    for (const id of ids) if (!live.includes(id)) forget(id);
    if (live.length > 0) setConfirm(live);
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

  // Close the menu on outside click or Escape.
  useEffect(() => {
    if (!menu) return;
    const down = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest?.(".instant-menu, .instant-fab, .instant-add")) return;
      setMenu(null);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setMenu(null);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [menu]);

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
          <KindMenu
            state={state}
            onPick={start}
            error={visible.length === 0 ? error : null}
            background={background}
            onShowBackground={showWindow}
            placement="fab"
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
            if (!open && visible.length > 0) return showWindow();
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

      {visible.length > 0 ? (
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
              {visible.map((s) => {
                const agent = s.agentId ? state.agents.get(s.agentId) : undefined;
                const label = instantLabel(s, agent);
                const exited = isExited(s);
                return (
                  <div key={s.id} className={`tab ${s.id === active?.id ? "active" : ""} ${exited ? "exited" : ""}`}>
                    <button type="button" role="tab" aria-selected={s.id === active?.id} className="tab-label" onClick={() => setActiveId(s.id)} title={`${tildify(s.cwd, home)} · ${s.argv.join(" ")}`}>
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
              <IconButton icon={Minus} label="Minimize" onClick={() => setLayout((l) => ({ ...l, minimized: true }))} />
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
              <IconButton icon={X} label="Close window" onClick={() => requestClose(visible.map((s) => s.id))} />
            </div>
            {menu === "tabs" ? <KindMenu state={state} onPick={start} error={null} background={[]} onShowBackground={showWindow} placement="tabs" /> : null}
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

          <div className="terminals">
            {visible.map((s) => (
              <TerminalPane key={s.id} client={client} session={s} visible={!layout.minimized && s.id === active?.id} onClose={() => requestClose([s.id])} />
            ))}
          </div>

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

/** Terminal, Claude Code, Codex; agents whose CLI is missing are listed disabled. */
function KindMenu({
  state,
  onPick,
  error,
  background,
  onShowBackground,
  placement,
}: {
  state: StoreState;
  onPick: (choice: string) => void;
  error: string | null;
  background: Session[];
  onShowBackground: () => void;
  placement: "fab" | "tabs";
}) {
  const el = useRef<HTMLDivElement>(null);
  useOverlay(el);
  const kinds = state.agentKinds;
  return (
    <div ref={el} className={`menu instant-menu ${placement}`} role="menu" aria-label="Start instant session">
      <div className="menu-title instant-menu-title">Start on this computer</div>
      {CHOICES.map((c) => {
        if (c.id === "terminal") {
          return (
            <button key={c.id} type="button" role="menuitem" className="menu-item" onClick={() => onPick(c.id)}>
              <span className="grow">{c.label}</span>
              <span className="muted small">login shell</span>
            </button>
          );
        }
        const k = kinds?.find((x) => x.id === c.id);
        const hint = !kinds ? (state.errors.agentKinds ?? "checking…") : !k ? "not known to the daemon" : k.installed ? k.version : `not installed: ${k.command} not on PATH`;
        return (
          <button
            key={c.id}
            type="button"
            role="menuitem"
            className="menu-item"
            disabled={!k?.installed}
            title={k ? (k.installed ? `${k.command} ${k.version}` : `${k.command} not found on PATH`) : undefined}
            onClick={() => onPick(c.id)}
          >
            <span className="grow">{k?.displayName ?? c.label}</span>
            <span className="muted mono small">{hint}</span>
          </button>
        );
      })}
      {background.length > 0 ? (
        <>
          <div className="menu-sep" role="separator" />
          <button type="button" role="menuitem" className="menu-item" onClick={onShowBackground}>
            <span className="grow">Show {background.length === 1 ? "1 session" : `${background.length} sessions`} running in background</span>
          </button>
        </>
      ) : null}
      {error ? (
        <p className="form-error menu-note" role="alert">
          {error}
        </p>
      ) : null}
    </div>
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

