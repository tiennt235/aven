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
