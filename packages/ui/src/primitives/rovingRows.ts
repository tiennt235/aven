import { useLayoutEffect, useRef, type FocusEvent, type KeyboardEvent } from "react";

const ROW = "[data-row]";
const CONTROLS = "button, a[href], input, select";

/** The active row and its controls are in the Tab order; other rows are not. */
function setActive(row: HTMLElement, active: boolean) {
  row.tabIndex = active ? 0 : -1;
  for (const c of row.querySelectorAll<HTMLElement>(CONTROLS)) c.tabIndex = active ? 0 : -1;
}

/**
 * Roving focus for the rows of a table or list: one row is in the Tab order,
 * ArrowUp/ArrowDown/Home/End move between rows, and Tab inside a row reaches
 * its buttons. Spread the result on the tbody (or list); mark rows with
 * data-row and tabIndex={-1}; only the active row's controls are tabbable. Enter on a row is the row's own handler.
 */
export function useRovingRows<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const current = useRef<string | null>(null);

  // After every render: exactly one row has tabIndex 0, the last one focused if it still exists.
  useLayoutEffect(() => {
    const rows = [...(ref.current?.querySelectorAll<HTMLElement>(ROW) ?? [])];
    const active = rows.find((r) => r.dataset.row === current.current) ?? rows[0];
    for (const r of rows) setActive(r, r === active);
  });

  const onFocus = (e: FocusEvent<T>) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(ROW);
    if (!row || !ref.current?.contains(row)) return;
    current.current = row.dataset.row ?? null;
    for (const r of ref.current.querySelectorAll<HTMLElement>(ROW)) setActive(r, r === row);
  };

  const onKeyDown = (e: KeyboardEvent<T>) => {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
    const target = e.target as HTMLElement;
    if (target.matches("input, select, textarea")) return;
    const rows = [...(ref.current?.querySelectorAll<HTMLElement>(ROW) ?? [])];
    if (rows.length === 0) return;
    const i = rows.findIndex((r) => r.contains(target));
    const to = { ArrowDown: Math.min(i + 1, rows.length - 1), ArrowUp: Math.max(i - 1, 0), Home: 0, End: rows.length - 1 }[e.key]!;
    e.preventDefault();
    rows[i < 0 ? 0 : to]!.focus();
  };

  return { ref, onFocus, onKeyDown };
}
