import type { AssistantToolCall } from "@aven/protocol";
import { HOST } from "../fleet.js";
import { worktreeLabel } from "../model.js";
import type { StoreState } from "../store.js";
import type { View } from "../view.js";

/** The CLIs the assistant can run (settings `cli`), with their agent kind ids. */
export const ASSISTANT_CLIS = [
  { id: "claude-code", name: "Claude Code" },
  { id: "codex", name: "Codex" },
] as const;

export const cliName = (id: string) => ASSISTANT_CLIS.find((c) => c.id === id)?.name ?? (id || "Claude Code");

// --- tool activity ---

/**
 * One muted line for a turn's tool calls: "Read 3 agents, 1 check log".
 * Summaries that start with the same verb share it; the rest are joined
 * as they are. Failed calls are counted at the end.
 */
export function activityLine(tools: readonly AssistantToolCall[]): string {
  const parts: string[] = [];
  let verb = "";
  for (const t of tools) {
    if (t.isError) continue;
    const s = (t.summary || t.name.replace(/_/g, " ")).trim();
    const m = /^(\w+) (.+)$/.exec(s);
    if (m && m[1] === verb) parts.push(m[2]!);
    else {
      parts.push(s);
      verb = m?.[1] ?? "";
    }
  }
  const failed = tools.filter((t) => t.isError).length;
  if (failed) parts.push(`${failed} failed`);
  return parts.join(", ");
}

// --- errors ---

export type TurnErrorKind = "cli-missing" | "not-logged-in" | "timeout" | "cancelled" | "busy" | "failed";

export interface TurnError {
  kind: TurnErrorKind;
  /** The daemon's message, when there is one. */
  message: string;
}

/** Sorts a run's error text into the states the panel explains. */
export function classifyError(message: string): TurnError {
  const m = message.trim();
  if (/not found on PATH|executable file not found|no such file or directory/i.test(m)) return { kind: "cli-missing", message: m };
  if (/not logged in|log ?in first|please run \/login|authenticat|unauthori[sz]ed|invalid api key|401/i.test(m)) return { kind: "not-logged-in", message: m };
  if (/took longer than|timed? ?out|deadline exceeded/i.test(m)) return { kind: "timeout", message: m };
  if (/already running/i.test(m)) return { kind: "busy", message: m };
  return { kind: "failed", message: m };
}

// --- context ---

export interface AssistantContextInit {
  machineId: string;
  projectId: string;
  worktreeId: string;
  agentId: string;
  page: string;
}

/** What the user is looking at: sent with assistant_send, shown as the chip. */
export interface RouteContext {
  /** Identity of the place; the chip comes back when it changes. */
  key: string;
  /** Chip text, e.g. "worktree auth-fix". */
  label: string;
  context: AssistantContextInit;
  /** Facts the empty state picks suggestions from. */
  has: { agent?: string; pr?: boolean; failing?: boolean; worktree?: string; machine?: string };
}

const pageNames: Record<View["kind"], string> = {
  home: "Home",
  projects: "Projects",
  agents: "Agents",
  knowledge: "Knowledge",
  machines: "Machines",
  files: "Files",
  settings: "Settings",
  worktree: "worktree",
};

/** The context of the current route. */
export function routeContext(view: View, machine: string, state: StoreState | null, machineName: string, activeSessionId?: string): RouteContext {
  const base: AssistantContextInit = { machineId: machine === HOST ? "" : machine, projectId: "", worktreeId: "", agentId: "", page: view.kind };
  const onMachine = machine === HOST ? "" : ` on ${machineName}`;
  if (view.kind === "worktree" && state) {
    const w = state.worktrees.get(view.worktreeId);
    if (w) {
      const label = worktreeLabel(w, state.projects.get(w.projectId)?.name);
      const session = activeSessionId ? state.sessions.get(activeSessionId) : undefined;
      const agent = session?.agentId ? state.agents.get(session.agentId) : [...state.agents.values()].find((a) => a.worktreeId === w.id);
      const pr = state.prs.get(w.id)?.pullRequest;
      return {
        key: `${machine}/wt/${w.id}/${agent?.id ?? ""}`,
        label: agent ? `agent ${agent.profile || agent.kind} · ${label}` : `worktree ${label}${onMachine}`,
        context: { ...base, projectId: w.projectId, worktreeId: w.id, agentId: agent?.id ?? "" },
        has: { agent: agent ? agent.profile || agent.kind : undefined, pr: Boolean(pr), failing: pr ? pr.checksFailed > 0 : false, worktree: label, machine: machine ? machineName : undefined },
      };
    }
  }
  if (view.kind === "knowledge" && view.worktreeId && state) {
    const w = state.worktrees.get(view.worktreeId);
    if (w) {
      const label = worktreeLabel(w, state.projects.get(w.projectId)?.name);
      return {
        key: `${machine}/kn/${w.id}`,
        label: `Knowledge · ${label}`,
        context: { ...base, projectId: w.projectId, worktreeId: w.id },
        has: { worktree: label },
      };
    }
  }
  const page = pageNames[view.kind];
  return {
    key: `${machine}/${view.kind}`,
    label: `page ${page}${onMachine}`,
    context: base,
    has: { machine: machine ? machineName : undefined },
  };
}

/** Three questions for the empty state, from where the user is (spec §5). */
export function suggestions(view: View, ctx: RouteContext | null): string[] {
  const has = ctx?.has ?? {};
  if (view.kind === "worktree" && has.worktree) {
    return [
      has.agent ? "What is this agent doing?" : "Which agents ran on this worktree?",
      has.pr ? (has.failing ? "Why did CI fail?" : "What is the state of this PR?") : "Is there a pull request for this branch?",
      "Summarize the changes",
    ];
  }
  if (view.kind === "knowledge") return ["What do my notes say about the release flow?", "Which notes mention this project?", "What did I decide about testing?"];
  if (view.kind === "agents") return ["Which agents are waiting for me?", "Which agents failed, and why?", "What did my agents finish today?"];
  if (view.kind === "machines") return ["Which machines are connected?", "What is listening on ports here?", "Which agents run on remote machines?"];
  return ["Which agents are waiting for me?", "Which projects do I have?", "Which pull requests have failing checks?"];
}

// --- in-app links ---

/** A place in Aven a reply can link to: `aven://<kind>/<id>[?machine=<id>]`. */
export type AppLink =
  | { kind: "project"; id: string; machine: string }
  | { kind: "worktree"; id: string; machine: string }
  | { kind: "agent"; id: string; machine: string }
  | { kind: "pr"; id: string; machine: string }
  | { kind: "note"; id: string; machine: string }
  | { kind: "page"; id: string; machine: string };

const linkKinds = ["project", "worktree", "agent", "pr", "note", "page"] as const;

export function parseAppLink(href: string): AppLink | null {
  // "#aven://…": how links pass the sanitizer (appLinksThrough).
  const m = /^#?aven:\/\/([a-z]+)\/([^?#]+)(?:\?(.*))?$/.exec(href.trim());
  if (!m || !linkKinds.includes(m[1] as AppLink["kind"])) return null;
  let id: string;
  try {
    id = decodeURIComponent(m[2]!);
  } catch {
    return null;
  }
  const machine = new URLSearchParams(m[3] ?? "").get("machine") ?? "";
  return { kind: m[1] as AppLink["kind"], id, machine };
}

export const formatAppLink = (l: AppLink) => `aven://${l.kind}/${encodeURIComponent(l.id)}${l.machine ? `?machine=${encodeURIComponent(l.machine)}` : ""}`;

/**
 * The link an open_in_app call asked for. Its arguments are
 * `{target: "aven://…"}`, `{target: "worktree:<id>"}` or
 * `{kind, id, machine}`; anything else is no link.
 */
export function openInAppLink(t: AssistantToolCall): { link: AppLink; label: string } | null {
  if (t.name !== "open_in_app" || t.isError) return null;
  let args: unknown;
  try {
    args = JSON.parse(t.argumentsJson || "{}");
  } catch {
    return null;
  }
  const a = (args ?? {}) as Record<string, unknown>;
  const target = a.target ?? a;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  let link: AppLink | null = null;
  if (typeof target === "string") {
    link = parseAppLink(target);
    const m = !link && /^([a-z]+):(.+)$/.exec(target);
    if (m && linkKinds.includes(m[1] as AppLink["kind"])) link = { kind: m[1] as AppLink["kind"], id: m[2]!, machine: str(a.machine) };
  } else if (target && typeof target === "object") {
    const o = target as Record<string, unknown>;
    const kind = str(o.kind);
    const id = str(o.id) || str(o.path);
    if (linkKinds.includes(kind as AppLink["kind"]) && id) link = { kind: kind as AppLink["kind"], id, machine: str(o.machine) };
  }
  if (!link) return null;
  const label = str(a.label) || t.summary || `Open ${link.kind} ${link.id}`;
  return { link, label };
}

/**
 * The sanitizer keeps only well-known URL schemes, so aven:// links in the
 * markdown go through as fragments ("#aven://…") and restrictLinks turns
 * them back into in-app links.
 */
export const appLinksThrough = (md: string) => md.replace(/\]\(\s*<?aven:\/\//g, (m) => m.replace("aven://", "#aven://"));

/**
 * Sanitized reply HTML with only safe links left: http(s) open outside,
 * aven:// links open in the app, everything else (relative, file,
 * javascript, mailto) becomes plain text. Images are dropped for their
 * alt text, so a reply never loads anything from the network.
 */
export function restrictLinks(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  for (const img of [...doc.body.querySelectorAll("img")]) img.replaceWith(doc.createTextNode(img.getAttribute("alt") ?? ""));
  for (const a of [...doc.body.querySelectorAll("a")]) {
    const href = a.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(href)) {
      a.setAttribute("data-link", "web");
      a.setAttribute("rel", "noopener noreferrer");
      a.setAttribute("target", "_blank");
    } else if (parseAppLink(href)) {
      a.setAttribute("data-link", "app");
    } else {
      const span = doc.createElement("span");
      span.append(...a.childNodes);
      a.replaceWith(span);
    }
  }
  return doc.body.innerHTML;
}
