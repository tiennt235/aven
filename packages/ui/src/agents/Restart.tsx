import { AgentStatus, type Agent } from "@aven/protocol";
import { RotateCcw } from "lucide-react";
import { ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";

/** The agent's PTY has exited: it can be started again. */
export const agentEnded = (a: Pick<Agent, "status">) => a.status === AgentStatus.DONE || a.status === AgentStatus.ERROR;

/** An ended agent whose CLI can continue its conversation (Agent.resumable). */
export const canResume = (a: Pick<Agent, "status" | "resumable">) => agentEnded(a) && a.resumable;

export const RESTART_TIP = "Start it again with the same profile, arguments and permission mode, in a new conversation";

/** What Resume conversation does for this agent, as avend runs it (restart.go). */
export function resumeTip(a: Pick<Agent, "kind" | "cliSessionId">): string {
  if (a.kind === "codex") return "Continue its latest Codex session (codex resume --last)";
  if (!a.cliSessionId) return "Continue the latest conversation in its folder: Aven has no session id for this one";
  return "Continue its conversation where it stopped";
}

/**
 * Restart and Resume conversation for an ended agent; nothing for a running
 * one. `name` goes into the buttons' accessible names where several agents
 * share a screen; `tabbable` false keeps them out of the Tab order (rows
 * reached with the arrow keys).
 */
export function RestartActions({
  agent,
  name,
  busy,
  tabbable = true,
  resumeFirst = false,
  onRestart,
  onClose,
}: {
  agent: Agent;
  name?: string;
  busy?: boolean;
  tabbable?: boolean;
  /** Put Resume conversation first (Needs you: agents a daemon restart ended). */
  resumeFirst?: boolean;
  onRestart: (resume: boolean) => void;
  /**
   * Adds Close tab: the banner of an agent another agent stopped (StoppedBy), where the user decides what
   * becomes of it. All three are then text buttons, the first one primary.
   */
  onClose?: () => void;
}) {
  if (!agentEnded(agent)) return null;
  const tab = tabbable ? undefined : -1;
  if (onClose) {
    const resumable = canResume(agent);
    return (
      <span className="restart-actions">
        {resumable ? (
          <button type="button" className="btn small-btn primary" disabled={busy} title={resumeTip(agent)} onClick={() => onRestart(true)}>
            Resume conversation
          </button>
        ) : null}
        <button type="button" className={`btn small-btn ${resumable ? "ghost" : "primary"}`} disabled={busy} title={RESTART_TIP} onClick={() => onRestart(false)}>
          Restart
        </button>
        <button type="button" className="btn small-btn ghost" onClick={onClose}>
          Close tab
        </button>
      </span>
    );
  }
  const resume = canResume(agent) ? (
    <button
      key="resume"
      type="button"
      className={`btn small-btn ${resumeFirst ? "" : "ghost"}`}
      disabled={busy}
      tabIndex={tab}
      title={resumeTip(agent)}
      aria-label={name ? `Resume conversation of ${name}` : undefined}
      onClick={() => onRestart(true)}
    >
      Resume conversation
    </button>
  ) : null;
  const restart = (
    <IconButton
      key="restart"
      icon={RotateCcw}
      iconSize={ICON.sm}
      label={name ? `Restart ${name}` : "Restart"}
      description={RESTART_TIP}
      disabled={busy}
      tabIndex={tab}
      onClick={() => onRestart(false)}
    />
  );
  return <span className="restart-actions">{resumeFirst ? [resume, restart] : [restart, resume]}</span>;
}
