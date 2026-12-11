// Form state for one agent profile, and conversion to and from the
// protocol message. Lists are edited one item per line (tool patterns such
// as "Bash(git *)" contain spaces); maps as KEY=VALUE lines.
import { AgentPermission, type AgentProfile, type AvenClient } from "@aven/protocol";

/** What save_agent_profile accepts. */
export type ProfileInit = Parameters<AvenClient["saveAgentProfile"]>[0];

export const KINDS = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "shell", label: "Shell command" },
] as const;

/** The display name of an agent kind id (one helper for the whole UI). */
export { kindLabel } from "../kinds/kindLabel.js";

/** Claude Code's --permission-mode choices (claude --help). */
export const CLAUDE_PERMISSION_MODES = ["acceptEdits", "auto", "bypassPermissions", "dontAsk", "manual", "plan"];

export const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

export interface McpDraft {
  name: string;
  transport: "stdio" | "remote";
  command: string;
  /** One argument per line. */
  args: string;
  /** KEY=VALUE lines. */
  env: string;
  url: string;
  /** Name=value lines. */
  headers: string;
  /** Kept in the file, not given to the CLI. */
  disabled: boolean;
}

/** The Permission picker's values; "" follows the machine (or the file's permission_mode). */
export type PermissionChoice = "" | "ask" | "accept-edits" | "auto" | "full";

const PERM_TO: Record<PermissionChoice, AgentPermission> = {
  "": AgentPermission.UNSPECIFIED,
  ask: AgentPermission.ASK,
  "accept-edits": AgentPermission.ACCEPT_EDITS,
  auto: AgentPermission.AUTO,
  full: AgentPermission.FULL,
};

export const permissionChoice = (p: AgentPermission): PermissionChoice =>
  (Object.keys(PERM_TO) as PermissionChoice[]).find((k) => PERM_TO[k] === p) ?? "";
export const permissionValue = (c: PermissionChoice): AgentPermission => PERM_TO[c];

export interface ProfileDraft {
  name: string;
  description: string;
  kind: string;
  model: string;
  systemPrompt: string;
  initialPrompt: string;
  allowedTools: string;
  disallowedTools: string;
  permissionMode: string;
  /** skip_permissions: "" follows the machine setting (or permission_mode), else on or off. */
  skipPermissions: "" | "on" | "off";
  extraArgs: string;
  env: string;
  newWorktree: boolean;
  mcp: McpDraft[];
  soul: string;
  permission: PermissionChoice;
  skills: string[];
  memory: boolean;
}

export function emptyDraft(): ProfileDraft {
  return {
    name: "",
    description: "",
    kind: "claude-code",
    model: "",
    systemPrompt: "",
    initialPrompt: "",
    allowedTools: "",
    disallowedTools: "",
    permissionMode: "",
    skipPermissions: "",
    extraArgs: "",
    env: "",
    newWorktree: false,
    mcp: [],
    soul: "",
    permission: "",
    skills: [],
    memory: false,
  };
}

export function emptyMcp(): McpDraft {
  return { name: "", transport: "stdio", command: "", args: "", env: "", url: "", headers: "", disabled: false };
}

const lines = (xs: readonly string[]) => xs.join("\n");
const kvLines = (m: Record<string, string>) =>
  Object.keys(m)
    .sort()
    .map((k) => `${k}=${m[k]}`)
    .join("\n");

export function toDraft(p: AgentProfile): ProfileDraft {
  return {
    name: p.name,
    description: p.description,
    kind: p.kind,
    model: p.model,
    systemPrompt: p.systemPrompt,
    initialPrompt: p.initialPrompt,
    allowedTools: lines(p.allowedTools),
    disallowedTools: lines(p.disallowedTools),
    permissionMode: p.permissionMode,
    skipPermissions: p.skipPermissions === undefined ? "" : p.skipPermissions ? "on" : "off",
    extraArgs: lines(p.extraArgs),
    env: kvLines(p.env),
    newWorktree: p.newWorktree,
    soul: p.soul,
    permission: permissionChoice(p.permission),
    skills: [...p.skills],
    memory: p.memory,
    mcp: Object.keys(p.mcpServers)
      .sort()
      .map((name) => {
        const s = p.mcpServers[name]!;
        return {
          name,
          transport: s.url ? "remote" : "stdio",
          command: s.command,
          args: lines(s.args),
          env: kvLines(s.env),
          url: s.url,
          headers: kvLines(s.headers),
          disabled: s.disabled,
        };
      }),
  };
}

/** Non-empty trimmed lines. */
export function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Parses KEY=VALUE lines; lines without "=" or with an empty key go to bad. */
export function parseKV(text: string): { map: Record<string, string>; bad: string[] } {
  const map: Record<string, string> = {};
  const bad: string[] = [];
  for (const line of splitLines(text)) {
    const i = line.indexOf("=");
    if (i <= 0) bad.push(line);
    else map[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return { map, bad };
}

/**
 * Converts a draft to a profile, or returns the problems a user can fix
 * before saving. The daemon validates again.
 */
export function fromDraft(d: ProfileDraft): { profile: ProfileInit; problems: string[] } {
  const problems: string[] = [];
  const name = d.name.trim();
  if (!NAME_RE.test(name)) problems.push("Name: lower-case letters, digits and dashes, starting with a letter or digit.");
  const env = parseKV(d.env);
  if (env.bad.length) problems.push(`Environment: not KEY=VALUE: ${env.bad.join(", ")}`);

  const mcpServers: NonNullable<ProfileInit["mcpServers"]> = {};
  for (const m of d.mcp) {
    const n = m.name.trim();
    if (!n) {
      problems.push("MCP server: name is required.");
      continue;
    }
    if (mcpServers[n]) problems.push(`MCP server ${n}: listed twice.`);
    if (m.transport === "remote") {
      const headers = parseKV(m.headers);
      if (!m.url.trim()) problems.push(`MCP server ${n}: URL is required.`);
      if (headers.bad.length) problems.push(`MCP server ${n}: headers not Name=value: ${headers.bad.join(", ")}`);
      mcpServers[n] = { url: m.url.trim(), headers: headers.map, disabled: m.disabled };
    } else {
      const senv = parseKV(m.env);
      if (!m.command.trim()) problems.push(`MCP server ${n}: command is required.`);
      if (senv.bad.length) problems.push(`MCP server ${n}: env not KEY=VALUE: ${senv.bad.join(", ")}`);
      mcpServers[n] = { command: m.command.trim(), args: splitLines(m.args), env: senv.map, disabled: m.disabled };
    }
  }

  return {
    problems,
    profile: {
      name,
      description: d.description.trim(),
      kind: d.kind,
      model: d.model.trim(),
      systemPrompt: d.systemPrompt.trim(),
      initialPrompt: d.initialPrompt.trim(),
      mcpServers,
      allowedTools: splitLines(d.allowedTools),
      disallowedTools: splitLines(d.disallowedTools),
      permissionMode: d.permissionMode.trim(),
      ...(d.skipPermissions ? { skipPermissions: d.skipPermissions === "on" } : {}),
      extraArgs: splitLines(d.extraArgs),
      env: env.map,
      newWorktree: d.newWorktree,
      soul: d.soul.trim(),
      permission: permissionValue(d.permission),
      skills: d.skills,
      memory: d.memory,
    },
  };
}

/**
 * MCP servers from pasted JSON: Claude Code's and Cursor's {"mcpServers": {...}}, or the
 * map itself ({"name": {"command": ...}}), or one server under a "name" key. Returns the
 * drafts, or an error a user can act on.
 */
export function mcpFromJson(text: string): { servers: McpDraft[]; error?: string } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    return { servers: [], error: `Not JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
  if (!obj(v)) return { servers: [], error: "Expected an object of servers." };
  const map = obj(v.mcpServers) ? v.mcpServers : obj(v.servers) ? v.servers : v;
  const strs = (x: unknown) => (Array.isArray(x) ? x.filter((a): a is string => typeof a === "string") : []);
  const kv = (x: unknown) =>
    obj(x)
      ? Object.entries(x)
          .filter((e): e is [string, string] => typeof e[1] === "string")
          .map(([k, val]) => `${k}=${val}`)
          .join("\n")
      : "";
  const servers: McpDraft[] = [];
  for (const [name, raw] of Object.entries(map)) {
    if (!obj(raw)) continue;
    const url = typeof raw.url === "string" ? raw.url : typeof raw.serverUrl === "string" ? raw.serverUrl : "";
    const command = typeof raw.command === "string" ? raw.command : "";
    if (!url && !command) continue;
    servers.push({
      ...emptyMcp(),
      name,
      transport: url ? "remote" : "stdio",
      command,
      args: strs(raw.args).join("\n"),
      env: kv(raw.env),
      url,
      headers: kv(raw.headers),
      disabled: raw.disabled === true,
    });
  }
  if (servers.length === 0) return { servers, error: "No server with a command or url found." };
  return { servers };
}
