/**
 * Every keyboard shortcut the app handles, in one table: Settings lists it,
 * and DESIGN.md's "Keyboard shortcuts" table is this table as markdown
 * (shortcuts.test.ts keeps them the same). "Mod" is Cmd on macOS and Ctrl
 * elsewhere.
 */
export interface Shortcut {
  /** Alternatives, e.g. ["Alt+Up", "Alt+Down"]. */
  keys: string[];
  action: string;
  /** Where it does not apply, and why. */
  note?: string;
  group: ShortcutGroup;
}

export type ShortcutGroup = "Navigation" | "Panels and windows" | "Lists, menus and dialogs" | "Terminal and editor";
export const shortcutGroups: ShortcutGroup[] = ["Navigation", "Panels and windows", "Lists, menus and dialogs", "Terminal and editor"];

export const shortcuts: Shortcut[] = [
  { group: "Navigation", keys: ["Mod+1 … 4"], action: "Home, Projects, Agents, Knowledge." },
  {
    group: "Navigation",
    keys: ["Mod+K"],
    action: "Open or close the command palette.",
    note: "Not inside the code editor (Mod+K starts Monaco's chords there). On Linux and Windows a focused terminal keeps Ctrl+K (readline's kill-line); the sidebar's Search button opens it from there. On macOS Cmd+K always opens it: the terminal does not bind it.",
  },
  { group: "Navigation", keys: ["1 … 9"], action: "On Home: open the numbered Needs you item.", note: "Without modifiers, and not while typing." },
  {
    group: "Navigation",
    keys: ["Alt+Up", "Alt+Down"],
    action: "Previous or next worktree in sidebar order, wrapping; worktrees of collapsed projects are skipped.",
    note: "Not inside the code editor (it moves lines there).",
  },
  {
    group: "Navigation",
    keys: ["Alt+Shift+Up", "Alt+Shift+Down"],
    action: "On a focused project or worktree row of the sidebar: move it up or down among its siblings (Reordering).",
  },
  {
    group: "Navigation",
    keys: ["F6", "Shift+F6"],
    action: "Move focus to the next or previous region: sidebar, page or terminals, worktree details, assistant, status bar.",
    note: "From a focused terminal too: it keeps Tab and Shift+Tab for its programs, so F6 is the way out.",
  },
  {
    group: "Panels and windows",
    keys: ["Mod+B"],
    action: "Collapse or expand the sidebar (narrow: open or close the drawer).",
    note: "On Linux and Windows a focused terminal keeps Ctrl+B (readline, tmux).",
  },
  {
    group: "Panels and windows",
    keys: ["Mod+Alt+B"],
    action: "Show or hide the worktree context panel (VS Code's secondary side bar key).",
    note: "On Linux and Windows a focused terminal keeps it, since Ctrl+Alt is AltGr on many layouts.",
  },
  {
    group: "Panels and windows",
    keys: ["Mod+Shift+G"],
    action: "From a worktree, open its project's graph; from the graph, go back to that project's last worktree.",
    note: "From a focused terminal too.",
  },
  {
    group: "Panels and windows",
    keys: ["Mod+J"],
    action: "Open or close the Aven assistant.",
    note: "On Linux and Windows a focused terminal keeps Ctrl+J (a newline there); the sidebar's Ask Aven button opens it from there.",
  },
  {
    group: "Panels and windows",
    keys: ["Mod+P"],
    action: "In a worktree: search its file names in the Files tab (opens the panel).",
    note: "On Linux and Windows a focused terminal keeps Ctrl+P (readline's previous command).",
  },
  { group: "Panels and windows", keys: ["Mod+Shift+F"], action: "In a worktree: search the text of its files in the Files tab (opens the panel)." },
  { group: "Panels and windows", keys: ["Mod+Shift+`"], action: "Show or hide the instant-session window; with nothing running, start an instant terminal." },
  {
    group: "Panels and windows",
    keys: ["Mod+\\"],
    action: "In a worktree: split right (the focused group's tab in front moves into a new group on its right).",
    note: "On Linux and Windows a focused terminal keeps Ctrl+\\ (SIGQUIT). The tab's right-click menu has Split right too.",
  },
  {
    group: "Panels and windows",
    keys: ["Mod+Shift+\\"],
    action: "In a worktree: split down (the tab moves into a new group below).",
    note: "On Linux and Windows a focused terminal keeps it, as above.",
  },
  {
    group: "Panels and windows",
    keys: ["Mod+Alt+Left", "Mod+Alt+Right", "Mod+Alt+Up", "Mod+Alt+Down"],
    action: "In a worktree: focus the tab group on that side.",
    note: "Up and Down not inside the code editor (its add-cursor keys). Some Linux desktops take Ctrl+Alt+arrows for workspaces, and Chrome on macOS takes Cmd+Alt+Left and Right in the web client.",
  },
  {
    group: "Panels and windows",
    keys: ["Mod+Alt+Shift+Left", "Mod+Alt+Shift+Right", "Mod+Alt+Shift+Up", "Mod+Alt+Shift+Down"],
    action: "In a worktree: move the focused group's tab in front into the group on that side, or a new group there.",
    note: "The tab's right-click menu has the same moves (Move to group left, right, up, down).",
  },
  { group: "Lists, menus and dialogs", keys: ["Up", "Down", "Home", "End"], action: "Move in the sidebar tree, lists (agents, profiles, notifications), tables (sessions, projects), menus, tabs and palette results." },
  { group: "Lists, menus and dialogs", keys: ["Left", "Right"], action: "In the sidebar tree: collapse or expand a project, or move between a project and its worktrees. In tab strips: the previous or next tab." },
  { group: "Lists, menus and dialogs", keys: ["Enter"], action: "Open the focused row, run the palette result or menu item." },
  { group: "Lists, menus and dialogs", keys: ["Shift+F10", "Menu"], action: "Open the right-click menu of the focused terminal or file." },
  { group: "Lists, menus and dialogs", keys: ["Escape"], action: "Close the open menu, popover, flyout, drawer, context-panel sheet, dialog or palette; focus goes back where it was." },
  { group: "Terminal and editor", keys: ["Mod+Shift+D"], action: "Distill the terminal's selection into knowledge notes." },
  { group: "Terminal and editor", keys: ["Mod+S"], action: "Save the file open in the viewer." },
  { group: "Terminal and editor", keys: ["Mod+Enter"], action: "Start the agent from a first-prompt field." },
];

/** A key combination for this platform: ⌘ glyphs on macOS, Ctrl+… elsewhere. */
export function formatKeys(keys: string, mac: boolean): string {
  if (!mac) return keys.replace(/Mod\+/g, "Ctrl+");
  const glyph: Record<string, string> = { Mod: "⌘", Shift: "⇧", Alt: "⌥", Ctrl: "⌃" };
  const parts = keys.split("+");
  // "Mod+1 … 4": the range stays text.
  if (parts.every((p, i) => i === parts.length - 1 || p in glyph)) {
    const mods = parts.slice(0, -1).map((p) => glyph[p]!);
    // macOS order: ⌃ ⌥ ⇧ ⌘.
    const order = ["⌃", "⌥", "⇧", "⌘"];
    mods.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return mods.join("") + parts.at(-1)!;
  }
  return keys.replace(/Mod\+/g, "⌘");
}

/** The DESIGN.md table rows: "Mod" written as Cmd/Ctrl. */
export function shortcutsMarkdown(): string {
  const cell = (s: string) => s.replace(/Mod\+/g, "Cmd/Ctrl+").replace(/`/g, "\\`").replace(/\|/g, "\\|");
  const rows = shortcuts.map((s) => `| ${s.keys.map(cell).join(" / ")} | ${cell(s.note ? `${s.action} ${s.note}` : s.action)} |`);
  return ["| Keys | Action |", "|---|---|", ...rows].join("\n");
}
