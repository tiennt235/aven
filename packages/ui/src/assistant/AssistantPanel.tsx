import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react";
import { History, SquarePen, Trash2, X } from "lucide-react";
import type { AgentKind, AgentProfile, AssistantThread } from "@aven/protocol";
import { age } from "../model.js";
import { useOverlay } from "../overlay.js";
import { KindIcon } from "../kinds/kindIcons.js";
import { IconButton } from "../primitives/IconButton.js";
import { SearchInput } from "../primitives/SearchInput.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import { useAutoRun } from "./Commands.js";
import { Composer, type MentionSource } from "./Composer.js";
import { MessageList, TurnErrorState } from "./Messages.js";
import { cliName, type AppLink, type RouteContext } from "./model.js";
import { ASSISTANT_MAX, ASSISTANT_MIN, NEW, type AssistantStore, type SendExtras } from "./store.js";
import "./assistant.css";

export interface AssistantPanelProps {
  store: AssistantStore;
  /** Where the user is: the context chip and the suggestions. */
  route: RouteContext;
  suggestions: string[];
  /** The connected daemon's agent CLIs (Providers data), for the CLI pill. */
  kinds: AgentKind[] | null;
  /** Phone width: a full-screen sheet. */
  sheet: boolean;
  onOpenLink: (l: AppLink) => void;
  onOpenUrl: (url: string) => void;
  onProviders: () => void;
  /** The @ picker's items; without it "@" is plain text. */
  mentions?: MentionSource;
  /** save_agent_profile cards: Save on the machine (machineId "" is the host) and Edit template in Agents › Settings. */
  profiles?: {
    save: (machineId: string, profile: AgentProfile, create: boolean) => Promise<void>;
    edit: (machineId: string, profile: AgentProfile, replace: boolean) => void;
  };
}

/**
 * The Aven assistant (docs/specs/assistant.md §5): a right-side panel,
 * 360 to 480px and resizable, or a full-screen sheet on phones. Focus moves
 * into the composer on open and back where it was on close; Escape closes.
 */
export function AssistantPanel({ store, route, suggestions, kinds, sheet, onOpenLink, onOpenUrl, onProviders, mentions, profiles }: AssistantPanelProps) {
  const s = useSyncExternalStore(store.subscribe, store.getState);
  const root = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [mode, setMode] = useState<"chat" | "history">("chat");
  useOverlay(root, sheet);
  useVisualViewport(root, sheet);

  // Focus in on open, back where it was on close.
  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    input.current?.focus({ preventScroll: true });
    return () => {
      if (prev && prev.isConnected && prev !== document.body) prev.focus();
    };
  }, []);

  const id = s.current;
  const view = id === NEW ? undefined : s.views.get(id);
  const run = s.runs.get(id);
  const error = s.errors.get(id);
  const title = view?.thread?.title || (id === NEW ? "New conversation" : "Conversation");
  const cli = s.settings?.cli ?? "claude-code";
  /** Set when the connected daemon is a remote machine's (a client paired with it): its assistant sees that machine only. */
  const remoteMachine = s.settings?.remote ? s.settings.machine || "this machine" : "";
  const running = Boolean(run) || Boolean(view?.thread?.running);

  // The chip comes back whenever the place changes.
  const [chipOff, setChipOff] = useState<string | null>(null);
  const attach = chipOff !== route.key;

  const auto = useAutoRun(store);
  const send = (text: string, extras?: SendExtras) => store.send(text, attach ? route.context : null, extras);
  const close = () => store.close();

  // Keep the newest message in view while a reply streams.
  const scroller = useRef<HTMLDivElement>(null);
  const messagesKey = `${id}:${view?.messages.length ?? 0}:${view?.actions.length ?? 0}:${run?.answer.length ?? 0}:${run?.tools.length ?? 0}:${error ? 1 : 0}`;
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messagesKey]);

  const promise = auto.on ? "Commands run without asking while Auto-run is on; other changes still wait for you on a card." : "It changes nothing without asking.";
  const empty = mode === "chat" && !run && !error && (id === NEW || (view && !view.loading && view.messages.length === 0));

  return (
    <aside
      ref={root}
      className={`asst-panel ${sheet ? "sheet" : ""}`}
      data-fab-avoid
      aria-label="Aven assistant"
      style={sheet ? undefined : { width: s.width }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        e.preventDefault();
        if (mode === "history") {
          setMode("chat");
          input.current?.focus({ preventScroll: true });
        } else close();
      }}
    >
      {sheet ? null : <ResizeHandle width={s.width} onWidth={(w) => store.setWidth(w)} />}
      <header className="asst-head">
        <div className="asst-title">
          <h2 className="ellipsis" title={title}>
            {mode === "history" ? "History" : title}
          </h2>
          <CliPill cli={cli} kinds={kinds} notLoggedIn={s.notLoggedIn} machine={remoteMachine} onProviders={onProviders} />
        </div>
        {auto.toggle}
        <IconButton
          icon={SquarePen}
          label="New thread"
          onClick={() => {
            store.newThread();
            setMode("chat");
            input.current?.focus({ preventScroll: true });
          }}
        />
        <IconButton
          icon={History}
          label="History"
          aria-pressed={mode === "history"}
          onClick={() => {
            if (mode === "history") return setMode("chat");
            store.loadThreads();
            setMode("history");
          }}
        />
        <IconButton icon={X} label="Close assistant" aria-keyshortcuts="Control+J Meta+J" onClick={close} />
      </header>
      {auto.marker}

      {mode === "history" ? (
        <HistoryList
          threads={s.threads}
          error={s.threadsError}
          current={id}
          running={(t) => s.runs.has(t.id) || t.running}
          onRetry={() => store.loadThreads()}
          onOpen={(t) => {
            store.selectThread(t.id);
            setMode("chat");
            input.current?.focus({ preventScroll: true });
          }}
          onDelete={(t) => store.deleteThread(t.id)}
        />
      ) : (
        <div ref={scroller} className="asst-body" aria-live="polite" aria-busy={running}>
          {!s.connected ? (
            <EmptyState title="Not connected to the daemon">The assistant runs on the daemon Aven is connected to. It works again once Aven reconnects.</EmptyState>
          ) : view?.loading ? (
            <LoadingState label="Loading conversation…" />
          ) : view?.error ? (
            <ErrorState message={`Could not load this conversation: ${view.error}`} onRetry={() => store.loadThread(id)} />
          ) : empty ? (
            <div className="asst-empty">
              <p className="asst-empty-title">Ask about your workspace</p>
              <p className="muted">
                {remoteMachine
                  ? `Aven reads the projects, agents and pull requests on ${remoteMachine} through the ${cliName(cli)} CLI logged in there. Other machines are not reachable from here. ${promise}`
                  : `Aven reads your machines, projects, agents, pull requests and notes through your own ${cliName(cli)} CLI. ${promise}`}
              </p>
              <ul className="asst-suggestions" aria-label="Suggestions">
                {suggestions.map((q) => (
                  <li key={q}>
                    <button type="button" className="asst-suggestion" onClick={() => send(q)}>
                      {q}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <>
              <MessageList
                messages={view?.messages ?? []}
                actions={view?.actions ?? []}
                run={run}
                cards={{
                  actionErrors: s.actionErrors,
                  onResolve: (a, run, always) => void store.resolveAction(a, run, undefined, always),
                  ...(profiles
                    ? {
                        // Create only when the card said new: a profile saved meanwhile is not overwritten.
                        onSaveProfile: (a, p) => p.profile && void store.resolveAction(a, true, () => profiles.save(a.machineId, p.profile!, !p.replace)),
                        onEditProfile: (a, p) => p.profile && profiles.edit(a.machineId, p.profile, p.replace),
                      }
                    : {}),
                }}
                onOpenLink={onOpenLink}
                onOpenUrl={onOpenUrl}
              />
              {error ? <TurnErrorState error={error} cli={cli} machine={remoteMachine} onRetry={() => store.retry(attach ? route.context : null)} onProviders={onProviders} /> : null}
            </>
          )}
        </div>
      )}

      <Composer
        inputRef={input}
        draft={s.draft}
        running={running}
        canStop={Boolean(run)}
        disabled={!s.connected}
        chip={attach ? route : null}
        onRemoveChip={() => setChipOff(route.key)}
        mentions={mentions}
        onSend={(t, extras) => {
          setMode("chat");
          return send(t, extras);
        }}
        onStop={() => store.stop()}
      />
    </aside>
  );
}

/**
 * The assistant's CLI on the connected daemon's machine and whether it can
 * run there: installed, not installed, not logged in (when a run said so).
 * machine names a remote daemon's machine; empty on the host.
 */
function CliPill({ cli, kinds, notLoggedIn, machine, onProviders }: { cli: string; kinds: AgentKind[] | null; notLoggedIn: boolean; machine: string; onProviders: () => void }) {
  const kind = kinds?.find((k) => k.id === cli);
  const state = !kind ? "" : !kind.installed ? "not installed" : notLoggedIn ? "not logged in" : "";
  const label = `${cliName(cli)}${state ? ` · ${state}` : ""}`;
  return (
    <button
      type="button"
      className={`tag asst-cli ${state ? "warn" : ""}`}
      title={`${kind?.installed ? `${kind.command} ${kind.version || "(version unknown)"}${machine ? ` on ${machine}` : ""} · open` : "Open"} Settings › Agents`}
      onClick={onProviders}
    >
      <KindIcon kind={cli || "claude-code"} size={12} />
      {label}
    </button>
  );
}

function HistoryList({
  threads,
  error,
  current,
  running,
  onRetry,
  onOpen,
  onDelete,
}: {
  threads: AssistantThread[] | null;
  error: string | null;
  current: string;
  running: (t: AssistantThread) => boolean;
  onRetry: () => void;
  onOpen: (t: AssistantThread) => void;
  onDelete: (t: AssistantThread) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  const shown = (threads ?? []).filter((t) => !q || t.title.toLowerCase().includes(q));
  return (
    <div className="asst-history">
      <SearchInput label="Search conversations" placeholder="Search by title" value={query} onChange={setQuery} className="asst-search" />
      {deleteError ? <ErrorState message={deleteError} /> : null}
      {threads === null ? (
        error ? (
          <ErrorState message={`Could not list conversations: ${error}`} onRetry={onRetry} />
        ) : (
          <LoadingState />
        )
      ) : threads.length === 0 ? (
        <EmptyState title="No conversations yet">Ask something below; conversations are kept until you delete them.</EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState>No conversation title matches “{query.trim()}”.</EmptyState>
      ) : (
        <ul className="asst-threads" aria-label="Conversations">
          {shown.map((t) => (
            <li key={t.id} className={t.id === current ? "current" : ""}>
              {confirm === t.id ? (
                <div className="confirm slim asst-confirm" role="alertdialog" aria-label="Confirm delete">
                  <p>Delete “{t.title}”? This cannot be undone.</p>
                  <div className="row">
                    <button
                      type="button"
                      className="btn danger small-btn"
                      autoFocus
                      onClick={() =>
                        onDelete(t).then(
                          () => setConfirm(null),
                          (e: unknown) => setDeleteError(`Could not delete: ${e instanceof Error ? e.message : String(e)}`),
                        )
                      }
                    >
                      Delete
                    </button>
                    <button type="button" className="btn small-btn" onClick={() => setConfirm(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="asst-thread">
                  <button type="button" className="asst-thread-open" aria-current={t.id === current ? "true" : undefined} onClick={() => onOpen(t)}>
                    <span className="ellipsis">{t.title || "Untitled"}</span>
                    <span className="asst-thread-meta">
                      {running(t) ? "running · " : ""}
                      {age(t.updatedAtUnixMs)} ago
                    </span>
                  </button>
                  <IconButton icon={Trash2} label={`Delete “${t.title}”`} onClick={() => setConfirm(t.id)} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Drag the panel's left edge, or focus it and use the arrow keys. */
function ResizeHandle({ width, onWidth }: { width: number; onWidth: (w: number) => void }) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  const [live, setLive] = useState(false);
  const down = (e: PointerEvent<HTMLDivElement>) => {
    drag.current = { x: e.clientX, w: width };
    setLive(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current) onWidth(drag.current.w + drag.current.x - e.clientX);
  };
  const up = () => {
    drag.current = null;
    setLive(false);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 30 : 10;
    const next = { ArrowLeft: width + step, ArrowRight: width - step, Home: ASSISTANT_MIN, End: ASSISTANT_MAX }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    onWidth(next);
  };
  return (
    <div
      className={`asst-resize ${live ? "dragging" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize assistant"
      aria-valuemin={ASSISTANT_MIN}
      aria-valuemax={ASSISTANT_MAX}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onKeyDown={key}
    />
  );
}

/**
 * The phone sheet covers the visual viewport, not the layout one: when the on-screen keyboard opens
 * (iOS Safari does not resize the layout viewport, it pans the visual one), the sheet shrinks to the
 * part above the keyboard so the composer stays in sight. The shell itself never scrolls for it.
 */
function useVisualViewport(ref: React.RefObject<HTMLElement | null>, active: boolean) {
  useLayoutEffect(() => {
    const el = ref.current;
    const vv = window.visualViewport;
    if (!active || !el || !vv) return;
    const sync = () => {
      el.style.setProperty("--vv-top", `${vv.offsetTop}px`);
      el.style.setProperty("--vv-h", `${vv.height}px`);
      // The keyboard covers the home indicator, so its safe-area inset is not paid above the keyboard.
      el.toggleAttribute("data-keyboard", window.innerHeight - vv.height > 80);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      el.style.removeProperty("--vv-top");
      el.style.removeProperty("--vv-h");
      el.removeAttribute("data-keyboard");
    };
  }, [ref, active]);
}
