import { AgentStatus, SessionState, type Agent, type Session, type Worktree } from "@aven/protocol";

/** Dashboard order: what needs the user first. */
export const statusOrder: AgentStatus[] = [
  AgentStatus.NEEDS_INPUT,
  AgentStatus.WORKING,
  AgentStatus.STARTING,
  AgentStatus.IDLE,
  AgentStatus.ERROR,
  AgentStatus.DONE,
  AgentStatus.UNSPECIFIED,
];

const labels: Record<AgentStatus, string> = {
  [AgentStatus.UNSPECIFIED]: "unknown",
  [AgentStatus.STARTING]: "starting",
  [AgentStatus.WORKING]: "working",
  [AgentStatus.NEEDS_INPUT]: "needs input",
  [AgentStatus.IDLE]: "idle",
  [AgentStatus.DONE]: "done",
  [AgentStatus.ERROR]: "error",
};

export function statusLabel(s: AgentStatus): string {
  return labels[s] ?? "unknown";
}

/** CSS class for a status dot. */
export function statusClass(s: AgentStatus): string {
  return `agent-${statusLabel(s).replace(" ", "-")}`;
}

export function byCreated<T extends { createdAtUnixMs: bigint }>(a: T, b: T): number {
  return Number(a.createdAtUnixMs - b.createdAtUnixMs);
}

/** Main checkout first, then by creation time. */
export function worktreeOrder(a: Worktree, b: Worktree): number {
  if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
  return byCreated(a, b);
}

export function worktreeLabel(w: Worktree): string {
  return w.branch || (w.headSha ? `detached ${w.headSha.slice(0, 7)}` : basename(w.path));
}

export function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

export function sessionLabel(s: Session, agent: Agent | undefined): string {
  if (agent) return agent.profile || agent.kind;
  return s.title || basename(s.argv[0] ?? "") || "shell";
}

export function isExited(s: Session): boolean {
  return s.state === SessionState.EXITED;
}

/** "3m", "2h", "5d" since a unix-ms timestamp. */
export function age(unixMs: bigint, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Number(unixMs)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
