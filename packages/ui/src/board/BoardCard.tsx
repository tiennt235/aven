import { Check, ChevronDown, ChevronRight, Ellipsis, GripVertical, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { AgentStatus, BoardSourceKind, type BoardItem, type BoardPriority, type BoardSource } from "@aven/protocol";
import { Icon, ICON } from "../icons.js";
import { useOpenUrl } from "../openUrl.js";
import { IconButton } from "../primitives/IconButton.js";
import { ContextMenu, MenuItem, MenuLabel, MenuSeparator, menuPoint } from "../primitives/Menu.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import type { Store, StoreState } from "../store.js";
import { useAction } from "../useAction.js";
import { ItemIcon } from "./icons.js";
import {
  alsoAnswers,
  answersTo,
  blocksName,
  chatsFor,
  closedFacts,
  DONE,
  fromEvent,
  isOpen,
  kindLabel,
  listed,
  nameNow,
  priorities,
  priorityLabel,
  since,
  waitsOnUser,
  wantsAnswer,
  type Column,
} from "./model.js";

/** What the page around a card does for it. */
export interface CardActions {
  store: Store;
  state: StoreState;
  columns: Column[];
  now: number;
  /** Moves the item to a column key (Done closes it, any other opens it again) and says so. */
  move: (item: BoardItem, column: string) => Promise<unknown>;
  /** Closes the item as not needed, with an undo. */
  dismiss: (item: BoardItem) => Promise<unknown>;
  onEdit: (item: BoardItem) => void;
  onDelete: (item: BoardItem) => void;
  onOpenSession: (worktreeId: string, sessionId: string) => void;
}

type MenuPage = "root" | "priority" | "move" | "chat";
/** Long details fold to four lines. */
const LONG_BODY = 220;

/** One item: what waits, for whom, where it came from, and the way to settle it. */
export function BoardCard({
  item,
  actions,
  focused,
  narrow,
  dragging,
  onPress,
}: {
  item: BoardItem;
  actions: CardActions;
  /** Opened from Home: scroll here, ready to answer (a new number each time). */
  focused?: number | undefined;
  narrow: boolean;
  dragging: boolean;
  /** Starts a drag; unset where cards do not drag. */
  onPress?: ((e: ReactPointerEvent<HTMLElement>) => void) | undefined;
}) {
  const { store, state, now, columns } = actions;
  const connected = state.client !== null;
  const { busy, error, run } = useAction();
  const root = useRef<HTMLElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; page: MenuPage; from: HTMLElement | null } | null>(null);
  const [text, setText] = useState("");
  const [asked, setAsked] = useState(false);
  const [full, setFull] = useState(false);
  /** Just opened from Home: ringed until focus leaves the card. */
  const [found, setFound] = useState(false);
  const titleId = useId();
  const dismissId = useId();

  const open = isOpen(item);
  const waits = waitsOnUser(item);
  const to = open ? answersTo(state, item) : undefined;
  const also = open ? alsoAnswers(state, item, to?.agent) : [];
  const hears = listed([...(to ? [to.label] : []), ...also]);
  const event = fromEvent(item);
  // The box is there at once where someone is stuck on the answer; elsewhere (and on phones) Answer opens it.
  const answering = open && !event && (asked || (!narrow && waits && wantsAnswer(item)));
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (focused === undefined) return;
    setFound(true);
    if (open && item.answer === "" && wantsAnswer(item)) setAsked(true);
    root.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    requestAnimationFrame(() => (field.current ?? root.current)?.focus());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused]);

  const openMenu = (page: MenuPage, from: HTMLElement) => {
    if (menu) return setMenu(null);
    const r = from.getBoundingClientRect();
    // Under its button, or as low as the menu (at most MENU_H) still fits.
    setMenu({ x: page === "root" ? r.right - MENU_W : r.left, y: Math.min(r.bottom + 4, (globalThis.innerHeight || 768) - (narrow ? PHONE_MENU_H : MENU_H) - 8), page, from });
  };
  const closeMenu = (refocus = true) => {
    const from = menu?.from ?? more.current;
    setMenu(null);
    if (refocus) (from?.isConnected ? from : root.current)?.focus();
  };
  const act = (fn: () => Promise<unknown>) => {
    closeMenu();
    void run(fn);
  };
  const ask = () => {
    setAsked(true);
    requestAnimationFrame(() => field.current?.focus());
  };

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!text.trim() || busy) return;
    const done = await run(() => store.boardItem((c) => c.answerBoardItem(item.id, text.trim())));
    if (!done) return;
    setText("");
    setAsked(false);
  };
  const handOff = (agentId = "") => run(() => store.boardItem((c) => c.handOffBoardItem(item.id, agentId)));

  const answered = since(item.answeredAtUnixMs, now);
  const source = item.source;
  const sourceName = nameNow(state, source?.agentId, source?.label);
  const handedTo = nameNow(state, item.handedToAgentId, item.handedToLabel);
  const answerTo = nameNow(state, item.answerToAgentId, item.answerToLabel);
  const asker = source?.agentId ? state.agents.get(source.agentId) : undefined;
  const key = open ? (columns.some((c) => c.key === item.columnId) ? item.columnId : "") : DONE;
  const longBody = item.body.length > LONG_BODY || item.body.split("\n").length > 4;

  return (
    <article
      ref={root}
      tabIndex={-1}
      className={`board-card ${waits ? "waits" : ""} ${open ? "" : "closed"} ${item.dismissed ? "dismissed" : ""} ${dragging ? "dragging" : ""} ${onPress ? "draggable" : ""} ${found ? "found" : ""}`}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setFound(false)}
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      onPointerDown={(e) => {
        // Controls keep their clicks, the details their text selection.
        if (!onPress || (e.target as HTMLElement).closest("button, a, textarea, .board-body, .board-facts-text")) return;
        onPress(e);
      }}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest("textarea")) return;
        e.preventDefault();
        const p = menuPoint(e);
        setMenu({ x: p.x, y: Math.min(p.y, (globalThis.innerHeight || 768) - (narrow ? PHONE_MENU_H : MENU_H) - 8), page: "root", from: more.current });
      }}
    >
      {onPress ? (
        <span className="board-grip" aria-hidden>
          <Icon icon={GripVertical} size={ICON.sm} />
        </span>
      ) : null}
      {waits ? (
        <p className="board-blocks">
          <StatusMark status={AgentStatus.NEEDS_INPUT} small decorative />
          <span>Blocks {blocksName(state, item)}</span>
        </p>
      ) : null}
      <h3 id={titleId}>
        {open ? <ItemIcon item={item} /> : <Icon icon={item.dismissed ? X : Check} size={ICON.sm} />}
        <span>{item.title}</span>
      </h3>
      {open && item.body ? (
        <div className="board-body">
          <p className={longBody && !full ? "folded" : undefined}>{item.body}</p>
          {longBody ? (
            <button type="button" className="link small-link" aria-expanded={full} onClick={() => setFull(!full)}>
              {full ? "Show less" : "Show more"}
            </button>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <div className="board-meta">
          <span>{event ? "From GitHub" : kindLabel(item.kind)}</span>
          <button
            type="button"
            className="board-priority"
            aria-haspopup="menu"
            aria-label={`Priority ${priorityLabel(item.priority)}${item.prioritySetByUser ? "" : `, suggested by ${source?.agentId ? sourceName || "an agent" : "Aven"}`}. Change`}
            disabled={!connected || busy}
            onClick={(e) => openMenu("priority", e.currentTarget)}
          >
            {priorityLabel(item.priority)}
            <Icon icon={ChevronDown} size={10} />
          </button>
          <span>{since(item.createdAtUnixMs, now)}</span>
          <Source source={source} name={sourceName} open={asker ? () => actions.onOpenSession(asker.worktreeId, asker.sessionId) : undefined} />
          {item.merged.map((m) => {
            const a = m.source?.agentId ? state.agents.get(m.source.agentId) : undefined;
            return (
              <Source
                key={m.itemId}
                source={m.source}
                name={nameNow(state, m.source?.agentId, m.source?.label)}
                title={`Merged: ${m.title}`}
                open={a ? () => actions.onOpenSession(a.worktreeId, a.sessionId) : undefined}
              />
            );
          })}
          {event ? <span>{source?.kind === BoardSourceKind.CI_RUN ? "closes when checks pass" : "closes when merged"}</span> : null}
        </div>
      ) : (
        <p className="board-meta board-facts-text">{closedFacts(item, now).join(" · ")}</p>
      )}
      {open && item.handedToAgentId ? (
        <p className="board-meta board-info">
          Handed to {handedTo || "a new worker"}
          <OpenChat state={state} agentId={item.handedToAgentId} label={handedTo} onOpen={actions.onOpenSession} />
        </p>
      ) : null}
      {open && item.answer ? (
        <div className="board-answered">
          <p className="board-body">“{item.answer}”</p>
          <p className="board-meta board-info">
            {item.answerSent
              ? `Answered ${answered === "now" ? "just now" : `${answered} ago`} · waiting for ${answerTo} to close it`
              : `Answer waits: ${answerTo} gets it once its chat is free`}
          </p>
        </div>
      ) : null}
      {answering ? (
        <form className="board-answer" onSubmit={(e) => void send(e)}>
          <label>
            {to ? `Answer, sent to ${hears}` : also.length ? `Answer, sent to ${hears}, closes the item` : "Answer, closes the item"}
            <textarea
              ref={field}
              className="input"
              rows={2}
              value={text}
              disabled={busy}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) return void send();
                if (e.key === "Escape" && asked && !text) {
                  e.stopPropagation();
                  setAsked(false);
                  root.current?.focus();
                }
              }}
            />
          </label>
          <div className="board-buttons">
            <button type="submit" className="btn primary" disabled={!connected || busy || !text.trim()}>
              {busy ? "Sending…" : "Send answer"}
            </button>
            {to ? (
              <button type="button" className="btn" onClick={() => actions.onOpenSession(to.agent.worktreeId, to.agent.sessionId)}>
                Open chat
              </button>
            ) : null}
          </div>
        </form>
      ) : open && !item.answer && !item.handedToAgentId && !event ? (
        <div className="board-buttons">
          {wantsAnswer(item) ? (
            <button type="button" className="btn" disabled={!connected} onClick={ask}>
              Answer
            </button>
          ) : kindLabel(item.kind) === "Follow-up" ? (
            <>
              {item.projectId ? (
                <button type="button" className="btn" disabled={!connected || busy} onClick={() => void handOff()}>
                  {busy ? "Starting…" : "Start worker"}
                </button>
              ) : null}
              <button type="button" className="btn board-chat-btn" aria-haspopup="menu" disabled={!connected || busy} onClick={(e) => openMenu("chat", e.currentTarget)}>
                Send to chat…
              </button>
            </>
          ) : (
            <button type="button" className="btn" disabled={!connected || busy} onClick={() => void run(() => actions.move(item, DONE))}>
              Mark done
            </button>
          )}
        </div>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {open && !narrow ? (
        <IconButton
          id={dismissId}
          icon={X}
          iconSize={ICON.sm}
          label="Dismiss"
          className="board-dismiss"
          aria-labelledby={`${dismissId} ${titleId}`}
          disabled={!connected || busy}
          onClick={() => void run(() => actions.dismiss(item))}
        />
      ) : null}
      <IconButton
        ref={more}
        icon={Ellipsis}
        iconSize={ICON.sm}
        label="More"
        className="board-more"
        aria-describedby={titleId}
        aria-haspopup="menu"
        aria-expanded={menu?.page === "root"}
        onClick={(e) => openMenu("root", e.currentTarget)}
      />
      {menu ? (
        <ContextMenu
          key={menu.page}
          x={menu.x}
          y={menu.y}
          label={menuNames[menu.page]}
          className="board-menu"
          onClose={closeMenu}
          ignoreOutside=".board-more, .board-priority, .board-chat-btn"
        >
          {menu.page === "root" ? (
            <>
              {open ? (
                <>
                  <MenuItem disabled={!connected} aria-haspopup="menu" onClick={() => setMenu({ ...menu, page: "priority" })}>
                    Priority <span className="board-menu-hint">{priorityLabel(item.priority)} <Icon icon={ChevronRight} size={ICON.sm} /></span>
                  </MenuItem>
                  <MenuItem disabled={!connected} aria-haspopup="menu" onClick={() => setMenu({ ...menu, page: "move" })}>
                    Move to <span className="board-menu-hint"><Icon icon={ChevronRight} size={ICON.sm} /></span>
                  </MenuItem>
                  <MenuItem
                    disabled={!connected || !item.projectId}
                    title={item.projectId ? "Starts Claude Code in a new worktree with this item as its task" : "It belongs to no project, so there is no repository to start a worker in"}
                    onClick={() => (closeMenu(), void handOff())}
                  >
                    Hand off to a new worker
                  </MenuItem>
                  <MenuItem disabled={!connected} aria-haspopup="menu" onClick={() => setMenu({ ...menu, page: "chat" })}>
                    Send to a chat <span className="board-menu-hint"><Icon icon={ChevronRight} size={ICON.sm} /></span>
                  </MenuItem>
                  {event ? null : (
                    <MenuItem disabled={!connected} onClick={() => (closeMenu(false), ask())}>
                      {item.answer ? "Answer again" : "Answer"}
                    </MenuItem>
                  )}
                  <MenuItem disabled={!connected} onClick={() => (closeMenu(), actions.onEdit(item))}>
                    Edit…
                  </MenuItem>
                  <MenuItem disabled={!connected} onClick={() => act(() => actions.move(item, DONE))}>
                    Mark done
                  </MenuItem>
                  <MenuItem disabled={!connected} title="Not needed. An agent waiting for it is told to decide itself" onClick={() => act(() => actions.dismiss(item))}>
                    Dismiss
                  </MenuItem>
                </>
              ) : (
                <MenuItem disabled={!connected} onClick={() => act(() => actions.move(item, item.columnId))}>
                  {item.mergedInto ? "Undo merge" : "Reopen"}
                </MenuItem>
              )}
              <MenuSeparator />
              <MenuItem className="danger" disabled={!connected} onClick={() => (closeMenu(), actions.onDelete(item))}>
                Delete…
              </MenuItem>
            </>
          ) : menu.page === "priority" ? (
            <>
              <MenuLabel>Priority</MenuLabel>
              {priorities.map((p: BoardPriority) => (
                <MenuItem key={p} role="menuitemradio" aria-checked={p === item.priority} onClick={() => act(() => store.boardItem((c) => c.updateBoardItem({ itemId: item.id, priority: p })))}>
                  {priorityLabel(p)}
                </MenuItem>
              ))}
            </>
          ) : menu.page === "move" ? (
            <>
              <MenuLabel>Move to</MenuLabel>
              {columns.map((c) => (
                <MenuItem key={c.key} role="menuitemradio" aria-checked={c.key === key} disabled={c.key === key} onClick={() => act(() => actions.move(item, c.key))}>
                  <span className="ellipsis">{c.name}</span>
                </MenuItem>
              ))}
            </>
          ) : (
            <>
              <MenuLabel>Send to</MenuLabel>
              {chatsFor(state, item.projectId).map(({ agent, name, where }) => (
                <MenuItem key={agent.id} onClick={() => (closeMenu(), void handOff(agent.id))}>
                  <span className="board-menu-chat">
                    <span className="ellipsis">{name}</span>
                    <span className="muted small ellipsis">{where}</span>
                  </span>
                </MenuItem>
              ))}
              {chatsFor(state, item.projectId).length === 0 ? <MenuItem disabled>No agent is running</MenuItem> : null}
            </>
          )}
        </ContextMenu>
      ) : null}
    </article>
  );
}

const MENU_W = 220;
/** As .board-menu's max-height, wide and on phones. */
const MENU_H = 296;
const PHONE_MENU_H = 392;
const menuNames: Record<MenuPage, string> = { root: "Item actions", priority: "Priority", move: "Move to", chat: "Send to a chat" };

/** Where an item came from: the asking agent's chat, or the pull request. */
export function Source({ source: s, name, title, open }: { source: BoardSource | undefined; name: string; title?: string; open: (() => void) | undefined }) {
  const openUrl = useOpenUrl();
  if (!s || s.kind === BoardSourceKind.MANUAL) return <span>added by you</span>;
  const chat = s.kind === BoardSourceKind.AGENT_CHAT;
  const label = chat ? `chat · ${name || "an agent"}` : s.label;
  const go = chat ? open : s.url ? () => openUrl(s.url) : undefined;
  if (!label) return null;
  return go ? (
    <button type="button" className="link small-link ellipsis" title={title} onClick={go}>
      {label}
    </button>
  ) : (
    <span className="ellipsis" title={[title, chat ? "That chat has ended" : ""].filter(Boolean).join(" · ") || undefined}>
      {label}
    </span>
  );
}

function OpenChat({ state, agentId, label, onOpen }: { state: StoreState; agentId: string; label: string; onOpen: CardActions["onOpenSession"] }) {
  const a = state.agents.get(agentId);
  return a ? (
    <button type="button" className="link small-link" aria-label={`Open ${label || "the worker"}'s chat`} onClick={() => onOpen(a.worktreeId, a.sessionId)}>
      Open chat
    </button>
  ) : null;
}
