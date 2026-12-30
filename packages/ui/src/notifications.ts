import {
  AgentStatus,
  ChecksState,
  DispatchStatus,
  OrchestrationMessageType,
  ReviewDecision,
  SessionState,
  TransferState,
  type Agent,
  type OrchestrationMessage,
  type Transfer,
  type WorktreePullRequest,
} from "@aven/protocol";
import { baseName } from "./files.js";
import { kindLabel } from "./kinds/kindLabel.js";
import { machineWidePlace, worktreeLabel } from "./model.js";
import type { Section, StoreState } from "./store.js";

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
  | "worker-failed"
  | "agent-reply";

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
  /** What it is about: the agent's title, "#128 Fix login", the worker's task, the file. */
  title: string;
  /** What happened to it: "Finished", "Needs input", "Checks failing". */
  verb: string;
  /** "project / worktree" (the worktree's name, never its id), "bot", "instant", or "". */
  where: string;
  /** What it did or wants: the first sentence of its reply, "Allow Bash: pnpm test", the question, the error. */
  detail: string;
  /** Copies: source and destination machine ids, labelled by the UI. */
  route?: [string, string];
  atUnixMs: number;
  target: NoticeTarget;
  /** Notices of one subject (an agent, a PR): a newer one replaces the older rows, read or not. */
  group?: string;
  /** How many unread notices this row stands for (collapsed by group); 1 when absent. */
  count?: number;
}

/** Choices from Settings › Notifications. */
export interface NoticeOptions {
  /** Announce agent-opened sessions (an agent started them) finishing; off: only their questions and errors. */
  notifyChildFinished?: boolean;
  /** The owner is looking at this session's terminal (shown, window focused): its agent's changes are not news. */
  watching?: (sessionId: string) => boolean;
}

/** "project / worktree" by the worktree's name; "" when the worktree is not known (never its id). */
function where(state: StoreState, worktreeId: string): string {
  const w = state.worktrees.get(worktreeId);
  if (!w) return "";
  const p = state.projects.get(w.projectId);
  return `${p ? `${p.name} / ` : ""}${worktreeLabel(w, p?.name)}`;
}

/** Claude Code's idle reminder, as daemons before Agent.title reported it (status NEEDS_INPUT). */
const IDLE_REMINDER = "Claude is waiting for your input";

/** The daemon's status detail for a turn the user interrupted (agents.InterruptedDetail). */
export const INTERRUPTED = "Interrupted";

/** What an agent works on: its title (name, CLI session title, first prompt), else its profile or kind. */
export function agentTitle(a: Agent, state: StoreState): string {
  return a.title || a.profile || kindLabel(a.kind, state.agentKinds);
}

/**
 * The notice an agent's status change means, or null. Not news: a turn
 * reminder (idle_prompt) after the turn ended, a turn the user interrupted, an end someone caused on
 * purpose, an exit right after a finished turn, and (unless the setting is
 * on) an agent-opened session finishing: the agent that opened it handles
 * that. The daemon's Telegram notices follow the same rules (telegram/notify.go),
 * except one only this window knows: a change the owner watched happen in
 * the agent's terminal is not news here.
 */
function agentNotice(machine: string, state: StoreState, prevStatus: AgentStatus | undefined, a: Agent, now: number, opts: NoticeOptions): Notice | null {
  let kind: NoticeKind;
  let verb: string;
  switch (a.status) {
    case AgentStatus.NEEDS_INPUT:
      if (prevStatus === AgentStatus.IDLE && a.statusDetail === IDLE_REMINDER) return null;
      [kind, verb] = ["needs-input", "Needs input"];
      break;
    case AgentStatus.IDLE:
      if (prevStatus !== AgentStatus.WORKING && prevStatus !== AgentStatus.NEEDS_INPUT) return null;
      if (a.statusDetail === INTERRUPTED) return null;
      [kind, verb] = ["agent-done", "Finished"];
      break;
    case AgentStatus.DONE:
      // First seen already ended (a re-listing after a failed or partial one): not a change seen live.
      if (prevStatus === undefined) return null;
      // "stopped": stop_agent on a daemon from before ended_on_purpose.
      if (a.endedOnPurpose || a.statusDetail === "stopped" || prevStatus === AgentStatus.IDLE) return null;
      [kind, verb] = ["agent-done", "Finished"];
      break;
    case AgentStatus.ERROR:
      if (prevStatus === undefined || a.endedOnPurpose) return null;
      [kind, verb] = ["agent-error", "Failed"];
      break;
    default:
      return null;
  }
  const child = a.parentAgentId !== "" || !!state.sessions.get(a.sessionId)?.parentSessionId;
  if (kind === "agent-done" && child && !opts.notifyChildFinished) return null;
  if (opts.watching?.(a.sessionId)) return null;
  return {
    id: `${machine}:agent:${a.id}:${a.status}:${a.updatedAtUnixMs}`,
    kind,
    machine,
    title: agentTitle(a, state),
    verb,
    where: a.instant ? machineWidePlace(a) : where(state, a.worktreeId) || (a.cwd ? baseName(a.cwd) : ""),
    detail: agentDetail(a, state),
    atUnixMs: now,
    target: { kind: "session", machine, worktreeId: a.worktreeId, sessionId: a.sessionId },
    group: agentGroup(machine, a.id),
  };
}

/**
 * What an agent's notice says under its title: its status text, else its
 * first prompt when the title is not already that, else for an exit how
 * the CLI ended, so a Finished row is never bare.
 */
function agentDetail(a: Agent, state: StoreState): string {
  if (a.statusDetail) return a.statusDetail;
  const prompt = a.title ? "" : (a.prompt.split("\n")[0]?.trim() ?? "");
  if (prompt) return prompt;
  if (a.status !== AgentStatus.DONE && a.status !== AgentStatus.ERROR) return "";
  const s = state.sessions.get(a.sessionId);
  return s && s.state === SessionState.EXITED ? `Exited with code ${s.exitCode}` : "Exited";
}

function prNotices(machine: string, state: StoreState, prev: WorktreePullRequest | undefined, next: WorktreePullRequest, now: number): Notice[] {
  const a = prev?.pullRequest;
  const b = next.pullRequest;
  // Only changes to a PR already seen: a PR found for the first time is not news.
  if (!a || !b || a.number !== b.number) return [];
  const base = {
    machine,
    title: b.title ? `#${b.number} ${b.title}` : `#${b.number}`,
    where: where(state, next.worktreeId),
    atUnixMs: now,
    target: { kind: "worktree" as const, machine, worktreeId: next.worktreeId },
    group: `${machine}:pr:${next.worktreeId}:${b.number}`,
  };
  const stamp = `${machine}:pr:${next.worktreeId}:${b.number}`;
  const out: Notice[] = [];
  if (b.checksState !== a.checksState) {
    if (b.checksState === ChecksState.FAILURE) {
      out.push({ ...base, id: `${stamp}:checks:fail:${b.updatedAtUnixMs}`, kind: "checks-failing", verb: "Checks failing", detail: `${b.checksFailed} of ${b.checksTotal} checks failed` });
    } else if (b.checksState === ChecksState.SUCCESS && (a.checksState === ChecksState.PENDING || a.checksState === ChecksState.FAILURE)) {
      out.push({ ...base, id: `${stamp}:checks:pass:${b.updatedAtUnixMs}`, kind: "checks-passing", verb: "Checks passing", detail: "" });
    }
  }
  if (b.reviewDecision === ReviewDecision.CHANGES_REQUESTED && a.reviewDecision !== ReviewDecision.CHANGES_REQUESTED) {
    out.push({ ...base, id: `${stamp}:review:${b.updatedAtUnixMs}`, kind: "changes-requested", verb: "Changes requested", detail: "" });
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
    title: baseName(t.srcPath),
    verb: done ? "Copied" : "Copy failed",
    where: "",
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
  // The user wrote it (`aven` outside a terminal): not news to them.
  if (m.fromUser) return null;
  if (m.toUser) return replyNotice(machine, state, m, now);
  const d = state.dispatches.get(m.dispatchId);
  let kind: NoticeKind;
  let verb: string;
  switch (m.type) {
    case OrchestrationMessageType.WORKER_DONE:
      kind = d?.status === DispatchStatus.FAILED ? "worker-failed" : "worker-done";
      verb = kind === "worker-failed" ? "Worker failed" : "Worker finished";
      break;
    case OrchestrationMessageType.QUESTION:
    case OrchestrationMessageType.ESCALATION:
      kind = "worker-question";
      verb = m.type === OrchestrationMessageType.ESCALATION ? "Worker is blocked" : "Worker asks";
      break;
    case OrchestrationMessageType.SYSTEM:
      // Aven settled the dispatch: stopped reads as done, the rest failed.
      kind = d?.status === DispatchStatus.STOPPED || d?.status === DispatchStatus.DONE ? "worker-done" : "worker-failed";
      verb = d?.status === DispatchStatus.STOPPED ? "Worker stopped" : kind === "worker-done" ? "Worker finished" : "Worker failed";
      break;
    default:
      return null;
  }
  const coord = m.toAgentId ? state.agents.get(m.toAgentId) : undefined;
  const sessionId = coord?.sessionId ?? m.toSessionId;
  const worktreeId = coord?.worktreeId ?? state.sessions.get(m.toSessionId)?.worktreeId ?? "";
  const subject = m.subject.trim();
  const title = d?.taskTitle || subject;
  const body = m.body.trim().split("\n")[0] ?? "";
  // The subject when it says more than the task title; else the body's first line (a question's body is often its subject again).
  const detail = subject && subject !== title && !subject.endsWith(`: ${title}`) ? subject : body !== subject ? body : "";
  return {
    id: `${machine}:msg:${m.id}`,
    kind,
    machine,
    title,
    verb,
    where: d ? where(state, d.worktreeId) : "",
    detail,
    atUnixMs: now,
    target: sessionId ? { kind: "session", machine, worktreeId, sessionId } : { kind: "worktree", machine, worktreeId: d?.worktreeId ?? worktreeId },
  };
}

/**
 * An agent's reply to a message the user sent with `aven orchestration send`
 * outside an Aven terminal. Opening it shows the agent's terminal; the
 * terminal tab is where to answer, or `aven orchestration reply` again.
 */
function replyNotice(machine: string, state: StoreState, m: OrchestrationMessage, now: number): Notice {
  const a = m.fromAgentId ? state.agents.get(m.fromAgentId) : undefined;
  const s = state.sessions.get(a?.sessionId || m.fromSessionId);
  const sessionId = a?.sessionId || m.fromSessionId;
  const worktreeId = a?.worktreeId ?? s?.worktreeId ?? "";
  const body = m.body.trim().split("\n")[0] ?? "";
  const subject = m.subject.trim();
  return {
    id: `${machine}:msg:${m.id}`,
    kind: "agent-reply",
    machine,
    title: a ? agentTitle(a, state) : s?.title || "A terminal",
    verb: "Replied to you",
    where: a?.instant || s?.instant ? machineWidePlace(a) : where(state, worktreeId),
    // The reply's first line; its subject only when it is not "Re: <yours>".
    detail: body || (subject.startsWith("Re:") ? "" : subject),
    atUnixMs: now,
    target: sessionId ? { kind: "session", machine, worktreeId, sessionId } : { kind: "worktree", machine, worktreeId },
  };
}

/** Both states hold a listing of this part: a change between them is news, not a first load. */
const both = (prev: StoreState, next: StoreState, part: Section) => prev.listed.has(part) && next.listed.has(part);

/**
 * The notices one machine's store change means. Each part (agents, PRs,
 * messages, transfers) is news only once it has listed: connecting, a
 * machine joining, or a part whose listing failed and comes back later is
 * never news; after that, a re-listing that finds the same state adds nothing.
 */
export function deriveNotices(machine: string, prev: StoreState | undefined, next: StoreState, now = Date.now(), opts: NoticeOptions = {}): Notice[] {
  if (!prev || prev === next) return [];
  const out: Notice[] = [];
  if (next.agents !== prev.agents && both(prev, next, "agents")) {
    for (const a of next.agents.values()) {
      const was = prev.agents.get(a.id)?.status;
      if (was === a.status) continue;
      const n = agentNotice(machine, next, was, a, now, opts);
      if (n) out.push(n);
    }
  }
  if (next.prs !== prev.prs && both(prev, next, "prs")) {
    for (const p of next.prs.values()) out.push(...prNotices(machine, next, prev.prs.get(p.worktreeId), p, now));
  }
  if (next.messages !== prev.messages && both(prev, next, "messages")) {
    for (const m of next.messages.values()) {
      if (prev.messages.has(m.id) || m.read) continue;
      const n = messageNotice(machine, next, m, now);
      if (n) out.push(n);
    }
  }
  if (next.transfers !== prev.transfers && both(prev, next, "transfers")) {
    for (const t of next.transfers.values()) {
      const n = transferNotice(machine, prev.transfers.get(t.id), t, now);
      if (n) out.push(n);
    }
  }
  return out;
}

const agentGroup = (machine: string, agentId: string) => `${machine}:agent:${agentId}`;

/**
 * Agents that stopped waiting since prev: working again, finished, failed
 * or gone. Their "Needs input" row is answered and goes (see dropAnswered).
 */
export function answeredAgents(machine: string, prev: StoreState | undefined, next: StoreState): string[] {
  if (!prev || prev === next || prev.agents === next.agents || !both(prev, next, "agents")) return [];
  const out: string[] = [];
  for (const a of prev.agents.values()) {
    if (a.status !== AgentStatus.NEEDS_INPUT) continue;
    const now = next.agents.get(a.id)?.status;
    if (now !== AgentStatus.NEEDS_INPUT) out.push(agentGroup(machine, a.id));
  }
  return out;
}

/** Removes the "Needs input" rows of these agent groups (from answeredAgents). */
export function dropAnswered(list: readonly Notice[], groups: readonly string[]): readonly Notice[] {
  if (groups.length === 0) return list;
  const g = new Set(groups);
  const next = list.filter((n) => !(n.kind === "needs-input" && n.group && g.has(n.group)));
  return next.length === list.length ? list : next;
}

/** The most notices kept in memory; older ones drop off. */
export const MAX_NOTICES = 100;

/**
 * Adds fresh notices newest first, skipping ids already there. A notice
 * with a group (an agent, a PR) replaces the group's older rows: one row
 * per subject, its latest state. The count covers the unread rows it
 * replaced; a read row drops without counting.
 */
export function addNotices(list: readonly Notice[], fresh: readonly Notice[], unread: (n: Notice) => boolean = () => true): readonly Notice[] {
  if (fresh.length === 0) return list;
  const seen = new Set(list.map((n) => n.id));
  let rest = list;
  const add: Notice[] = [];
  for (const n of fresh) {
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    let count = 1;
    if (n.group) {
      const i = add.findIndex((x) => x.group === n.group);
      if (i >= 0) {
        count += add[i]!.count ?? 1;
        add.splice(i, 1);
      } else {
        const old = rest.filter((x) => x.group === n.group);
        if (old.length > 0) {
          for (const x of old) if (unread(x)) count += x.count ?? 1;
          rest = rest.filter((x) => x.group !== n.group);
        }
      }
    }
    add.push(count > 1 ? { ...n, count } : n);
  }
  if (add.length === 0) return list;
  return [...add.reverse(), ...rest].slice(0, MAX_NOTICES);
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
