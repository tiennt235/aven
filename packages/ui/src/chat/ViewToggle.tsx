import { MessageSquare, SquareTerminal } from "lucide-react";
import { Icon, ICON } from "../icons.js";
import type { AgentView } from "./viewMode.js";
import "./chat.css";

/**
 * The agent tab's view toggle (DESIGN.md, Agent chat): one button in the tab strip that shows the other view. In the
 * chat it reads "Terminal" (SquareTerminal), in the terminal "Chat" (MessageSquare); on phones the icon alone, a 44px
 * target, its name in aria-label and the tooltip.
 */
export function ViewToggle({ value, onChange, name, className = "" }: { value: AgentView; onChange: (v: AgentView) => void; name: string; className?: string }) {
  const next: AgentView = value === "chat" ? "terminal" : "chat";
  const label = `Show ${name} as a ${next === "terminal" ? "terminal" : "chat"}`;
  return (
    <button type="button" className={`btn view-toggle ${className}`.trim()} aria-label={label} title={label} onClick={() => onChange(next)}>
      <Icon icon={next === "terminal" ? SquareTerminal : MessageSquare} size={ICON.sm} />
      <span className="view-toggle-text">{next === "terminal" ? "Terminal" : "Chat"}</span>
    </button>
  );
}
