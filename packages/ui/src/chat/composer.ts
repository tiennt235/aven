import { ChatCommandKind, type ChatCommandInfo, type FoundFile } from "@aven/protocol";
import { fuzzyScore, mentionQuery } from "../assistant/mentions.js";

// --- "/" commands ---

/** The command being typed: the composer holds "/" and a name (no space yet) and the caret is in it. */
export function slashQuery(text: string, caret: number): string | null {
  // Only while the caret is in the first word: "/mod|" asks, "/model |" (arguments) does not.
  const m = /^\/([^\s/]*)$/.exec(text.slice(0, caret));
  return m ? m[1]! : null;
}

/** Most rows the menus show. */
export const MENU_ROWS = 50;

/**
 * The "/" menu's rows for query, as the CLI matches them: a name that starts with it first, then a word of the name
 * ("review" → security-review, "design" → frontend-design:frontend-design), then the description; built-ins before
 * skills and custom commands at the same rank, each kept in the daemon's order. Nothing typed lists them all.
 */
export function filterCommands(commands: readonly ChatCommandInfo[], query: string): ChatCommandInfo[] {
  const q = query.toLowerCase();
  if (!q) return commands.slice(0, MENU_ROWS * 4);
  const scored: { c: ChatCommandInfo; score: number; i: number }[] = [];
  commands.forEach((c, i) => {
    const name = c.name.toLowerCase();
    let score = -1;
    if (name.startsWith(q)) score = 3;
    else if (name.split(/[-:_]/).some((w) => w.startsWith(q))) score = 2;
    else if (fuzzyScore(q, name) >= 0 && q.length >= 2 && name.includes(q)) score = 1.5;
    else if (q.length >= 3 && c.description.toLowerCase().includes(q)) score = 1;
    if (score >= 0) scored.push({ c, score, i });
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return scored.slice(0, MENU_ROWS).map((x) => x.c);
}

/** The text a picked command leaves in the composer: "/name " (Enter then sends it, with or without arguments). */
export function commandText(c: ChatCommandInfo): string {
  return `/${c.name} `;
}

/** A row's source label: nothing for built-ins, else where it comes from. */
export function sourceLabel(source: string): string {
  switch (source) {
    case "built-in":
      return "";
    case "project":
      return "project";
    case "user":
      return "user";
    case "skill":
      return "skill";
    case "claude.ai":
      return "claude.ai";
    case "plugin":
      return "plugin";
    case "prompt":
      return "prompt";
    default:
      return source;
  }
}

/**
 * What the chat does with a message that is one slash command (docs/chat.md "Slash commands"):
 * - `mode`: /model or /effort without arguments open Aven's own model popover (Claude Code; the CLI's picker waits
 *   for keys and records nothing);
 * - `snapshot`: a read-only panel (the list marks it: /usage, /cost, /status, /stats, /help) is copied from the
 *   terminal into the chat (run_agent_chat_panel), which opens it, reads it and closes it;
 * - `terminal`: a command that draws an interactive panel is sent, and the terminal is shown, where the panel waits;
 * - `send`: everything else is sent as typed (output commands then show their result in the chat).
 */
export type CommandAction = "send" | "mode" | "snapshot" | "terminal";

export function commandAction(text: string, commands: readonly ChatCommandInfo[], agentKind: string): { action: CommandAction; name: string; args: string } {
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return { action: "send", name: "", args: "" };
  const name = m[1]!.toLowerCase();
  const args = (m[2] ?? "").trim();
  const claude = agentKind === "claude-code";
  if (claude && (name === "model" || name === "effort") && !args) return { action: "mode", name, args };
  const c = commands.find((x) => x.name.toLowerCase() === name);
  if (claude && c?.snapshot && !args) return { action: "snapshot", name, args };
  // A panel with arguments may not open one (/model sonnet, /effort high, /autocompact 300k): send those.
  if (c?.kind === ChatCommandKind.PANEL && (!args || !c.args)) return { action: "terminal", name, args };
  return { action: "send", name, args };
}

// --- "@" files ---

/** The "@path" being typed at the caret (anywhere in the text): where its "@" is and the query. */
export function fileQuery(text: string, caret: number): { start: number; query: string } | null {
  return mentionQuery(text, caret, []);
}

export interface FileRow {
  path: string;
  dir: boolean;
}

/**
 * The "@" picker's rows: the daemon's fuzzy file results (best first), with the folders on their paths whose name
 * holds the query: folders named like it lead, others follow the files.
 */
export function fileRows(found: readonly FoundFile[], query: string, limit = 30): FileRow[] {
  const q = query.toLowerCase().replace(/\/$/, "");
  const files: FileRow[] = found.map((f) => ({ path: f.path, dir: false }));
  if (!q) return files.slice(0, limit);
  const dirs = new Map<string, number>();
  for (const f of found) {
    const parts = f.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const base = parts[i - 1]!.toLowerCase();
      if (dirs.has(dir)) continue;
      if (base.startsWith(q)) dirs.set(dir, 2);
      else if (base.includes(q) || (q.includes("/") && dir.toLowerCase().includes(q))) dirs.set(dir, 1);
    }
  }
  const byRank = (r: number) =>
    [...dirs]
      .filter(([, v]) => v === r)
      .map(([d]) => d)
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
      .slice(0, 4)
      .map((path) => ({ path, dir: true }));
  return [...byRank(2), ...files, ...byRank(1)].slice(0, limit);
}

/** The composer's text with "@query" replaced by "@path " ("@dir/ " for a folder, quoted when it has spaces). */
export function insertFile(text: string, at: { start: number; query: string }, row: FileRow): { text: string; caret: number } {
  const p = row.dir ? `${row.path}/` : row.path;
  const token = /\s/.test(p) ? `@"${p}" ` : `@${p} `;
  const end = at.start + 1 + at.query.length;
  const rest = text.slice(end).replace(/^ /, "");
  return { text: text.slice(0, at.start) + token + rest, caret: at.start + token.length };
}

/** A path as a row shows it: the name, then its folder muted. */
export function pathParts(path: string): { name: string; dir: string } {
  const i = path.lastIndexOf("/");
  return i < 0 ? { name: path, dir: "" } : { name: path.slice(i + 1), dir: path.slice(0, i) };
}

// --- the context ring ---

/** "42.9k", "400k", "1.2M", "768". */
export function tokens(n: number): string {
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 1000) return `${trim(n / 1000)}k`;
  return String(Math.round(n));
}

function trim(x: number): string {
  return x >= 100 ? String(Math.round(x)) : x.toFixed(1).replace(/\.0$/, "");
}

export type RingLevel = "ok" | "warn" | "high";

export interface ContextUse {
  used: number;
  window: number;
  buffer: number;
  /** Percent of the window used, 0 to 100. */
  percent: number;
  free: number;
  /** Where it auto-compacts: the window less the buffer. */
  compactAt: number;
  level: RingLevel;
}

/**
 * The context in use against the window it compacts at (AgentChatState.context_*), null when unknown. The ring turns
 * warning from 70% and danger within 10 points of the auto-compact point.
 */
export function contextUse(s: { contextTokens: bigint; contextWindow: bigint; autocompactBuffer: bigint } | null): ContextUse | null {
  if (!s) return null;
  const used = Number(s.contextTokens);
  const window = Number(s.contextWindow);
  if (!used || !window) return null;
  const buffer = Number(s.autocompactBuffer);
  const percent = Math.min(100, Math.max(0, (used / window) * 100));
  const compactAt = Math.max(0, window - buffer);
  const compactPct = (compactAt / window) * 100;
  const level: RingLevel = buffer && percent >= compactPct - 10 ? "high" : percent >= 90 ? "high" : percent >= 70 ? "warn" : "ok";
  return { used, window, buffer, percent, free: Math.max(0, window - used), compactAt, level };
}
