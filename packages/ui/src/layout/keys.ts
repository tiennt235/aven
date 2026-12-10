import type { Dir } from "./tree.js";

/** A tab-group shortcut (DESIGN.md, Keyboard shortcuts; shortcuts.ts). */
export type GroupShortcut = { kind: "split"; side: "right" | "bottom" } | { kind: "focus"; dir: Dir } | { kind: "move"; dir: Dir };

const arrows: Record<string, Dir> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };

/**
 * Cmd/Ctrl+\ splits right and Cmd/Ctrl+Shift+\ splits down (the focused
 * group's tab in front moves into the new group); Cmd/Ctrl+Alt+arrows move
 * focus between groups and Cmd/Ctrl+Alt+Shift+arrows move the tab.
 * Ctrl+\ is SIGQUIT in a shell, so a focused terminal keeps it off macOS;
 * Up and Down stay with the code editor (Monaco adds cursors and copies
 * lines with them).
 */
export function groupShortcut(
  e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  mac: boolean,
  inTerminal: boolean,
  inEditor: boolean,
): GroupShortcut | null {
  const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod) return null;
  if (e.code === "Backslash" && !e.altKey) {
    if (inTerminal && !mac) return null;
    return { kind: "split", side: e.shiftKey ? "bottom" : "right" };
  }
  const dir = arrows[e.key];
  if (!dir || !e.altKey) return null;
  if (inEditor && (dir === "up" || dir === "down")) return null;
  return e.shiftKey ? { kind: "move", dir } : { kind: "focus", dir };
}
