import { MessageSquare, SquareTerminal } from "lucide-react";
import { Icon, ICON } from "../icons.js";
import type { AgentView } from "./viewMode.js";
import "./chat.css";

/**
 * Chat | Terminal: how an agent's session shows (DESIGN.md, Agent chat). A segmented control of two radios, so
 * Tab reaches it once and the arrow keys flip it. name must be unique on the page (the session or agent id).
 */
export function ViewSwitch({
  name,
  value,
  onChange,
  label = "Show as",
  className = "",
}: {
  name: string;
  value: AgentView;
  onChange: (v: AgentView) => void;
  /** The group's accessible name. */
  label?: string;
  className?: string;
}) {
  const option = (v: AgentView, icon: typeof MessageSquare, text: string) => (
    <label className={value === v ? "on" : ""}>
      <input type="radio" name={`view-${name}`} value={v} checked={value === v} onChange={() => onChange(v)} />
      <Icon icon={icon} size={ICON.sm} />
      {text}
    </label>
  );
  return (
    <span className={`segmented view-switch ${className}`.trim()} role="radiogroup" aria-label={label}>
      {option("chat", MessageSquare, "Chat")}
      {option("terminal", SquareTerminal, "Terminal")}
    </span>
  );
}
