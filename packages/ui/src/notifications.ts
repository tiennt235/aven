import {
  AgentStatus,
  ChecksState,
  DispatchStatus,
  OrchestrationMessageType,
  ReviewDecision,
  TransferState,
  type Agent,
  type OrchestrationMessage,
  type Transfer,
  type WorktreePullRequest,
} from "@aven/protocol";
import { baseName } from "./files.js";
import { kindLabel } from "./kinds/kindLabel.js";
import { worktreeLabel } from "./model.js";
import type { StoreState } from "./store.js";

export type NoticeKind =
  | "needs-input"
  | "agent-done"
  | "agent-error"
  | "checks-failing"
  | "checks-passing"
  | "changes-requested"
  | "transfer-done"
  | "transfer-failed"
  | "assistant-done"
  | "assistant-error"
  | "assistant-action"
  | "worker-done"
  | "worker-question"
  | "worker-failed";

/** What opening a notice shows. */
export type NoticeTarget =
  /** The agent's terminal: in its worktree, or the instant-session window when worktreeId is empty. */
  | { kind: "session"; machine: string; worktreeId: string; sessionId: string }
  /** The worktree, where its PR band is. */
  | { kind: "worktree"; machine: string; worktreeId: string }
  /** The Transfers panel. */
  | { kind: "transfers"; transferId: string }
  /** An assistant thread, in the assistant panel. */
  | { kind: "assistant"; threadId: string };

export interface Notice {
  /** Stable per transition: the same change seen twice has the same id. */
  id: string;
  kind: NoticeKind;
  /** The machine it happened on (for transfers, the host). */
  machine: string;
  /** What changed, e.g. "claude-code needs input", "Checks failing on #128". */
  title: string;
  /** "project / worktree", "instant", or the transfer's file. */
  where: string;
  /** One more line: the agent's question, the failing count, the transfer error. */
  detail: string;
  /** Copies: source and destination machine ids, labelled by the UI. */
  route?: [string, string];
  atUnixMs: number;
  target: NoticeTarget;
}

function where(state: StoreState, worktreeId: string): string {
  const w = state.worktrees.get(worktreeId);
  if (!w) return worktreeId;
  const p = state.projects.get(w.projectId);
  return `${p ? `${p.name} / ` : ""}${worktreeLabel(w, p?.name)}`;
}

const agentKinds: Partial<Record<AgentStatus, { kind: NoticeKind; verb: string }>> = {
  [AgentStatus.NEEDS_INPUT]: { kind: "needs-input", verb: "needs input" },
  [AgentStatus.DONE]: { kind: "agent-done", verb: "finished" },
  [AgentStatus.ERROR]: { kind: "agent-error", verb: "failed" },
};

function agentNotice(machine: string, state: StoreState, a: Agent, now: number): Notice | null {
  const k = agentKinds[a.status];
  if (!k) return null;
  const name = a.profile || kindLabel(a.kind, state.agentKinds);
  return {
    id: `${machine}:agent:${a.id}:${a.status}:${a.updatedAtUnixMs}`,
    kind: k.kind,
    machine,
    title: `${name} ${k.verb}`,
    where: a.instant ? "instant" : where(state, a.worktreeId),
    detail: a.statusDetail || (a.prompt ? a.prompt.split("\n")[0]! : ""),
    atUnixMs: now,
    target: { kind: "session", machine, worktreeId: a.worktreeId, sessionId: a.sessionId },
  };
}

function prNotices(machine: string, state: StoreState, prev: WorktreePullRequest | undefined, next: WorktreePullRequest, now: number): Notice[] {
  const a = prev?.pullRequest;
  const b = next.pullRequest;
  // Only changes to a PR already seen: a PR found for the first time is not news.
  if (!a || !b || a.number !== b.number) return [];
  const base = {
    machine,
    where: where(state, next.worktreeId),
    atUnixMs: now,
    target: { kind: "worktree" as const, machine, worktreeId: next.worktreeId },
  };
  const stamp = `${machine}:pr:${next.worktreeId}:${b.number}`;
  const out: Notice[] = [];
  if (b.checksState !== a.checksState) {
    if (b.checksState === ChecksState.FAILURE) {
      out.push({ ...base, id: `${stamp}:checks:fail:${b.updatedAtUnixMs}`, kind: "checks-failing", title: `Checks failing on #${b.number}`, detail: `${b.checksFailed} of ${b.checksTotal} failed · ${b.title}` });
    } else if (b.checksState === ChecksState.SUCCESS && (a.checksState === ChecksState.PENDING || a.checksState === ChecksState.FAILURE)) {
      out.push({ ...base, id: `${stamp}:checks:pass:${b.updatedAtUnixMs}`, kind: "checks-passing", title: `Checks passing on #${b.number}`, detail: b.title });
    }
  }
  if (b.reviewDecision === ReviewDecision.CHANGES_REQUESTED && a.reviewDecision !== ReviewDecision.CHANGES_REQUESTED) {
    out.push({ ...base, id: `${stamp}:review:${b.updatedAtUnixMs}`, kind: "changes-requested", title: `Changes requested on #${b.number}`, detail: b.title });
  }
  return out;
}

const activeTransfer = (t: Transfer | undefined) => !t || t.state === TransferState.QUEUED || t.state === TransferState.RUNNING;

function transferNotice(machine: string, prev: Transfer | undefined, t: Transfer, now: number): Notice | null {
  if (!activeTransfer(prev)) return null;
  if (t.state !== TransferState.DONE && t.state !== TransferState.FAILED) return null;
  const done = t.state === TransferState.DONE;
  return {
    id: `${machine}:transfer:${t.id}:${t.state}`,
    kind: done ? "transfer-done" : "transfer-failed",
    machine,
    title: done ? "Copy finished" : "Copy failed",
    where: baseName(t.srcPath),
    detail: done ? "" : t.error,
    route: [t.srcMachine, t.dstMachine],
    atUnixMs: now,
    target: { kind: "transfers", transferId: t.id },
  };
}

/**
 * A worker's message to its coordinator: done, a question or escalation,
 * or Aven saying it exited without reporting. Opening it shows the
 * coordinator's terminal, where the agent reads it with `aven orchestration check`.
 */
function messageNotice(machine: string, state: StoreState, m: OrchestrationMessage, now: number): Notice | null {
  const d = state.dispatches.get(m.dispatchId);
  let kind: NoticeKind;
  let title = m.subject;
  switch (m.type) {
    case OrchestrationMessageType.WORKER_DONE:
      kind = d?.status === DispatchStatus.FAILED ? "worker-failed" : "worker-done";
      break;
    case OrchestrationMessageType.QUESTION:
    case OrchestrationMessageType.ESCALATION:
      kind = "worker-question";
      title = `Worker asks: ${m.subject}`;
      break;
    case OrchestrationMessageType.SYSTEM:
      // Aven settled the dispatch: stopped reads as done, the rest failed.
      kind = d?.status === DispatchStatus.STOPPED || d?.status === DispatchStatus.DONE ? "worker-done" : "worker-failed";
      break;
    default:
      return null;
  }
  const coord = m.toAgentId ? state.agents.get(m.toAgentId) : undefined;
  const sessionId = coord?.sessionId ?? m.toSessionId;
  const worktreeId = coord?.worktreeId ?? state.sessions.get(m.toSessionId)?.worktreeId ?? "";
  return {
    id: `${machine}:msg:${m.id}`,
    kind,
    machine,
    title,
    where: d ? where(state, d.worktreeId) : "",
    // A question's body is usually its subject again: no second copy.
    detail: m.body.trim() === m.subject.trim() ? "" : (m.body.split("\n")[0] ?? ""),
    atUnixMs: now,
    target: sessionId ? { kind: "session", machine, worktreeId, sessionId } : { kind: "worktree", machine, worktreeId: d?.worktreeId ?? worktreeId },
  };
}

/**
 * The notices one machine's store change means. Nothing before the first
 * listing has loaded, so connecting (or a machine joining) is never news;
 * after that, a re-listing that finds the same state adds nothing.
 */
export function deriveNotices(machine: string, prev: StoreState | undefined, next: StoreState, now = Date.now()): Notice[] {
  if (!prev?.loaded || !next.loaded || prev === next) return [];
  const out: Notice[] = [];
  if (next.agents !== prev.agents) {
    for (const a of next.agents.values()) {
      if (prev.agents.get(a.id)?.status === a.status) continue;
      const n = agentNotice(machine, next, a, now);
      if (n) out.push(n);
    }
  }
  if (next.prs !== prev.prs) {
    for (const p of next.prs.values()) out.push(...prNotices(machine, next, prev.prs.get(p.worktreeId), p, now));
  }
  if (next.messages !== prev.messages) {
    for (const m of next.messages.values()) {
      if (prev.messages.has(m.id) || m.read) continue;
      const n = messageNotice(machine, next, m, now);
      if (n) out.push(n);
    }
  }
  if (next.transfers !== prev.transfers) {
    for (const t of next.transfers.values()) {
      const n = transferNotice(machine, prev.transfers.get(t.id), t, now);
      if (n) out.push(n);
    }
  }
  return out;
}

/** The most notices kept in memory; older ones drop off. */
export const MAX_NOTICES = 100;

/** Adds fresh notices newest first, skipping ids already there. */
export function addNotices(list: readonly Notice[], fresh: readonly Notice[]): readonly Notice[] {
  if (fresh.length === 0) return list;
  const seen = new Set(list.map((n) => n.id));
  const add = fresh.filter((n) => !seen.has(n.id) && (seen.add(n.id), true));
  if (add.length === 0) return list;
  return [...add.reverse(), ...list].slice(0, MAX_NOTICES);
}

/** Which notices the user has seen: everything up to readAt, plus ones opened since. */
export interface ReadState {
  readAt: number;
  ids: string[];
}

const READ_KEY = "aven.notifications.read";

export function loadReadState(): ReadState {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(READ_KEY) ?? "null") as Partial<ReadState> | null;
    return {
      readAt: typeof raw?.readAt === "number" ? raw.readAt : 0,
      ids: Array.isArray(raw?.ids) ? raw.ids.filter((x): x is string => typeof x === "string") : [],
    };
  } catch {
    return { readAt: 0, ids: [] };
  }
}

export function saveReadState(r: ReadState): void {
  try {
    globalThis.localStorage?.setItem(READ_KEY, JSON.stringify(r));
  } catch {
    // Storage full or blocked: read marks last until reload.
  }
}

export const isUnread = (n: Notice, r: ReadState) => n.atUnixMs > r.readAt && !r.ids.includes(n.id);
