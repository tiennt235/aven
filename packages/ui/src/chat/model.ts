import { AgentStatus, ChatRole, type AgentChat, type AgentChatState, type ChatMessage } from "@aven/protocol";

/** Agent kinds whose transcripts the daemon reads as a chat (chat.proto). */
export function chatSupported(kind: string | undefined): boolean {
  return kind === "claude-code" || kind === "codex";
}

/** What a chat holds: messages by index (sparse below `first`), the transcript's count and the agent's state. */
export interface ChatData {
  messages: ChatMessage[];
  total: number;
  state: AgentChatState | null;
}

export const emptyChat: ChatData = { messages: [], total: 0, state: null };

/** Applies one agent_chat frame: messages merge by index (a later copy replaces), `replace` drops what was held. */
export function applyFrame(prev: ChatData, f: AgentChat): ChatData {
  const base = f.replace ? emptyChat : prev;
  const byIndex = new Map(base.messages.map((m) => [m.index, m]));
  for (const m of f.messages) byIndex.set(m.index, m);
  const messages = [...byIndex.values()].sort((a, b) => a.index - b.index);
  return { messages, total: Math.max(f.total, messages.length ? messages.at(-1)!.index + 1 : 0), state: f.state ?? base.state };
}

/** Older messages from read_agent_chat, put before what is held. */
export function prependOlder(prev: ChatData, older: readonly ChatMessage[]): ChatData {
  return applyFrame(prev, { messages: [...older], total: prev.total, replace: false } as unknown as AgentChat);
}

/** A run of the conversation: one message, or consecutive tool calls shown as a stack of one-line steps. */
export type Block = { kind: "message"; message: ChatMessage } | { kind: "steps"; key: number; steps: ChatMessage[] };

export function blocks(messages: readonly ChatMessage[]): Block[] {
  const out: Block[] = [];
  for (const m of messages) {
    if (m.role === ChatRole.TOOL) {
      const last = out.at(-1);
      if (last?.kind === "steps") last.steps.push(m);
      else out.push({ kind: "steps", key: m.index, steps: [m] });
    } else {
      out.push({ kind: "message", message: m });
    }
  }
  return out;
}

/** Steps shown before the rest fold into "N earlier steps". */
export const VISIBLE_STEPS = 3;

/** The agent can take input: it has a live terminal. */
export function canSend(s: AgentChatState | null): boolean {
  return Boolean(s?.sessionId);
}

/** The agent is busy: Stop is offered and a reply is on its way. */
export function isWorking(s: AgentChatState | null): boolean {
  return s?.status === AgentStatus.WORKING || s?.status === AgentStatus.STARTING;
}

const PRESENT: Record<string, string> = {
  Ran: "Running",
  Read: "Reading",
  Edited: "Editing",
  Wrote: "Writing",
  Searched: "Searching",
  Listed: "Listing",
  Fetched: "Fetching",
  Updated: "Updating",
  Used: "Using",
  Proposed: "Proposing",
  Asked: "Asking",
};

/** A step summary ("Ran go test") as it reads while the step runs ("Running go test"). */
export function runningText(summary: string): string {
  const m = /^(\w+)(\b.*)$/s.exec(summary);
  const verb = m && PRESENT[m[1]!];
  return verb ? verb + m[2] : summary;
}

/** A choice's label without a trailing keyboard hint ("(esc)", "(shift+tab)"): a tap is not a key. */
export function optionLabel(label: string): string {
  return label.replace(/\s*\((?:esc|tab|shift\+tab|enter|ctrl\+\w)\)\s*$/i, "");
}

/** The dock's working line: the running step, else what the status says. */
export function workingLine(s: AgentChatState): string {
  if (s.status === AgentStatus.STARTING) return "Starting…";
  const step = s.step ? `${runningText(s.step)}…` : "Working…";
  return s.runningSubagents > 0 ? `${step} · ${s.runningSubagents} sub-agent${s.runningSubagents === 1 ? "" : "s"}` : step;
}

/** Input sent from this client, shown until the transcript records it. */
export interface Pending {
  id: number;
  text: string;
  at: number;
  failed?: string;
}

/** Drops pending messages the transcript now holds (the same text as a user message at or after they were sent). */
export function settlePending(pending: readonly Pending[], messages: readonly ChatMessage[]): Pending[] {
  if (pending.length === 0) return pending as Pending[];
  const users = messages.filter((m) => m.role === ChatRole.USER);
  const used = new Set<number>();
  return pending.filter((p) => {
    const hit = users.find((m) => !used.has(m.index) && norm(m.text) === norm(p.text) && Number(m.atUnixMs) >= p.at - 60_000);
    if (hit) used.add(hit.index);
    return !hit;
  });
}

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Bytes for the terminal: the composer's text, Escape (stop), an option's number. */
export const ESC = new Uint8Array([0x1b]);
export function encode(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

/** "14:05" for a message time, "" when unknown. */
export function clock(ms: bigint | number): string {
  const n = Number(ms);
  if (!n) return "";
  return new Date(n).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}
