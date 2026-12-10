import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ICON } from "../icons.js";
import { KindIcon } from "../kinds/kindIcons.js";
import { Dialog } from "../primitives/Dialog.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import { EmptyState } from "../primitives/States.js";
import { SearchInput } from "../primitives/SearchInput.js";
import { loadRecent, pushRecent, search, type PaletteItem } from "./items.js";
import { fuzzyMatch } from "./match.js";
import "./palette.css";

/**
 * Cmd/Ctrl+K: search pages, projects, worktrees, agents, sessions and
 * actions on every machine. Focus stays in the field; Up/Down move the
 * active result (Home/End jump when the field is empty), Enter runs it,
 * Escape closes and focus goes back where it was. Disabled results say why.
 */
export function CommandPalette({ items, onClose, onAsk }: { items: PaletteItem[]; onClose: () => void; /** "Ask Aven" with the typed text, last. */ onAsk?: (text: string) => void }) {
  const [query, setQuery] = useState("");
  const [recent] = useState(loadRecent);
  const sections = useMemo(() => {
    const found = search(items, query, recent);
    const q = query.trim();
    if (!onAsk || !q) return found;
    return [...found, { group: "Ask Aven" as const, items: [{ id: "ask", group: "Actions" as const, label: `Ask Aven: ${q}`, run: () => onAsk(q) }] }];
  }, [items, query, recent, onAsk]);
  const flat = sections.flatMap((s) => s.items);
  const [active, setActive] = useState(0);
  const at = Math.min(active, Math.max(0, flat.length - 1));
  const listId = useId();
  const optionId = (i: number) => `${listId}-opt-${i}`;
  const list = useRef<HTMLDivElement>(null);

  const move = (i: number) => {
    setActive(i);
    list.current?.querySelector(`#${CSS.escape(optionId(i))}`)?.scrollIntoView?.({ block: "nearest" });
  };

  const run = (item: PaletteItem | undefined) => {
    if (!item || item.reason) return;
    pushRecent(item.id);
    onClose();
    // After the palette has closed and given focus back, so a dialog the item opens takes it from there.
    setTimeout(item.run, 0);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const n = flat.length;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return onClose();
    }
    if (n === 0) return;
    if (e.key === "ArrowDown") move((at + 1) % n);
    else if (e.key === "ArrowUp") move((at - 1 + n) % n);
    else if ((e.key === "Home" || e.key === "End") && !query) move(e.key === "Home" ? 0 : n - 1);
    else if (e.key === "Enter") run(flat[at]);
    else return;
    e.preventDefault();
  };

  let i = -1;
  return (
    <Dialog title="Command palette" onClose={onClose} className="palette">
      <SearchInput
        label="Search Aven"
        placeholder="Go to a worktree, agent or page, or run an action"
        value={query}
        onChange={(v) => {
          setQuery(v);
          setActive(0);
        }}
        clearOnEscape={false}
        onKeyDown={onKeyDown}
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={flat.length ? optionId(at) : undefined}
        autoFocus
        className="palette-search"
      />
      <div ref={list} id={listId} role="listbox" aria-label="Results" className="palette-list">
        {sections.every((s) => s.group === "Ask Aven") ? (
          <EmptyState title={`Nothing matches “${query.trim()}”`} className="palette-empty">
            Try fewer letters, or initials: “nw” finds New worktree.
          </EmptyState>
        ) : null}
        {sections.map((s) => (
          <div key={s.group} role="group" aria-label={s.group} className="palette-group">
            <div className="palette-group-label" aria-hidden>
              {s.group}
            </div>
            {s.items.map((item) => {
              const idx = ++i;
              return (
                <div
                  key={`${s.group}:${item.id}`}
                  id={optionId(idx)}
                  role="option"
                  aria-selected={idx === at}
                  aria-disabled={item.reason ? true : undefined}
                  className={`palette-item ${idx === at ? "active" : ""} ${item.reason ? "disabled" : ""}`}
                  onMouseMove={() => idx !== at && setActive(idx)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => run(item)}
                >
                  {item.agent ? (
                    <span className="palette-marks" aria-hidden>
                      <StatusMark status={item.agent.status} small decorative />
                      <KindIcon kind={item.agent.kind} size={ICON.sm} />
                    </span>
                  ) : null}
                  <span className="palette-label ellipsis">
                    <Highlight text={item.label} query={query} />
                  </span>
                  <span className="palette-hint ellipsis">{item.reason ?? item.hint ?? ""}</span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </Dialog>
  );
}

/** The label with the characters the query matched in bold; matches on a keyword (branch, path) leave it plain. */
function Highlight({ text, query }: { text: string; query: string }) {
  const hits = new Set(fuzzyMatch(query, text)?.indices ?? []);
  if (hits.size === 0) return <>{text}</>;
  const parts: { s: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = hits.has(i);
    const last = parts.at(-1);
    if (last && last.hit === hit) last.s += text[i];
    else parts.push({ s: text[i]!, hit });
  }
  return (
    <>
      {parts.map((p, i) =>
        p.hit ? (
          <b key={i} className="palette-hit">
            {p.s}
          </b>
        ) : (
          <span key={i}>{p.s}</span>
        ),
      )}
    </>
  );
}
