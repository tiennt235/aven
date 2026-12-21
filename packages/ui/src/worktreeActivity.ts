// A worktree row's leading agent state and trailing last-activity time
// (DESIGN.md, "Navigation (sidebar)").
import { useEffect, useSyncExternalStore } from "react";
import { AgentStatus, WorktreeActivityKind, type Agent, type Worktree } from "@aven/protocol";
import { agentStatusText, statusLabel } from "./model.js";
import { kindLabel } from "./kinds/kindLabel.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** "now", "5m", "3h", "2d", "3w", then "Nov 4" ("Nov 4, 2025" in another year). "" when unknown. */
export function activityAge(unixMs: bigint | number, now: number): string {
  const ms = Number(unixMs);
  if (!ms) return "";
  const d = Math.max(0, now - ms);
  if (d < MIN) return "now";
  if (d < HOUR) return `${Math.floor(d / MIN)}m`;
  if (d < DAY) return `${Math.floor(d / HOUR)}h`;
  if (d < WEEK) return `${Math.floor(d / DAY)}d`;
  if (d < 5 * WEEK) return `${Math.floor(d / WEEK)}w`;
  const at = new Date(ms);
  const sameYear = at.getFullYear() === new Date(now).getFullYear();
  return at.toLocaleDateString("en-US", sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

const kindText: Record<WorktreeActivityKind, string> = {
  [WorktreeActivityKind.UNSPECIFIED]: "",
  [WorktreeActivityKind.TERMINAL]: "terminal output",
  [WorktreeActivityKind.AGENT]: "agent update",
  [WorktreeActivityKind.COMMIT]: "commit",
  [WorktreeActivityKind.FILES]: "file change",
};

/** "Last activity 14:32 · terminal output"; the date joins the time when it is not today. "" when unknown. */
export function activityFact(w: Pick<Worktree, "lastActivityUnixMs" | "lastActivityKind">, now: number): string {
  const ms = Number(w.lastActivityUnixMs);
  if (!ms) return "";
  const at = new Date(ms);
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const today = at.toDateString() === new Date(now).toDateString();
  const sameYear = at.getFullYear() === new Date(now).getFullYear();
  const date = at.toLocaleDateString("en-US", sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  const when = today ? time : `${date}, ${time}`;
  const what = kindText[w.lastActivityKind] ?? "";
  return `Last activity ${when}${what ? ` · ${what}` : ""}`;
}

// ---- one shared clock for every relative label ----

const TICK = 30_000;
let now = Date.now();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

function subscribe(f: () => void): () => void {
  listeners.add(f);
  if (!timer) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const l of listeners) l();
    }, TICK);
  }
  return () => {
    listeners.delete(f);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/** The time, updated every 30 s by one timer shared by every caller. */
export function useActivityClock(): number {
  return useSyncExternalStore(subscribe, () => now, () => now);
}

// ---- done agents the user has seen (per device) ----

const SEEN_KEY = "aven.seenAgents";
/** Agent id -> the updatedAtUnixMs the user saw it finish at. */
let seen: Record<string, string> = loadSeen();
const seenListeners = new Set<() => void>();

function loadSeen(): Record<string, string> {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(SEEN_KEY) ?? "null") as unknown;
    return raw && typeof raw === "object" ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Marks these finished agents as seen. Keeps at most 500 entries. */
export function markAgentsSeen(agents: readonly Pick<Agent, "id" | "updatedAtUnixMs">[]): void {
  const fresh = agents.filter((a) => seen[a.id] !== String(a.updatedAtUnixMs));
  if (fresh.length === 0) return;
  const next = { ...seen };
  for (const a of fresh) next[a.id] = String(a.updatedAtUnixMs);
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete next[k];
  seen = next;
  try {
    globalThis.localStorage?.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch {
    /* storage full or off: seen lasts for this run */
  }
  for (const l of seenListeners) l();
}

function subscribeSeen(f: () => void): () => void {
  seenListeners.add(f);
  return () => seenListeners.delete(f);
}

/** The seen map; re-renders when it changes. */
export function useSeenAgents(): Readonly<Record<string, string>> {
  return useSyncExternalStore(subscribeSeen, () => seen, () => seen);
}

/** While a worktree is open, its finished agents count as seen. */
export function useMarkSeen(worktreeId: string | undefined, agents: ReadonlyMap<string, Agent> | undefined): void {
  useEffect(() => {
    if (!worktreeId || !agents) return;
    markAgentsSeen([...agents.values()].filter((a) => a.worktreeId === worktreeId && a.status === AgentStatus.DONE));
  }, [worktreeId, agents]);
}

/** Test hook: forget the seen map. */
export function resetSeenAgents(): void {
  seen = loadSeen();
}

// ---- the row's leading state ----

export type LeadState = "needs-input" | "error" | "working" | "done";

export interface WorktreeLead {
  state: LeadState;
  /** The status shown, for StatusMark. */
  status: AgentStatus;
  /** "Claude Code: needs input", or "2 agents: 1 needs input, 1 working". */
  label: string;
}

const rank: LeadState[] = ["needs-input", "error", "working", "done"];

function leadOf(a: Agent, seenMap: Readonly<Record<string, string>>): LeadState | null {
  switch (a.status) {
    case AgentStatus.NEEDS_INPUT:
      return "needs-input";
    case AgentStatus.ERROR:
      return "error";
    case AgentStatus.WORKING:
    case AgentStatus.STARTING:
      return "working";
    case AgentStatus.DONE:
      return seenMap[a.id] === String(a.updatedAtUnixMs) ? null : "done";
    default:
      return null;
  }
}

const leadStatus: Record<LeadState, AgentStatus> = {
  "needs-input": AgentStatus.NEEDS_INPUT,
  error: AgentStatus.ERROR,
  working: AgentStatus.WORKING,
  done: AgentStatus.DONE,
};

/**
 * The most urgent state among a worktree's agents (needs input, error,
 * working, done and not yet seen), or null to show the branch glyph.
 * errors: false leaves failed agents out (the sidebar row: a red mark there
 * said little the user could act on; the row's tooltip and the agent's tab
 * banner still carry the error).
 */
export function worktreeLead(agents: readonly Agent[], seenMap: Readonly<Record<string, string>>, { errors = true }: { errors?: boolean } = {}): WorktreeLead | null {
  const shown = agents.flatMap((a) => {
    const s = leadOf(a, seenMap);
    return s && (errors || s !== "error") ? [{ a, s }] : [];
  });
  if (shown.length === 0) return null;
  shown.sort((x, y) => rank.indexOf(x.s) - rank.indexOf(y.s));
  const top = shown[0]!;
  let label: string;
  if (shown.length === 1) {
    label = `${top.a.title || kindLabel(top.a.kind)}: ${statusLabel(leadStatus[top.s])}`;
  } else {
    const counts = rank.flatMap((s) => {
      const n = shown.filter((x) => x.s === s).length;
      return n ? [`${n} ${statusLabel(leadStatus[s])}`] : [];
    });
    label = `${shown.length} agents: ${counts.join(", ")}`;
  }
  return { state: top.s, status: leadStatus[top.s], label };
}

/**
 * One tooltip line per agent of the worktree, finished ones the user has
 * seen left out: "Claude Code: needs input · Allow Bash?".
 */
export function agentLines(agents: readonly Agent[], seenMap: Readonly<Record<string, string>>): string[] {
  return agents
    .filter((a) => !(a.status === AgentStatus.DONE && seenMap[a.id] === String(a.updatedAtUnixMs)))
    .map((a) => `${a.title || kindLabel(a.kind)}: ${agentStatusText(a)}${a.statusDetail ? ` · ${a.statusDetail}` : ""}`);
}
