import { useLayoutEffect, useRef, type FocusEvent, type KeyboardEvent, type RefObject } from "react";

/** Elements that take keyboard focus, in DOM order, skipping disabled and hidden ones. */
const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
  "[contenteditable='true']",
].join(",");

export function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.closest("[hidden], [inert]"));
}

/** Moves focus among items with the arrow, Home and End keys; returns whether the key was handled. */
export function moveFocus(items: HTMLElement[], key: string, vertical: boolean): boolean {
  if (items.length === 0) return false;
  const i = items.indexOf(document.activeElement as HTMLElement);
  const [prev, next] = vertical ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
  let to: number;
  if (key === next) to = i < 0 ? 0 : (i + 1) % items.length;
  else if (key === prev) to = i < 0 ? items.length - 1 : (i - 1 + items.length) % items.length;
  else if (key === "Home") to = 0;
  else if (key === "End") to = items.length - 1;
  else return false;
  items[to]!.focus();
  return true;
}

/**
 * Roving tabindex over the items matching selector inside ref: one item is
 * in the Tab order (the last one focused, else the [aria-current] one, else
 * the first), the rest take focus by arrow keys. Items carry data-rk, a
 * stable key, so the choice survives re-renders. Spread the returned
 * onFocus on the container.
 */
export function useRoving(ref: RefObject<HTMLElement | null>, selector: string) {
  const current = useRef<string | null>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const items = [...root.querySelectorAll<HTMLElement>(selector)];
    const pick =
      items.find((i) => i.dataset.rk === current.current) ?? items.find((i) => i.matches("[aria-current]")) ?? items[0];
    for (const i of items) i.tabIndex = i === pick ? 0 : -1;
  });
  return {
    onFocus: (e: FocusEvent<HTMLElement>) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>(selector);
      if (!t || !e.currentTarget.contains(t)) return;
      current.current = t.dataset.rk ?? null;
      for (const i of e.currentTarget.querySelectorAll<HTMLElement>(selector)) i.tabIndex = i === t ? 0 : -1;
    },
  };
}

/** onKeyDown for a vertical list of items matching selector: Up, Down, Home, End. */
export function listKeys(e: KeyboardEvent<HTMLElement>, selector: string): void {
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>(selector)];
  if (moveFocus(items, e.key, true)) e.preventDefault();
}
