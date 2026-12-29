import { Ellipsis, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { BoardItem } from "@aven/protocol";
import { describeError } from "../errors.js";
import { Icon, ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { ContextMenu, MenuItem } from "../primitives/Menu.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import { tablistKeys } from "../primitives/Tabs.js";
import type { Store, StoreState } from "../store.js";
import type { Toast } from "../Toasts.js";
import { useTreeDrag } from "../treeDrag.js";
import { useAction } from "../useAction.js";
import { useActivityClock } from "../worktreeActivity.js";
import { BoardCard, type CardActions } from "./BoardCard.js";
import { ConfirmDialog, ItemDialog } from "./dialogs.js";
import { DuplicateGroup } from "./DuplicateGroup.js";
import { SwipeToDismiss } from "./SwipeToDismiss.js";
import { blocksName, boardColumns, boardName, DONE, INBOX, isOpen, sameAs, type Column } from "./model.js";
import "./board.css";

/** How many more closed items one "Show more" loads; the daemon answers with at most 500. */
const HISTORY_STEP = 50;
const HISTORY_MAX = 500;

type Asking = { kind: "add" } | { kind: "edit"; item: BoardItem } | { kind: "delete"; item: BoardItem } | { kind: "remove-column"; column: Column } | { kind: "clear" };

/**
 * A project's board: what only the user can decide, answer or do, in columns the user names between Inbox and
 * Done (docs/board.md; DESIGN.md, "Board"). Wide, the columns stand side by side, each its own scroller, and
 * cards drag between them; on a phone they are tabs. projectId "" is the board of items with no project.
 */
export function BoardPage({
  store,
  state,
  projectId,
  focus,
  narrow,
  onOpenSession,
  onToast,
}: {
  store: Store;
  state: StoreState;
  projectId: string;
  /** The item to bring into view, ready to answer. */
  focus?: { itemId: string; seq: number } | undefined;
  narrow: boolean;
  onOpenSession: (worktreeId: string, sessionId: string) => void;
  onToast: (t: Omit<Toast, "id">) => void;
}) {
  const now = useActivityClock();
  const connected = state.client !== null;
  const columns = useMemo(() => boardColumns(state, projectId), [state, projectId]);
  const open = columns.reduce((n, c) => (c.key === DONE ? n : n + c.count), 0);
  const [asking, setAsking] = useState<Asking | null>(null);
  /** The column whose name is being typed; "new" for Add column. */
  const [naming, setNaming] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const [tab, setTab] = useState(INBOX);
  const { busy, error, run } = useAction();
  const scroller = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = columns.some((c) => c.key === tab) ? tab : INBOX;

  // Opened from Home: on a phone, the item's own column.
  const target = focus ? state.boardItems.get(focus.itemId) : undefined;
  useEffect(() => {
    if (target) setTab(isOpen(target) ? (sameAs(state, target) ?? target).columnId : DONE);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.seq]);

  const move = async (item: BoardItem, column: string) => {
    await store.boardItem((c) => (column === DONE ? c.closeBoardItem(item.id) : c.updateBoardItem({ itemId: item.id, columnId: column })));
    setSaid(`Moved ${item.title} to ${columns.find((c) => c.key === column)?.name ?? "Inbox"}.`);
  };

  const dismiss = async (item: BoardItem) => {
    // The card goes: a keyboard on it moves on to the next one.
    const slot = document.activeElement?.closest(".board-cards > *");
    const next = slot?.nextElementSibling ?? slot?.previousElementSibling;
    const closed = await store.boardItem((c) => c.dismissBoardItem(item.id));
    if (slot)
      requestAnimationFrame(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        const card = next?.matches("article, [role=group]") ? next : next?.querySelector("article");
        ((card?.isConnected ? card : heading.current) as HTMLElement | null)?.focus();
      });
    if (!closed.dismissed) return true; // closed by its agent just before
    onToast({
      text: "Dismissed",
      action: {
        label: "Undo",
        run: () => void store.boardItem((c) => c.updateBoardItem({ itemId: item.id, columnId: item.columnId })).catch((e: unknown) => onToast({ text: `Could not undo: ${describeError(e)}`, bad: true })),
      },
    });
    return true;
  };

  const merge = async (first: BoardItem, others: BoardItem[]) => {
    for (const o of others) await store.boardItem((c) => c.mergeBoardItem(o.id));
    onToast({
      text: `Merged into “${first.title}”`,
      action: {
        label: "Undo",
        run: () =>
          void (async () => {
            for (const o of others) await store.boardItem((c) => c.updateBoardItem({ itemId: o.id, columnId: o.columnId }));
          })().catch((e: unknown) => onToast({ text: `Could not undo the merge: ${describeError(e)}`, bad: true })),
      },
    });
  };

  const { drag, press } = useTreeDrag<{ item: BoardItem; label: string; from: string }, string>({
    list: scroller,
    axis: "x",
    resolve: ({ from }, x, y) => {
      for (const el of scroller.current?.querySelectorAll<HTMLElement>("[data-column]") ?? []) {
        const r = el.getBoundingClientRect();
        if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) return el.dataset.column === from ? null : el.dataset.column!;
      }
      return null;
    },
    commit: ({ item }, column) => void run(() => move(item, column)),
  });

  const actions: CardActions = {
    store,
    state,
    columns,
    now,
    move,
    dismiss,
    onEdit: (item) => setAsking({ kind: "edit", item }),
    onDelete: (item) => setAsking({ kind: "delete", item }),
    onOpenSession,
  };

  const saveColumn = async (name: string, columnId = "") => {
    const board = await run(() => store.board((c) => c.saveBoardColumn(projectId, name, columnId)));
    if (!board) return;
    setNaming(null);
    if (!columnId) setTab(board.columns.at(-1)?.id ?? INBOX);
  };
  const removeColumn = (c: Column) => (c.count > 0 ? setAsking({ kind: "remove-column", column: c }) : void run(() => store.board((cl) => cl.removeBoardColumn(c.key))));

  if (!state.hasBoards) {
    return (
      <div className="board-page">
        {state.errors.board ? (
          <ErrorState message={`Could not load the board: ${state.errors.board}`} />
        ) : state.listed.has("board") ? (
          <EmptyState title="No board on this machine yet">Its Aven daemon is older than boards. Update it from Machines.</EmptyState>
        ) : (
          <LoadingState label="Loading the board…" />
        )}
      </div>
    );
  }

  const renderColumn = (c: Column) => {
    const custom = c.key !== INBOX && c.key !== DONE;
    return (
      <section
        key={c.key}
        data-column={c.key}
        className={`board-col ${c.key === DONE ? "done" : ""} ${drag?.drop === c.key ? "drop" : ""}`}
        aria-label={`${c.name}, ${c.count} ${c.count === 1 ? "item" : "items"}`}
        {...(narrow ? { role: "tabpanel", id: "board-panel", "aria-labelledby": `board-tab-${c.key || "inbox"}` } : {})}
      >
        {naming === c.key ? (
          <ColumnNameForm initial={c.name} busy={busy} onSave={(name) => (name === c.name ? setNaming(null) : void saveColumn(name, c.key))} onCancel={() => setNaming(null)} />
        ) : narrow && !custom && (c.key !== DONE || c.count === 0) ? null : (
          <div className="board-col-head">
            {narrow ? null : (
              <h2>
                <span className="ellipsis" title={c.name}>
                  {c.name}
                </span>{" "}
                <span className="board-count">{c.count}</span>
              </h2>
            )}
            {custom ? <ColumnMenu name={c.name} disabled={!connected || busy} onRename={() => setNaming(c.key)} onRemove={() => removeColumn(c)} /> : null}
            {c.key === DONE && c.count > 0 ? (
              <button type="button" className="btn ghost" disabled={!connected || busy} onClick={() => setAsking({ kind: "clear" })}>
                Clear history…
              </button>
            ) : null}
          </div>
        )}
        <div className="board-cards">
          {c.items.map((item) => {
            if (sameAs(state, item)) return null; // in its first item's group
            const same = c.items.filter((i) => sameAs(state, i) === item);
            if (same.length > 0) {
              const group = [item, ...same];
              return <DuplicateGroup key={item.id} items={group} actions={actions} focused={group.some((i) => i.id === focus?.itemId) ? focus?.seq : undefined} onMerge={merge} />;
            }
            const card = (
              <BoardCard
                key={item.id}
                item={item}
                actions={actions}
                focused={focus?.itemId === item.id ? focus.seq : undefined}
                narrow={narrow}
                dragging={drag?.item.item.id === item.id}
                onPress={narrow || !connected ? undefined : press({ item, label: item.title, from: c.key })}
              />
            );
            return narrow && isOpen(item) ? (
              <SwipeToDismiss key={item.id} title={item.title} disabled={!connected} onDismiss={async () => (await run(() => dismiss(item))) ?? false}>
                {card}
              </SwipeToDismiss>
            ) : (
              card
            );
          })}
          {c.count > 0 ? null : c.key === INBOX && open === 0 ? (
            <p className="board-help">Things only you can do or decide land here: questions from your chats, PRs waiting for your review, and items you add.</p>
          ) : c.key === DONE ? (
            <p className="board-help">Finished items and what was decided.</p>
          ) : (
            <p className="board-help">Nothing here.</p>
          )}
          {c.key === DONE && c.count > c.items.length && c.items.length < HISTORY_MAX ? (
            <button
              type="button"
              className="btn ghost board-show-more"
              disabled={!connected || busy}
              onClick={() => void run(() => store.loadBoardHistory(projectId, Math.min(HISTORY_MAX, c.items.length + HISTORY_STEP)))}
            >
              Show {Math.min(HISTORY_STEP, c.count - c.items.length)} more
            </button>
          ) : null}
        </div>
      </section>
    );
  };

  const addForm = <ColumnNameForm initial="" busy={busy} onSave={(name) => void saveColumn(name)} onCancel={() => setNaming(null)} />;
  const project = projectId ? (state.projects.get(projectId)?.name ?? "project") : "no project";

  return (
    <div className={`board-page ${drag ? "dragging" : ""}`}>
      <header className="board-head">
        <h1 ref={heading} tabIndex={-1}>
          Board
        </h1>
        <p className="muted">
          {project} · {open === 0 ? "nothing waits on you" : `${open} open, only you can do these`}
        </p>
        {narrow ? (
          <IconButton icon={Plus} label="Add item" className="board-add" disabled={!connected} onClick={() => setAsking({ kind: "add" })} />
        ) : (
          <>
            <button type="button" className="btn" disabled={!connected} onClick={() => setNaming("new")}>
              Add column
            </button>
            <button type="button" className="btn primary" disabled={!connected} onClick={() => setAsking({ kind: "add" })}>
              Add item
            </button>
          </>
        )}
      </header>
      {error ? (
        <p className="form-error board-error" role="alert">
          {error}
        </p>
      ) : null}
      <span className="sr-only" role="status">
        {said}
      </span>
      {narrow ? (
        <>
          <div className="board-tabs">
            <div role="tablist" aria-label="Columns" onKeyDown={tablistKeys}>
              {columns.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  role="tab"
                  id={`board-tab-${c.key || "inbox"}`}
                  aria-controls="board-panel"
                  aria-selected={c.key === shown}
                  tabIndex={c.key === shown ? 0 : -1}
                  onClick={(e) => (setTab(c.key), setNaming(null), e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" }))}
                >
                  {c.name} <span className="board-count">{c.count}</span>
                </button>
              ))}
            </div>
            <button type="button" aria-label="Add column" disabled={!connected} onClick={() => setNaming("new")}>
              <Icon icon={Plus} size={ICON.sm} /> Column
            </button>
          </div>
          {naming === "new" ? <div className="board-new-col">{addForm}</div> : null}
          {columns.filter((c) => c.key === shown).map(renderColumn)}
        </>
      ) : (
        <div className="board-cols" ref={scroller}>
          {columns.slice(0, -1).map(renderColumn)}
          {naming === "new" ? <section className="board-col" aria-label="New column">{addForm}</section> : null}
          {renderColumn(columns.at(-1)!)}
        </div>
      )}
      {drag ? (
        <div className="tab-ghost board-ghost" style={{ left: drag.x + 12, top: drag.y + 10 }} aria-hidden>
          {drag.item.label}
        </div>
      ) : null}
      {asking?.kind === "add" || asking?.kind === "edit" ? (
        <ItemDialog
          item={asking.kind === "edit" ? asking.item : undefined}
          board={boardName(state, projectId)}
          projectId={projectId}
          columns={columns}
          column={narrow && shown !== DONE ? shown : INBOX}
          store={store}
          blocking={asking.kind === "edit" ? blocksName(state, asking.item) : ""}
          onClose={() => setAsking(null)}
        />
      ) : asking?.kind === "delete" ? (
        <ConfirmDialog title="Delete this item?" confirm="Delete item" onConfirm={() => store.deleteBoardItem(asking.item.id)} onClose={() => setAsking(null)}>
          “{asking.item.title}” goes without a trace in Done. To keep what was decided, mark it done instead.
        </ConfirmDialog>
      ) : asking?.kind === "remove-column" ? (
        <ConfirmDialog
          title={`Remove column ${asking.column.name}?`}
          confirm="Remove column"
          onConfirm={() => store.board((c) => c.removeBoardColumn(asking.column.key))}
          onClose={() => setAsking(null)}
        >
          {asking.column.count === 1 ? "Its item moves" : `Its ${asking.column.count} items move`} to Inbox.
        </ConfirmDialog>
      ) : asking?.kind === "clear" ? (
        <ConfirmDialog title="Clear this board's history?" confirm="Clear history" onConfirm={() => store.board((c) => c.clearBoardHistory(projectId))} onClose={() => setAsking(null)}>
          The {columns.at(-1)!.count === 1 ? "finished item" : `${columns.at(-1)!.count} finished items`} and what was decided are deleted for good. Open items stay.
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

/** A column's name being typed, in its heading's place: Enter saves, Escape cancels. */
function ColumnNameForm({ initial, busy, onSave, onCancel }: { initial: string; busy: boolean; onSave: (name: string) => void; onCancel: () => void }) {
  const [name, setName] = useState(initial);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  return (
    <form
      className="board-col-form"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (name.trim()) onSave(name.trim());
      }}
      onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), onCancel())}
    >
      <input ref={field} className="input" aria-label="Column name" placeholder="Column name" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
      <button type="submit" className="btn" disabled={busy || !name.trim()}>
        Save
      </button>
      <button type="button" className="btn ghost" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

function ColumnMenu({ name, disabled, onRename, onRemove }: { name: string; disabled: boolean; onRename: () => void; onRemove: () => void }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => (setAt(null), button.current?.focus());
  return (
    <>
      <IconButton
        ref={button}
        icon={Ellipsis}
        iconSize={ICON.sm}
        label={`Column ${name}`}
        className="board-col-more"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={at !== null}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setAt(at ? null : { x: r.right - 220, y: r.bottom + 4 });
        }}
      />
      {at ? (
        <ContextMenu x={at.x} y={at.y} label={`Column ${name}`} onClose={close} ignoreOutside=".board-col-more">
          <MenuItem onClick={() => (close(), onRename())}>Rename…</MenuItem>
          <MenuItem className="danger" onClick={() => (close(), onRemove())}>
            Remove column
          </MenuItem>
        </ContextMenu>
      ) : null}
    </>
  );
}
