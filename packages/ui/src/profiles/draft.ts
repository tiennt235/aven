// Form state for one agent profile, and conversion to and from the
// protocol message. Lists are edited one item per line (tool patterns such
// as "Bash(git *)" contain spaces); maps as KEY=VALUE lines.
import type { AgentProfile, AvenClient } from "@aven/protocol";

/** What save_agent_profile accepts. */
export type ProfileInit = Parameters<AvenClient["saveAgentProfile"]>[0];

export const KINDS = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "shell", label: "Shell command" },
] as const;

/** The display name of an agent kind id. */
export const kindLabel = (id: string) => KINDS.find((k) => k.id === id)?.label ?? id;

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
}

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
  };
}

export function emptyMcp(): McpDraft {
  return { name: "", transport: "stdio", command: "", args: "", env: "", url: "", headers: "" };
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
      mcpServers[n] = { url: m.url.trim(), headers: headers.map };
    } else {
      const senv = parseKV(m.env);
      if (!m.command.trim()) problems.push(`MCP server ${n}: command is required.`);
      if (senv.bad.length) problems.push(`MCP server ${n}: env not KEY=VALUE: ${senv.bad.join(", ")}`);
      mcpServers[n] = { command: m.command.trim(), args: splitLines(m.args), env: senv.map };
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
    },
  };
}
