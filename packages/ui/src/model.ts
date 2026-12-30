import { kindLabel } from "./kinds/kindLabel.js";
import { AgentStatus, SessionState, type Agent, type Session, type Worktree } from "@aven/protocol";

/** A bot: an agent started machine-wide (no worktree) from a template (a saved profile); see bots/bots.ts. */
export const isBot = (a: Pick<Agent, "instant" | "profile">): boolean => a.instant && a.profile !== "";

/** Where an agent (or a plain session) with no worktree runs, in one word: "bot", or "instant". */
export const machineWidePlace = (a: Pick<Agent, "instant" | "profile"> | undefined): "bot" | "instant" => (a && isBot(a) ? "bot" : "instant");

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

/** "1 sub-agent", "2 sub-agents"; "" when none run. */
export function subagentsLabel(n: number): string {
  return n <= 0 ? "" : n === 1 ? "1 sub-agent" : `${n} sub-agents`;
}

/** An agent's status with its running sub-agents: "working · 2 sub-agents". */
export function agentStatusText(a: Pick<Agent, "status" | "runningSubagents">): string {
  return [statusLabel(a.status), subagentsLabel(a.runningSubagents)].filter(Boolean).join(" · ");
}

/**
 * Whether the agent's status detail gets a banner over its terminal: only when
 * it failed. Idle or waiting, the detail is the agent's last message or its
 * question, which the terminal right below already shows; while it works it is
 * the last tool error, which the agent usually handles itself. The tab's
 * tooltip, the dashboard row and the notices still carry it. An ended agent
 * keeps its banner for Restart and Resume (WorktreeView, InstantSessions).
 */
export function bannerDetail(a: Pick<Agent, "status" | "statusDetail"> | undefined): string {
  return a?.status === AgentStatus.ERROR ? a.statusDetail : "";
}

/** The status detail for a tab's tooltip: the last message, question or error, not a tool error while it works. */
export function tooltipDetail(a: Pick<Agent, "status" | "statusDetail"> | undefined): string {
  return !a || a.status === AgentStatus.WORKING ? "" : a.statusDetail;
}

/** CSS class for a status dot. */
export function statusClass(s: AgentStatus): string {
  return `agent-${statusLabel(s).replace(" ", "-")}`;
}

export function byCreated<T extends { createdAtUnixMs: bigint }>(a: T, b: T): number {
  return Number(a.createdAtUnixMs - b.createdAtUnixMs);
}

/**
 * The user's sidebar order (sortOrder, set by dragging or Move up/down): placed items first, by place;
 * 0 means never placed, and those follow in the default order (the tie-breaker).
 */
export function bySortOrder<T extends { sortOrder: bigint }>(a: T, b: T): number {
  if (a.sortOrder === b.sortOrder) return 0;
  if (a.sortOrder === 0n) return 1;
  if (b.sortOrder === 0n) return -1;
  return a.sortOrder < b.sortOrder ? -1 : 1;
}

/** The user's order (bySortOrder), then main checkout first, then by creation time. */
export function worktreeOrder(a: Worktree, b: Worktree): number {
  const placed = bySortOrder(a, b);
  if (placed !== 0) return placed;
  if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
  return byCreated(a, b);
}

/** Directory names that say nothing about which worktree it is. */
const GENERIC_DIRS = new Set(["repo", "repos", "src", "code", "app", "work", "workspace", "worktree", "worktrees", "checkout", "main", "master", "trunk"]);

/**
 * A worktree's short name, everywhere a worktree is listed (sidebar, top
 * bar, Agents, Ports, menus): its directory name, the way Orca names them,
 * since branches often share a long prefix ("user/ui-graph",
 * "user/ui-brief"). The branch when the directory name is generic or is the
 * project's own (the main checkout). Show the full branch beside it or in
 * its tooltip (worktreeBranch).
 */
export function worktreeLabel(w: Worktree, projectName?: string): string {
  const dir = basename(w.path);
  const lower = dir.toLowerCase();
  const generic = !dir || GENERIC_DIRS.has(lower) || (projectName !== undefined && lower === projectName.toLowerCase());
  if (!generic && !w.isMain) return dir;
  return worktreeBranch(w) || dir;
}

/** The branch, or "detached <sha>" for a detached HEAD. */
export function worktreeBranch(w: Worktree): string {
  return w.branch || (w.headSha ? `detached ${w.headSha.slice(0, 7)}` : "");
}

export function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** Who an agent is, for "Message Claude Code": its profile, else its kind's name. */
export function agentName(agent: Pick<Agent, "profile" | "kind">): string {
  return agent.profile || kindLabel(agent.kind);
}

/** A tab's name: an agent's session title (its name, the CLI's title, its first prompt), else agentName. */
export function sessionLabel(s: Session, agent: Agent | undefined): string {
  if (agent) return agent.title.trim() || agentName(agent);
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
