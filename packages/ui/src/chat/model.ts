import { AgentStatus, ChatRole, type AgentChat, type AgentChatState, type ChatMessage, type ChatPanel } from "@aven/protocol";
import { INTERRUPTED } from "../notifications.js";

/** Agent kinds whose transcripts the daemon reads as a chat (chat.proto). */
export function chatSupported(kind: string | undefined): boolean {
  return kind === "claude-code" || kind === "codex";
}

/**
 * What a chat holds: messages by index (sparse below `first`), the transcript's count, the agent's state, and the
 * panels copied from its terminal (run_agent_chat_panel; the daemon keeps them, so they outlive the view).
 */
export interface ChatData {
  messages: ChatMessage[];
  total: number;
  state: AgentChatState | null;
  panels: ChatPanel[];
}

export const emptyChat: ChatData = { messages: [], total: 0, state: null, panels: [] };

/**
 * Applies one agent_chat frame: messages merge by index (a later copy replaces), `replace` drops what was held. A
 * frame with panels holds all of them; panels belong to the agent, not its transcript, so `replace` keeps them.
 */
export function applyFrame(prev: ChatData, f: AgentChat): ChatData {
  const base = f.replace ? emptyChat : prev;
  const byIndex = new Map(base.messages.map((m) => [m.index, m]));
  for (const m of f.messages) byIndex.set(m.index, m);
  const messages = [...byIndex.values()].sort((a, b) => a.index - b.index);
  const panels = f.panels?.length ? mergePanels([], f.panels) : prev.panels;
  return { messages, total: Math.max(f.total, messages.length ? messages.at(-1)!.index + 1 : 0), state: f.state ?? base.state, panels };
}

/** Panels by time, each copy once (the call's answer and the stream's frame carry the same one). */
export function mergePanels(held: readonly ChatPanel[], add: readonly ChatPanel[]): ChatPanel[] {
  const key = (p: ChatPanel) => `${p.command} ${p.atUnixMs}`;
  const byKey = new Map(held.map((p) => [key(p), p]));
  for (const p of add) byKey.set(key(p), p);
  return [...byKey.values()].sort((a, b) => Number(a.atUnixMs - b.atUnixMs));
}

/** The time a block starts at (its message's, its first step's); 0 when the transcript gave none. */
function blockAt(b: Block): number {
  return Number(b.kind === "message" ? b.message.atUnixMs : (b.steps[0]?.atUnixMs ?? 0n));
}

/** A row of the log: a block of the transcript or a copied panel, placed by time among them. */
export type Row = { kind: "block"; block: Block; i: number } | { kind: "panel"; panel: ChatPanel };

/**
 * The log's rows: each panel before the first block written after it (blocks without a time keep their place), the
 * rest after the last block.
 */
export function withPanels(bs: readonly Block[], panels: readonly ChatPanel[]): Row[] {
  const out: Row[] = [];
  let p = 0;
  bs.forEach((block, i) => {
    const at = blockAt(block);
    while (at && p < panels.length && Number(panels[p]!.atUnixMs) < at) out.push({ kind: "panel", panel: panels[p++]! });
    out.push({ kind: "block", block, i });
  });
  while (p < panels.length) out.push({ kind: "panel", panel: panels[p++]! });
  return out;
}

/** Older messages from read_agent_chat, put before what is held. */
export function prependOlder(prev: ChatData, older: readonly ChatMessage[]): ChatData {
  return applyFrame(prev, { messages: [...older], total: prev.total, replace: false, panels: [] } as unknown as AgentChat);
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

/**
 * The conversation as shown. A message taken back (stopped before any reply) has left it; the transcript drops it
 * later. A stop in the middle of a reply or a step reads as one at once: Claude Code (2.1.357) may write its record of
 * it only with the next message, so until then `stopped` asks for the notice and the steps cut off are marked here.
 */
export function shownMessages(messages: readonly ChatMessage[], st: AgentChatState | null): { messages: readonly ChatMessage[]; stopped: boolean } {
  const back = st?.takenBackIndex;
  if (back !== undefined) return { messages: messages.filter((m) => m.index !== back), stopped: false };
  const last = messages.at(-1);
  if (st?.status !== AgentStatus.IDLE || st.statusDetail !== INTERRUPTED || (last?.role !== ChatRole.TOOL && last?.role !== ChatRole.ASSISTANT)) {
    return { messages, stopped: false };
  }
  const from = messages.findLastIndex((m) => m.role !== ChatRole.TOOL) + 1;
  return { messages: messages.map((m, i) => (i >= from && m.tool && !m.tool.done ? { ...m, tool: { ...m.tool, done: true, stopped: true } } : m)), stopped: true };
}

/** A step's row: the verb column ("Ran", "Edited") and what it acted on ("go test ./..."). */
export interface StepParts {
  verb: string;
  target: string;
  /** The target is something to type or copy (a path, a command, a pattern): set in the code font. */
  code: boolean;
}

const CODE_VERBS = new Set(["Ran", "Read", "Edited", "Wrote", "Searched", "Listed", "Viewed", "Fetched"]);

export function isSubagent(name: string): boolean {
  return name === "Task" || name === "Agent";
}

/** Splits a step's one-line summary ("Ran go test ./...", "Searched for refreshToken") into its row's columns. */
export function stepParts(summary: string, toolName = ""): StepParts {
  if (isSubagent(toolName)) return { verb: "Agent", target: summary.replace(/^Ran a sub-agent:\s*/, ""), code: false };
  const m = /^(\w+)\s+(.*)$/s.exec(summary.trim());
  if (!m) return { verb: summary, target: "", code: false };
  const verb = m[1]!;
  let target = m[2]!;
  if (verb === "Searched") target = target.replace(/^(the web )?for\s+/, "");
  if (verb === "Used" || verb === "Updated" || verb === "Proposed" || verb === "Asked" || verb === "Stopped" || verb === "Typed") {
    return { verb, target, code: false };
  }
  return { verb, target, code: CODE_VERBS.has(verb) };
}

/** Per-kind counts of a run of steps, in the order they first ran: "Read 2 · Searched 1 · Edited 2 · Ran 1". */
export function stepCounts(steps: readonly ChatMessage[]): string {
  const counts = new Map<string, number>();
  for (const s of steps) {
    const v = stepParts(s.tool?.summary ?? "", s.tool?.name).verb;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return [...counts].map(([v, n]) => `${v} ${n}`).join(" · ");
}

/** "45s", "1m 12s", "2m 05s", "1h 04m": how long a run of steps took. */
export function duration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** A running timer: "0:24", "12:05", "1:02:03". */
export function timer(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * How long a run of steps took: from its first step to what came after it (else its last step). 0 when unknown. A
 * message sent while the agent worked comes after steps later than its own time.
 */
export function stepsTook(steps: readonly ChatMessage[], next: ChatMessage | undefined): number {
  const from = Number(steps[0]?.atUnixMs ?? 0);
  const to = Math.max(Number(next?.atUnixMs ?? 0), Number(steps.at(-1)?.atUnixMs ?? 0));
  return from && to > from ? to - from : 0;
}

export type DiffLine = { kind: "add" | "del" | "ctx" | "hunk" | "file"; text: string };
export interface Diff {
  lines: DiffLine[];
  added: number;
  removed: number;
}

const EDIT_TOOLS = new Set(["Edit", "MultiEdit"]);
const WRITE_TOOLS = new Set(["Write", "NotebookEdit"]);

/**
 * An edit's change as diff lines, from the step's input as the daemon writes it (chat/tools.go): Edit and MultiEdit
 * are the file's path then "- old" / "+ new" lines; Write is the path then the content (all added); Codex's
 * apply_patch is its patch (files, @@ hunks, +, -, context). Null for other tools.
 */
export function stepDiff(name: string, input: string): Diff | null {
  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  const push = (kind: DiffLine["kind"], text: string) => {
    if (kind === "add") added++;
    if (kind === "del") removed++;
    lines.push({ kind, text });
  };
  if (EDIT_TOOLS.has(name) || WRITE_TOOLS.has(name)) {
    const body = input.split("\n").slice(1);
    for (const l of body) {
      if (l === "… (cut)") push("ctx", l);
      else if (WRITE_TOOLS.has(name)) push("add", l);
      else if (l.startsWith("- ") || l === "-") push("del", l.slice(2));
      else if (l.startsWith("+ ") || l === "+") push("add", l.slice(2));
      else push("ctx", l);
    }
    return { lines, added, removed };
  }
  if (name === "apply_patch") {
    for (const l of input.split("\n")) {
      const file = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(l);
      if (file) push("file", file[1]!);
      else if (l.startsWith("*** ")) continue;
      else if (l.startsWith("@@")) push("hunk", l);
      else if (l.startsWith("+")) push("add", l.slice(1));
      else if (l.startsWith("-")) push("del", l.slice(1));
      else push("ctx", l.startsWith(" ") ? l.slice(1) : l);
    }
    return { lines, added, removed };
  }
  return null;
}

/** A file a step read or changed: its path as the CLI gave it, and the lines the step added first. */
export interface StepFile {
  path: string;
  find?: string | undefined;
}

const PATH_TOOLS = new Set(["Read", "Edit", "MultiEdit", "Write", "NotebookEdit", "LS", "view_image"]);
/** Lines of an edit to look for in the file. */
const FIND_LINES = 12;

/** The first run of added lines, else (only removals) nothing: where the step's edit is in the file. */
function firstAdded(lines: readonly DiffLine[]): string | undefined {
  const from = lines.findIndex((l) => l.kind === "add" && l.text.trim());
  if (from < 0) return undefined;
  const rest = lines.slice(from);
  const n = rest.findIndex((l) => l.kind !== "add");
  return rest
    .slice(0, Math.min(n < 0 ? rest.length : n, FIND_LINES))
    .map((l) => l.text)
    .join("\n");
}

/** The files a step names, from its input (chat/tools.go writes the path first; a patch names each file). */
export function stepFiles(name: string, input: string): StepFile[] {
  if (name === "apply_patch") {
    const lines = stepDiff(name, input)!.lines;
    return lines.flatMap((l, i) => {
      if (l.kind !== "file") return [];
      const rest = lines.slice(i + 1);
      const end = rest.findIndex((x) => x.kind === "file");
      return [{ path: l.text.trim(), find: firstAdded(end < 0 ? rest : rest.slice(0, end)) }];
    });
  }
  const path = input.split("\n", 1)[0]!.trim();
  if (!PATH_TOOLS.has(name) || !path) return [];
  // A new file is all added lines: it opens at its top.
  return [{ path, find: EDIT_TOOLS.has(name) ? firstAdded(stepDiff(name, input)!.lines) : undefined }];
}

/** A row's target ("x.go and x_test.go", "a.go and 2 more") split where it names the step's files. */
export function targetParts(target: string, files: readonly StepFile[]): { text: string; file?: StepFile }[] {
  const out: { text: string; file?: StepFile }[] = [];
  let at = 0;
  for (const file of files) {
    const base = file.path.replace(/\/+$/, "").split("/").pop() ?? "";
    const i = base ? target.indexOf(base, at) : -1;
    if (i < 0) continue;
    if (i > at) out.push({ text: target.slice(at, i) });
    out.push({ text: base, file });
    at = i + base.length;
  }
  if (at < target.length) out.push({ text: target.slice(at) });
  return out;
}

/** Command output cut to its first `n` lines, with how many more there are. */
export function outputHead(text: string, n = 10): { head: string; more: number } {
  const lines = text.split("\n");
  if (lines.length <= n + 1) return { head: text, more: 0 };
  return { head: lines.slice(0, n).join("\n"), more: lines.length - n };
}

/** "exit 1" from a failed command's output ("Exit code 1", "Process exited with code 1"), else "". */
export function exitCode(output: string): string {
  const m = /(?:^Exit code|exited with code) (\d+)/m.exec(output);
  return m ? `exit ${m[1]}` : "";
}

/** A user message's text without Claude Code's "[Image #1]" marks, when its images show beside it. */
export function withoutImageMarks(text: string): string {
  return text.replace(/\s*\[Image #\d+\]\s*/g, " ").trim();
}

/** "image, 1280×800" for an image reference. */
export function imageMeta(w: number, h: number): string {
  return w && h ? `image, ${w}×${h}` : "image";
}

// --- Model, effort, permission mode (AgentChatState.model / effort / permission_mode) ---

const FAMILIES: Record<string, string> = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", fable: "Fable" };

/** The model as people say it: "claude-opus-5-5" → "Opus 5.5", "opus" → "Opus"; a name the CLI printed passes through. */
export function modelLabel(model: string): string {
  const m = model.trim();
  if (!m) return "";
  const id = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/i.exec(m);
  if (id && FAMILIES[id[1]!.toLowerCase()]) return `${FAMILIES[id[1]!.toLowerCase()]} ${id[2]}${id[3] ? `.${id[3]}` : ""}`;
  const old = /^claude-(\d+)-(\d+)-([a-z]+)/i.exec(m);
  if (old && FAMILIES[old[3]!.toLowerCase()]) return `${FAMILIES[old[3]!.toLowerCase()]} ${old[1]}.${old[2]}`;
  if (FAMILIES[m.toLowerCase()]) return FAMILIES[m.toLowerCase()]!;
  return m;
}

/** The family of a model id or label ("opus"), "" when it is none of Claude's. */
export function modelFamily(model: string): string {
  const l = model.toLowerCase();
  return Object.keys(FAMILIES).find((f) => l.includes(f)) ?? "";
}

export const EFFORTS = [
  { id: "low", label: "Low", short: "Low" },
  { id: "medium", label: "Medium", short: "Med" },
  { id: "high", label: "High", short: "High" },
  { id: "xhigh", label: "XHigh", short: "XHigh" },
  { id: "max", label: "Max", short: "Max" },
] as const;

/** "Medium" for "medium"; Codex's "minimal" → "Minimal". */
export function effortLabel(effort: string): string {
  const e = EFFORTS.find((x) => x.id === effort);
  return e ? e.label : effort ? effort[0]!.toUpperCase() + effort.slice(1) : "";
}

export const PERMISSION_MODES = [
  { id: "default", label: "Ask" },
  { id: "acceptEdits", label: "Edits" },
  { id: "auto", label: "Auto" },
  { id: "plan", label: "Plan" },
] as const;

export function permissionLabel(mode: string): string {
  if (mode === "bypassPermissions") return "Skip permissions";
  return PERMISSION_MODES.find((p) => p.id === mode)?.label ?? mode;
}

/** The composer's label: "Opus 5.5 · Medium" (no word "effort"); "" when the transcript names no model yet. */
export function modeText(s: AgentChatState | null): string {
  if (!s?.model) return "";
  const e = effortLabel(s.effort);
  return e ? `${modelLabel(s.model)} · ${e}` : modelLabel(s.model);
}

/** Its accessible name: "Model Opus 5.5, effort Medium. Change". */
export function modeAria(s: AgentChatState | null, canChange: boolean): string {
  if (!s?.model) return "Model";
  const e = effortLabel(s.effort);
  return `Model ${modelLabel(s.model)}${e ? `, effort ${e}` : ""}${s.permissionMode ? `, permissions ${permissionLabel(s.permissionMode)}` : ""}.${canChange ? " Change" : ""}`;
}

/** A prompt's choice that takes typed words ("No, and tell Claude what to do differently", "Type something"). */
export function typedOption<T extends { label: string; freeText?: boolean }>(options: readonly T[]): T | undefined {
  return options.find((o) => o.freeText) ?? options.find((o) => /tell .+ what to do|type something|something else|other answer/i.test(o.label));
}

/** A menu's bare free-text choice ("Type something else"): the composer is that path, so it gets no button. */
export function isFreeText(o: { label: string; freeText?: boolean }): boolean {
  return Boolean(o.freeText) || /^(type something( else)?|something else)\.?$/i.test(o.label);
}

/** What a permission prompt asks, from the status detail "Allow Bash: rm -rf build": the action and its argument. */
export function askParts(detail: string): { action: string; arg: string } | null {
  const m = /^Allow (\w+)(?:: (.*))?$/s.exec(detail.trim());
  if (!m) return null;
  const tool = m[1]!;
  const arg = m[2] ?? "";
  const action =
    tool === "Bash" ? "wants to run" : /^(Edit|MultiEdit|Write|NotebookEdit)$/.test(tool) ? "wants to edit" : tool === "WebFetch" ? "wants to fetch" : `wants to use ${tool}`;
  return { action, arg };
}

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


/** Input sent from this client, shown until the transcript records it. */
export interface Pending {
  id: number;
  text: string;
  at: number;
  failed?: string;
  /** Object URLs of the images sent with it. */
  images?: string[];
}

/**
 * Drops pending messages the transcript now holds: the same text as a user message at or after they were sent, or
 * failing that, the next user message the CLI recorded after the send. The CLI may record it changed (Claude Code wraps
 * a paste in pasted_content tags, Codex may trim it), and a pending message no transcript entry matches must not sit
 * under the replies forever.
 */
export function settlePending(pending: readonly Pending[], messages: readonly ChatMessage[]): Pending[] {
  if (pending.length === 0) return pending as Pending[];
  const users = messages.filter((m) => m.role === ChatRole.USER);
  const used = new Set<number>();
  const after = (m: ChatMessage, p: Pending) => !used.has(m.index) && Number(m.atUnixMs) >= p.at - 60_000;
  const same = (m: ChatMessage, p: Pending) => {
    const a = norm(withoutImageMarks(m.text).replace(PASTED, ""));
    const b = norm(p.text);
    return a === b || (b.length >= 20 && a.includes(b));
  };
  // Text matches first, so a message typed in the terminal meanwhile does not settle the wrong one.
  const left = pending.filter((p) => {
    if (p.failed) return true;
    const hit = users.find((m) => after(m, p) && same(m, p) && (!p.images?.length || m.images.length > 0));
    if (hit) used.add(hit.index);
    return !hit;
  });
  return left.filter((p) => {
    if (p.failed) return true;
    const hit = users.find((m) => after(m, p) && Number(m.atUnixMs) >= p.at - 2_000);
    if (hit) used.add(hit.index);
    return !hit;
  });
}

const PASTED = /<\/?pasted_content(?: id="[^"]*")?>/g;

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Bytes for the terminal: the composer's text, Escape (stop), an option's number. */
export const ESC = new Uint8Array([0x1b]);
export function encode(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

/** How long a background shell has run, as a list says it: "45s", "12 min", "1h 04m". */
export function runningFor(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return `${Math.max(1, Math.floor(ms / 1000))}s`;
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** The last line of a command's output that says something. */
export function lastLine(text: string): string {
  return text.trimEnd().split("\n").at(-1)!.trim();
}

const AUDIENCES: Record<string, string> = { owner: "private", users: "shared with people", org: "shared with the organization", public: "public" };

/** "Updated 11:46 · private", "Dec 29 · private": when this chat last published an artifact, and who could open it. */
export function artifactMeta(a: { updatedAtUnixMs: bigint; audience: string }, now: number): string {
  const at = new Date(Number(a.updatedAtUnixMs));
  const when = !Number(a.updatedAtUnixMs)
    ? ""
    : at.toDateString() === new Date(now).toDateString()
      ? `Updated ${clock(a.updatedAtUnixMs)}`
      : at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return [when, AUDIENCES[a.audience] ?? ""].filter(Boolean).join(" · ");
}

/** "14:05" for a message time, "" when unknown. */
export function clock(ms: bigint | number): string {
  const n = Number(ms);
  if (!n) return "";
  return new Date(n).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}
