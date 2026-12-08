import { Search } from "lucide-react";
import { Icon, ICON } from "../icons.js";
import { isMac } from "../nav.js";

/** Bottom row: opens the command palette; shows its shortcut. */
export function PaletteButton({ onOpen }: { onOpen: () => void }) {
  const keys = isMac() ? "⌘K" : "Ctrl+K";
  return (
    <button type="button" className="foot-btn palette-btn" aria-keyshortcuts="Meta+K Control+K" title={`Search and run (${keys})`} onClick={onOpen}>
      <Icon icon={Search} size={ICON.md} />
      <span className="nav-label grow">Search</span>
      <kbd className="nav-label palette-kbd">{keys}</kbd>
    </button>
  );
}
