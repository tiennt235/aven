import type { AgentStatus } from "@aven/protocol";
import { statusClass, statusLabel } from "../model.js";
import "./primitives.css";

/**
 * An agent's status mark: its own shape and color per state (styles.css,
 * .dot.agent-*). With a label it is an image named by that label; with
 * decorative, the text next to it names the state.
 */
export function StatusMark({
  status,
  label,
  title,
  small,
  decorative,
}: {
  status: AgentStatus;
  label?: string;
  /** Tooltip text when it says more than the label. */
  title?: string;
  small?: boolean;
  decorative?: boolean;
}) {
  const cls = `dot ${small ? "small " : ""}${statusClass(status)}`;
  if (decorative) return <span className={cls} aria-hidden />;
  const name = label ?? statusLabel(status);
  return <span className={cls} role="img" aria-label={name} title={title ?? name} />;
}

/** Shape, color and text together: the mark and the state's name, e.g. "◆ needs input". */
export function StatusBadge({ status, small = true, className = "" }: { status: AgentStatus; small?: boolean; className?: string }) {
  return (
    <span className={`status-badge ${statusClass(status)} ${className}`.trim()}>
      <StatusMark status={status} small={small} decorative />
      <span className="status-badge-label">{statusLabel(status)}</span>
    </span>
  );
}
