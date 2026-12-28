import { useId, useState, type FormEvent, type ReactNode } from "react";
import { BoardItemKind, BoardPriority, type BoardItem } from "@aven/protocol";
import { Dialog } from "../primitives/Dialog.js";
import type { Store } from "../store.js";
import { useAction } from "../useAction.js";
import { DONE, kinds, priorities, priorityLabel, type Column } from "./model.js";

/** Add an item to a board, or edit one. Priority and column of an existing item change on its card. */
export function ItemDialog({
  item,
  board,
  projectId,
  columns,
  column,
  store,
  blocking,
  onClose,
}: {
  item: BoardItem | undefined;
  /** Who waits for item, as its card says it. */
  blocking: string;
  /** "aven board" */
  board: string;
  projectId: string;
  columns: Column[];
  /** The column a new item starts in. */
  column: string;
  store: Store;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(item?.title ?? "");
  const [body, setBody] = useState(item?.body ?? "");
  const [kind, setKind] = useState(item?.kind ?? BoardItemKind.ACTION);
  const [priority, setPriority] = useState(BoardPriority.P2);
  const [columnId, setColumnId] = useState(column);
  const [blocks, setBlocks] = useState(blocking);
  const { busy, error, run } = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    const words = { title: title.trim(), body: body.trim(), kind };
    const saved = await run(() =>
      store.boardItem((c) =>
        item
          ? c.updateBoardItem({ itemId: item.id, ...words, ...(blocks.trim() === blocking ? {} : { blocks: blocks.trim() }) })
          : c.addBoardItem({ projectId, ...words, priority, columnId, blocks: blocks.trim() }),
      ),
    );
    if (saved) onClose();
  };

  return (
    <Dialog title={item ? "Edit item" : `Add to ${board}`} onClose={onClose} className="board-dialog">
      <form onSubmit={(e) => void submit(e)}>
        <label className="field">
          What you have to do or decide
          <input className="input" data-autofocus maxLength={200} required value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="field">
          Details (optional)
          <textarea className="input" rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
        </label>
        <div className="board-fields">
          <label className="field">
            Kind
            <select className="input" value={kind} onChange={(e) => setKind(Number(e.target.value))}>
              {kinds.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>
          {item ? null : (
            <>
              <label className="field">
                Priority
                <select className="input" value={priority} onChange={(e) => setPriority(Number(e.target.value))}>
                  {priorities.map((p) => (
                    <option key={p} value={p}>
                      {priorityLabel(p)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Column
                <select className="input" value={columnId} onChange={(e) => setColumnId(e.target.value)}>
                  {columns
                    .filter((c) => c.key !== DONE)
                    .map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.name}
                      </option>
                    ))}
                </select>
              </label>
            </>
          )}
        </div>
        <label className="field">
          Who or what waits for it (optional)
          <input className="input" maxLength={80} value={blocks} onChange={(e) => setBlocks(e.target.value)} />
          <span className="muted small">With a name here it also shows under Needs you on Home.</span>
        </label>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="row board-dialog-actions">
          <button type="submit" className="btn primary" disabled={busy || !title.trim()}>
            {busy ? "Saving…" : item ? "Save" : "Add item"}
          </button>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** One question before something is lost; Cancel has focus. A failure stays in the dialog. */
export function ConfirmDialog({ title, confirm, children, onConfirm, onClose }: { title: string; confirm: string; children: ReactNode; onConfirm: () => Promise<unknown>; onClose: () => void }) {
  const text = useId();
  const { busy, error, run } = useAction();
  return (
    <Dialog title={title} onClose={onClose} className="board-dialog" alert describedBy={text}>
      <p id={text}>{children}</p>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="row board-dialog-actions">
        <button type="button" className="btn danger" disabled={busy} onClick={() => void run(async () => (await onConfirm(), true)).then((ok) => ok && onClose())}>
          {confirm}
        </button>
        <button type="button" className="btn ghost" data-autofocus onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}
