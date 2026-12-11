import { AgentStatus, SessionState } from "@aven/protocol";
import { HOST } from "../fleet.js";
import { kindLabel } from "../kinds/kindLabel.js";
import { basename, sessionLabel, worktreeLabel } from "../model.js";
import type { StoreState } from "../store.js";

/**
 * @ mentions and attachments of Ask Aven (DESIGN.md, "Ask Aven: mentions").
 * A mention is an item picked after "@" in the composer: it stays in the
 * text as "@label" and goes with the message as a reference the daemon
 * reads at send time. Attachments (a quoted terminal selection, a dropped
 * text file, an image) are chips above the input.
 */

/** What the daemon reads: an AssistantReference without the daemon's note. */
export interface RefInit {
  kind: string;
  machineId: string;
  id: string;
  path: string;
  label: string;
  text?: string;
}

export type MentionSection = "agents" | "worktrees" | "files" | "prs" | "machines";

export const SECTION_NAMES: Record<MentionSection, string> = {
  agents: "Agents and terminals",
  worktrees: "Worktrees and projects",
  files: "Files",
  prs: "Pull requests and checks",
  machines: "Machines",
};
const SECTION_ORDER: MentionSection[] = ["agents", "worktrees", "files", "prs", "machines"];

/** One row of the picker. */
export interface MentionItem {
  key: string;
  section: MentionSection;
  ref: RefInit;
  /** Muted text after the label: where it is, its state. */
  detail: string;
  /** An agent kind for its mark. */
  agentKind?: string;
  /** Lower first: the current place's items, then the most recent. */
  rank: number;
}

/** A mention in the composer's text: text.slice(start, end) is "@" + ref.label. */
export interface Mention {
  start: number;
  end: number;
  ref: RefInit;
}

/** An attachment chip: a reference, or an image the client holds. */
export interface Attachment {
  key: string;
  ref: RefInit;
  image?: { mediaType: string; data: Uint8Array; url: string };
}

// --- the picker's items ---

const live = (s: AgentStatus) => s !== AgentStatus.DONE && s !== AgentStatus.ERROR;
const statusWord: Partial<Record<AgentStatus, string>> = {
  [AgentStatus.STARTING]: "starting",
  [AgentStatus.WORKING]: "working",
  [AgentStatus.NEEDS_INPUT]: "needs input",
  [AgentStatus.IDLE]: "idle",
  [AgentStatus.DONE]: "done",
  [AgentStatus.ERROR]: "error",
};

/** Where the user is, for ranking: the current machine and worktree. */
export interface Here {
  machine: string;
  worktreeId: string;
}

/**
 * The picker's items from every machine's state. Items on the machine the
 * assistant runs on carry machineId ""; others name their machine.
 * assistantMachine is the machine the assistant runs on (HOST unless the
 * app is paired with a remote directly).
 */
export function mentionItems(entries: readonly { id: string; state: StoreState }[], machineName: (id: string) => string, here: Here, assistantMachine = HOST): MentionItem[] {
  const out: MentionItem[] = [];
  for (const { id: machine, state } of entries) {
    const machineId = machine === assistantMachine ? "" : machine;
    const on = machineId ? ` · ${machineName(machine)}` : "";
    const herePlace = machine === here.machine;
    const projectName = (pid: string) => state.projects.get(pid)?.name;
    const wtName = (wid: string) => {
      const w = state.worktrees.get(wid);
      return w ? worktreeLabel(w, projectName(w.projectId)) : "";
    };
    const near = (wid: string) => (herePlace && wid && wid === here.worktreeId ? 0 : herePlace ? 1 : 2);
    const ago = (ms: bigint) => 1 - Math.min(Number(ms), 4e12) / 4e12;

    for (const a of state.agents.values()) {
      const name = a.profile || kindLabel(a.kind, state.agentKinds);
      const wt = wtName(a.worktreeId);
      out.push({
        key: `agent:${machine}:${a.id}`,
        section: "agents",
        ref: { kind: "agent", machineId, id: a.id, path: "", label: wt ? `${name} · ${wt}` : name },
        detail: `${statusWord[a.status] ?? ""}${on}`,
        agentKind: a.kind,
        rank: near(a.worktreeId) * 10 + (live(a.status) ? 0 : 5) + ago(a.startedAtUnixMs),
      });
    }
    for (const s of state.sessions.values()) {
      if (s.agentId) continue; // the agent row stands for it
      const wt = wtName(s.worktreeId);
      const name = sessionLabel(s, undefined);
      out.push({
        key: `terminal:${machine}:${s.id}`,
        section: "agents",
        ref: { kind: "terminal", machineId, id: s.id, path: "", label: wt ? `${name} · ${wt}` : name },
        detail: `terminal${s.state === SessionState.EXITED ? ", exited" : ""}${on}`,
        rank: near(s.worktreeId) * 10 + 3 + (s.state === SessionState.EXITED ? 5 : 0) + ago(s.createdAtUnixMs),
      });
    }
    for (const w of state.worktrees.values()) {
      const label = worktreeLabel(w, projectName(w.projectId));
      out.push({
        key: `worktree:${machine}:${w.id}`,
        section: "worktrees",
        ref: { kind: "worktree", machineId, id: w.id, path: "", label },
        detail: `${projectName(w.projectId) ?? ""}${w.branch && w.branch !== label ? ` · ${w.branch}` : ""}${w.dirty ? " · changed" : ""}${on}`,
        rank: near(w.id) * 10 + (w.isMain ? 2 : 0),
      });
      const pr = state.prs.get(w.id)?.pullRequest;
      if (pr) {
        out.push({
          key: `pr:${machine}:${w.id}`,
          section: "prs",
          ref: { kind: "pr", machineId, id: w.id, path: "", label: `#${pr.number}` },
          detail: `${pr.title} · ${label}${pr.checksFailed ? ` · ${pr.checksFailed} failing` : ""}${on}`,
          rank: near(w.id) * 10,
        });
        for (const c of pr.unfinishedOrFailedChecks) {
          if (/^(pending|in_progress|queued)$/i.test(c.state)) continue;
          out.push({
            key: `check:${machine}:${w.id}:${c.name}`,
            section: "prs",
            ref: { kind: "check", machineId, id: w.id, path: c.name, label: `${c.name} (#${pr.number})` },
            detail: `${c.state.toLowerCase()} check · log tail${on}`,
            rank: near(w.id) * 10 + 1,
          });
        }
      }
    }
    for (const p of state.projects.values()) {
      out.push({
        key: `project:${machine}:${p.id}`,
        section: "worktrees",
        ref: { kind: "project", machineId, id: p.id, path: "", label: p.name },
        detail: `project${on}`,
        rank: (herePlace ? 15 : 25),
      });
    }
    const running = [...state.agents.values()].filter((a) => live(a.status)).length;
    out.push({
      key: `machine:${machine}`,
      section: "machines",
      ref: { kind: "machine", machineId, id: machineId, path: "", label: machineName(machine) },
      detail: `${running} running`,
      rank: herePlace ? 0 : 1,
    });
  }
  return out;
}

/** A file of the current worktree, as find_files returns it. */
export function fileItem(machineId: string, worktreeId: string, path: string, rank: number): MentionItem {
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return { key: `file:${machineId}:${worktreeId}:${path}`, section: "files", ref: { kind: "file", machineId, id: worktreeId, path, label: basename(path) }, detail: dir, rank };
}

// --- filtering ---

/**
 * Fuzzy score of query in text: every character in order, case ignored.
 * Higher is better; -1 is no match. A prefix or a word start counts more,
 * and so do characters in a row.
 */
export function fuzzyScore(query: string, text: string): number {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 0;
  const at = t.indexOf(q);
  if (at === 0) return 1000 - t.length;
  // A word start ranks the same wherever it is, so nearer and live items lead among them.
  if (at > 0) return /[\s\-_/.·#(]/.test(t[at - 1]!) ? 800 : 600 - at;
  let score = 0;
  let run = 0;
  let j = 0;
  for (let i = 0; i < t.length && j < q.length; i++) {
    if (t[i] !== q[j]) {
      run = 0;
      continue;
    }
    run++;
    score += run * 2 + (i === 0 || /[\s\-_/.·#]/.test(t[i - 1]!) ? 6 : 0);
    j++;
  }
  return j === q.length ? score : -1;
}

/** Rows per section when nothing is typed, and with a query. */
const PER_SECTION = 4;
const PER_SECTION_QUERY = 8;

/** The picker's rows for query, by section in a fixed order; each section best first. */
export function filterMentions(items: readonly MentionItem[], query: string): MentionItem[] {
  const q = query.trim();
  const scored = items
    .map((it) => ({ it, score: q ? Math.max(fuzzyScore(q, it.ref.label), it.section === "files" ? fuzzyScore(q, it.ref.path) - 50 : -1, fuzzyScore(q, `${it.ref.label} ${it.detail}`) - 100) : 0 }))
    .filter((x) => x.score >= 0);
  const out: MentionItem[] = [];
  for (const section of SECTION_ORDER) {
    const rows = scored
      .filter((x) => x.it.section === section)
      .sort((a, b) => b.score - a.score || a.it.rank - b.it.rank || a.it.ref.label.localeCompare(b.it.ref.label))
      .slice(0, q ? PER_SECTION_QUERY : PER_SECTION);
    out.push(...rows.map((x) => x.it));
  }
  return out;
}

// --- the composer's text ---

/** The "@query" being typed at the caret: its start (the "@") and the query, or null. */
export function mentionQuery(text: string, caret: number, mentions: readonly Mention[]): { start: number; query: string } | null {
  if (mentions.some((m) => caret > m.start && caret <= m.end)) return null;
  const before = text.slice(0, caret);
  const m = /(^|[\s([{"'])@([^\s@]{0,60})$/.exec(before);
  if (!m) return null;
  return { start: caret - m[2]!.length - 1, query: m[2]! };
}

/** Puts a picked item in place of "@query": "@label " and a mention over it. */
export function insertMention(text: string, mentions: readonly Mention[], at: { start: number; query: string }, ref: RefInit): { text: string; mentions: Mention[]; caret: number } {
  const token = `@${ref.label}`;
  const end = at.start + 1 + at.query.length;
  const after = text.slice(end);
  const space = after.startsWith(" ") ? "" : " ";
  const next = text.slice(0, at.start) + token + space + after;
  const delta = token.length + space.length - (end - at.start);
  const moved = mentions.map((m) => (m.start >= end ? { ...m, start: m.start + delta, end: m.end + delta } : m));
  const added: Mention = { start: at.start, end: at.start + token.length, ref };
  return { text: next, mentions: [...moved, added].sort((a, b) => a.start - b.start), caret: at.start + token.length + 1 };
}

/**
 * Keeps mentions atomic across an edit from before to after: mentions
 * before or after the changed part move with it, and one the edit touched
 * goes whole, its leftover characters too. caret is where the edit left
 * the caret; the result says where it is once leftovers are removed.
 */
export function reconcile(before: string, after: string, mentions: readonly Mention[], caret: number): { text: string; mentions: Mention[]; caret: number } {
  if (before === after || mentions.length === 0) return { text: after, mentions: [...mentions], caret };
  let p = 0;
  const max = Math.min(before.length, after.length);
  while (p < max && before[p] === after[p]) p++;
  let s = 0;
  while (s < max - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  const oldEnd = before.length - s;
  const newEnd = after.length - s;
  const delta = after.length - before.length;
  const kept: Mention[] = [];
  const cut: [number, number][] = [];
  for (const m of mentions) {
    if (m.end <= p) kept.push(m);
    else if (m.start >= oldEnd) kept.push({ ...m, start: m.start + delta, end: m.end + delta });
    else {
      if (m.start < p) cut.push([m.start, p]);
      if (m.end > oldEnd) cut.push([newEnd, newEnd + (m.end - oldEnd)]);
    }
  }
  if (cut.length === 0) return { text: after, mentions: kept, caret };
  cut.sort((a, b) => b[0] - a[0]);
  let text = after;
  let out = kept;
  for (const [a, b] of cut) {
    text = text.slice(0, a) + text.slice(b);
    const n = b - a;
    out = out.map((m) => (m.start >= b ? { ...m, start: m.start - n, end: m.end - n } : m));
    if (caret >= b) caret -= n;
    else if (caret > a) caret = a;
  }
  return { text, mentions: out, caret };
}

/**
 * Backspace or Delete at the caret: removes a whole mention when the key
 * would eat into one. Null leaves the key to the textarea.
 */
export function deleteMention(text: string, mentions: readonly Mention[], caret: number, key: "Backspace" | "Delete"): { text: string; mentions: Mention[]; caret: number } | null {
  const hit = mentions.find((m) => (key === "Backspace" ? caret > m.start && caret <= m.end : caret >= m.start && caret < m.end));
  if (!hit) return null;
  const n = hit.end - hit.start;
  return {
    text: text.slice(0, hit.start) + text.slice(hit.end),
    mentions: mentions.filter((m) => m !== hit).map((m) => (m.start >= hit.end ? { ...m, start: m.start - n, end: m.end - n } : m)),
    caret: hit.start,
  };
}

/** The references a message carries: its mentions (once each), then the attachments. */
export function messageRefs(mentions: readonly Mention[], attachments: readonly Attachment[]): RefInit[] {
  const seen = new Set<string>();
  const out: RefInit[] = [];
  for (const r of [...mentions.map((m) => m.ref), ...attachments.filter((a) => !a.image).map((a) => a.ref)]) {
    const k = `${r.kind}\u0000${r.machineId}\u0000${r.id}\u0000${r.path}\u0000${r.text ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

/** Kinds that are mentions (inline in the text); the rest are attachment chips. */
export const MENTION_KINDS = new Set(["agent", "terminal", "worktree", "project", "file", "pr", "check", "machine"]);

/** A reference as a bubble shows it (an AssistantReference, or what is being sent). */
export interface RefView {
  kind: string;
  label: string;
  note?: string;
  text?: string;
}

export type Segment<R extends RefView = RefView> = { text: string } | { text: string; ref: R };

/**
 * A sent message's text split at its mentions ("@label" of a mention
 * reference), for the bubble's inline chips. Each reference marks its
 * first occurrence not yet used.
 */
export function messageSegments<R extends RefView>(text: string, refs: readonly R[]): Segment<R>[] {
  const marks: { start: number; end: number; ref: { text: string; ref: R } }[] = [];
  for (const r of refs) {
    if (!MENTION_KINDS.has(r.kind) || !r.label) continue;
    const token = `@${r.label}`;
    let from = 0;
    for (;;) {
      const at = text.indexOf(token, from);
      if (at < 0) break;
      if (!marks.some((m) => at < m.end && at + token.length > m.start)) {
        marks.push({ start: at, end: at + token.length, ref: { text: token, ref: r } });
        break;
      }
      from = at + 1;
    }
  }
  marks.sort((a, b) => a.start - b.start);
  const out: Segment<R>[] = [];
  let at = 0;
  for (const m of marks) {
    if (m.start > at) out.push({ text: text.slice(at, m.start) });
    out.push(m.ref);
    at = m.end;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}

/** References shown as chips under a sent message: attachments, and mentions not found in the text. */
export function chipRefs<R extends RefView>(text: string, refs: readonly R[]): R[] {
  const inline = new Set(messageSegments(text, refs).flatMap((s) => ("ref" in s ? [s.ref] : [])));
  return refs.filter((r) => !inline.has(r));
}

// --- attachments from the clipboard or a drop ---

export const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 3840 * 1024;
export const MAX_TEXT_FILE_BYTES = 256 * 1024;
const TEXT_EXT = /\.(txt|md|markdown|json|jsonc|ya?ml|toml|ini|cfg|conf|env\.example|csv|tsv|log|xml|html?|css|scss|less|js|jsx|mjs|cjs|ts|tsx|go|rs|py|rb|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|sql|graphql|proto|lua|dart|ex|exs|erl|hs|ml|scala|clj|vue|svelte|diff|patch|gitignore|dockerfile|makefile)$/i;

/** A dropped or pasted file as an attachment, or why it cannot be one. */
export async function fileAttachment(f: File, images: number): Promise<Attachment | { error: string }> {
  const key = `${f.name}:${f.size}:${f.lastModified}:${Math.random().toString(36).slice(2, 8)}`;
  if (f.type.startsWith("image/")) {
    if (!IMAGE_TYPES.has(f.type)) return { error: `${f.name || "This image"} is ${f.type}: only PNG, JPEG, GIF and WebP images can be attached.` };
    if (images >= MAX_IMAGES) return { error: `At most ${MAX_IMAGES} images per message.` };
    if (f.size > MAX_IMAGE_BYTES) return { error: `${f.name || "The image"} is ${mib(f.size)}: images can be up to 3.75 MiB.` };
    const data = new Uint8Array(await f.arrayBuffer());
    const name = f.name || `image.${f.type.split("/")[1]}`;
    return { key, ref: { kind: "image", machineId: "", id: "", path: "", label: name }, image: { mediaType: f.type, data, url: URL.createObjectURL(f) } };
  }
  if (!(f.type.startsWith("text/") || f.type === "application/json" || TEXT_EXT.test(f.name))) return { error: `${f.name} is not a text file or an image, so it cannot be attached.` };
  if (f.size > MAX_TEXT_FILE_BYTES) return { error: `${f.name} is ${mib(f.size)}: text files can be up to 256 KiB.` };
  const text = await f.text();
  if (text.includes("\u0000")) return { error: `${f.name} looks binary, so it cannot be attached.` };
  return { key, ref: { kind: "file", machineId: "", id: "", path: f.name, label: f.name, text } };
}

const mib = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MiB` : `${Math.ceil(n / 1024)} KiB`);

/** A quoted terminal selection and its terminal, for "Ask Aven about this". */
export function selectionAttachments(selection: string, terminal: RefInit | null): Attachment[] {
  const text = selection.replace(/\s+$/, "");
  const lines = text.split("\n").length;
  const out: Attachment[] = [{ key: `sel:${Date.now()}`, ref: { kind: "selection", machineId: terminal?.machineId ?? "", id: terminal?.id ?? "", path: "", label: `Selection (${lines} ${lines === 1 ? "line" : "lines"})`, text } }];
  if (terminal) out.push({ key: `term:${terminal.machineId}:${terminal.id}`, ref: terminal });
  return out;
}
