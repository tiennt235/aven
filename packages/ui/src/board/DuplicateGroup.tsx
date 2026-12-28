import { useEffect, useId, useRef, useState } from "react";
import type { BoardItem } from "@aven/protocol";
import { useAction } from "../useAction.js";
import { Source, type CardActions } from "./BoardCard.js";
import { ItemIcon } from "./icons.js";
import { blocksName, nameNow, priorityLabel, since, waitsOnUser } from "./model.js";

/**
 * Items an agent marked as the same point, the first one leading. The user merges them (the first keeps its title
 * and gains the others' chats) or keeps them apart; until then they show in short, without their own buttons.
 */
export function DuplicateGroup({
  items,
  actions,
  focused,
  onMerge,
}: {
  items: BoardItem[];
  actions: CardActions;
  /** One of them was opened from Home (a new number each time). */
  focused?: number | undefined;
  onMerge: (first: BoardItem, others: BoardItem[]) => Promise<unknown>;
}) {
  const { store, state, now, onOpenSession } = actions;
  const { busy, error, run } = useAction();
  const root = useRef<HTMLDivElement>(null);
  const [found, setFound] = useState(false);
  const labelId = useId();
  const [first, ...others] = items;
  const disabled = state.client === null || busy;

  useEffect(() => {
    if (focused === undefined) return;
    setFound(true);
    root.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    requestAnimationFrame(() => root.current?.focus());
  }, [focused]);

  return (
    <div
      ref={root}
      role="group"
      tabIndex={-1}
      aria-labelledby={labelId}
      aria-busy={busy || undefined}
      className={`board-dupes ${found ? "found" : ""}`}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setFound(false)}
    >
      <p id={labelId}>These look like the same point</p>
      {items.map((item) => {
        const agentId = item.source?.agentId;
        const asker = agentId ? state.agents.get(agentId) : undefined;
        return (
          <article key={item.id} className="board-card short" aria-label={item.title}>
            <h3>
              <ItemIcon item={item} />
              <span>{item.title}</span>
            </h3>
            <div className="board-meta">
              {waitsOnUser(item) ? <span className="board-meta-blocks">Blocks {blocksName(state, item)}</span> : null}
              <span>{priorityLabel(item.priority)}</span>
              <span>{since(item.createdAtUnixMs, now)}</span>
              <Source source={item.source} name={nameNow(state, agentId, item.source?.label)} open={asker ? () => onOpenSession(asker.worktreeId, asker.sessionId) : undefined} />
            </div>
          </article>
        );
      })}
      <div className="board-buttons">
        <button type="button" className="btn" disabled={disabled} onClick={() => void run(() => onMerge(first!, others))}>
          Merge, keep first title
        </button>
        <button
          type="button"
          className="btn"
          disabled={disabled}
          onClick={() =>
            void run(async () => {
              for (const o of others) await store.boardItem((c) => c.updateBoardItem({ itemId: o.id, duplicateOf: "" }));
            })
          }
        >
          {others.length > 1 ? "Keep all" : "Keep both"}
        </button>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
