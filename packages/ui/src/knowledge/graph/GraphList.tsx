import { useRef, type KeyboardEvent } from "react";
import type { Graph, GraphNode } from "./model.js";

/**
 * The graph's notes as a list: the keyboard and screen-reader view of the
 * same data, with the canvas's search and filters. Up/Down, Home/End move
 * between notes; Enter or Space selects one.
 */
export function GraphList({
  graph,
  matches,
  query,
  selected,
  onSelect,
  incoming,
}: {
  graph: Graph;
  /** Search matches; with a query, only these are listed. */
  matches: Set<string>;
  query: string;
  selected: string | null;
  onSelect: (id: string) => void;
  /** Links in per note path (over the whole vault). */
  incoming: Map<string, string[]>;
}) {
  const list = useRef<HTMLUListElement>(null);
  const notes = graph.nodes
    .filter((n): n is GraphNode & { note: NonNullable<GraphNode["note"]> } => n.kind === "note" && !!n.note && (!query.trim() || matches.has(n.id)))
    .sort((a, b) => a.label.localeCompare(b.label));

  const keys = (e: KeyboardEvent<HTMLUListElement>) => {
    const items = [...(list.current?.querySelectorAll<HTMLButtonElement>("button.kg-row") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const to =
      e.key === "ArrowDown" ? Math.min(i + 1, items.length - 1) : e.key === "ArrowUp" ? Math.max(i - 1, 0) : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : -2;
    if (to === -2 || !items.length) return;
    e.preventDefault();
    items[to]?.focus();
  };

  if (!notes.length) return <p className="quiet kg-list-empty">{query.trim() ? `No notes match “${query.trim()}”.` : "No notes match these filters."}</p>;

  // Roving focus: the selected row (else the first) is the one Tab stop.
  const stop = notes.some((x) => x.id === selected) ? selected : notes[0]!.id;
  return (
    <ul ref={list} className="kg-list" aria-label={`Notes, ${notes.length}`} onKeyDown={keys}>
      {notes.map((n) => {
        const out = n.note.links.length;
        const into = incoming.get(n.note.path)?.length ?? 0;
        const isSel = n.id === selected;
        return (
          <li key={n.id}>
            <button
              type="button"
              className={`kg-row${isSel ? " selected" : ""}`}
              aria-current={isSel ? "true" : undefined}
              aria-label={[n.label, n.note.path, ...n.note.tags.map((t) => `#${t}`), `${out} out, ${into} in`].join(", ")}
              tabIndex={n.id === stop ? 0 : -1}
              onClick={() => onSelect(n.id)}
            >
              <span className="kg-row-title">{n.label}</span>
              <span className="kg-row-path mono">{n.note.path}</span>
              <span className="kg-row-meta">
                {n.note.tags.slice(0, 3).map((t) => (
                  <span key={t} className="tag">
                    #{t}
                  </span>
                ))}
                <span className="kg-row-count">
                  {out} out · {into} in
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
