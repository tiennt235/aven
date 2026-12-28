import { AssistantActionStatus, type AssistantAction, type AssistantToolCall } from "@aven/protocol";
import { HOST } from "../fleet.js";
import { kindLabel } from "../kinds/kindLabel.js";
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
  // Proposals are cards of their own; the line counts them when there is more than one ("Proposed 2 actions").
  const proposals = tools.filter((t) => !t.isError && /^Proposed:/.test(t.summary)).length;
  let counted = false;
  for (const t of tools) {
    if (t.isError) continue;
    if (proposals > 1 && /^Proposed:/.test(t.summary)) {
      if (!counted) parts.push(`Proposed ${proposals} actions`);
      counted = true;
      verb = "";
      continue;
    }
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
  /** The client's theme (theme/engine.ts themeContext), for get_theme. */
  themeJson?: string;
}

/** What the user is looking at: sent with assistant_send, shown as the chip. */
export interface RouteContext {
  /** Identity of the place; the chip comes back when it changes. */
  key: string;
  /** Chip text, the place's own name: "Home", "auth-fix", "Claude Code · auth-fix". */
  label: string;
  /** What the place is, for the chip's leading mark: a page, a worktree, a worktree's knowledge, or an agent of a kind. */
  mark: { type: "page" | "worktree" | "knowledge" } | { type: "agent"; kind: string };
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
  settings: "Settings",
  worktree: "worktree",
  bot: "Agents",
  graph: "Project graph",
  board: "Board",
  project: "Project settings",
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
        label: agent ? `${agent.profile || kindLabel(agent.kind, state.agentKinds)} · ${label}` : `${label}${onMachine}`,
        mark: agent ? { type: "agent", kind: agent.kind } : { type: "worktree" },
        context: { ...base, projectId: w.projectId, worktreeId: w.id, agentId: agent?.id ?? "" },
        has: { agent: agent ? agent.profile || kindLabel(agent.kind, state.agentKinds) : undefined, pr: Boolean(pr), failing: pr ? pr.checksFailed > 0 : false, worktree: label, machine: machine ? machineName : undefined },
      };
    }
  }
  if (view.kind === "bot") {
    // A bot can run on any machine, not only the selected one: the context names it by id there.
    const m = view.machine;
    const agent = m === machine ? state?.agents.get(view.agentId) : undefined;
    const name = agent?.profile || "Agent";
    return {
      key: `${m}/bot/${view.agentId}`,
      label: name,
      mark: agent ? { type: "agent", kind: agent.kind } : { type: "page" },
      context: { ...base, machineId: m === HOST ? "" : m, page: "agents", agentId: view.agentId },
      has: { agent: name, machine: m && m === machine ? machineName : undefined },
    };
  }
  if (view.kind === "knowledge" && view.worktreeId && state) {
    const w = state.worktrees.get(view.worktreeId);
    if (w) {
      const label = worktreeLabel(w, state.projects.get(w.projectId)?.name);
      return {
        key: `${machine}/kn/${w.id}`,
        label: `Knowledge · ${label}`,
        mark: { type: "knowledge" },
        context: { ...base, projectId: w.projectId, worktreeId: w.id },
        has: { worktree: label },
      };
    }
  }
  if ((view.kind === "graph" || view.kind === "project") && state) {
    const p = state.projects.get(view.projectId);
    if (p) {
      return {
        key: `${machine}/${view.kind}/${p.id}`,
        label: `${p.name} ${view.kind === "graph" ? "graph" : "settings"}${onMachine}`,
        mark: { type: "page" },
        context: { ...base, projectId: p.id },
        has: { machine: machine ? machineName : undefined },
      };
    }
  }
  const page = pageNames[view.kind];
  return {
    key: `${machine}/${view.kind}`,
    label: `${page}${onMachine}`,
    mark: { type: "page" },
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
  // avend resolves the target and sends the canonical link.
  const canonical = t.link ? parseAppLink(t.link) : null;
  if (canonical) return { link: canonical, label: t.summary || `Open ${canonical.kind}` };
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

// --- action cards ---

export type ActionState = "pending" | "running" | "done" | "failed" | "dismissed";

const stateNames: Record<number, ActionState> = {
  [AssistantActionStatus.PENDING]: "pending",
  [AssistantActionStatus.RUNNING]: "running",
  [AssistantActionStatus.DONE]: "done",
  [AssistantActionStatus.FAILED]: "failed",
  [AssistantActionStatus.DISMISSED]: "dismissed",
};
export const actionState = (a: AssistantAction): ActionState => stateNames[a.status] ?? "pending";

/** A web_fetch card's page: the full URL, its host (what Always allow adds), why the model wants it, and a blocked card's reason. */
export function fetchCard(a: AssistantAction): { url: string; host: string; reason: string; blockedBecause: string } {
  let p: Record<string, unknown> = {};
  try {
    p = (JSON.parse(a.paramsJson || "{}") ?? {}) as Record<string, unknown>;
  } catch {
    // An unreadable card still shows its title.
  }
  // The daemon writes "Blocked without asking: <reason>."; the card says the first part itself.
  const blockedBecause = a.error.replace(/^Blocked without asking: /, "").replace(/^./, (c) => c.toUpperCase());
  return { url: s(p.url), host: s(p.host), reason: s(p.reason), blockedBecause };
}

/** One parameter row of a card. Long values (prompts, input text, PR bodies) show in full, scrollable. */
export interface ActionParam {
  label: string;
  value: string;
  long?: boolean;
  /** The id behind a name, for the tooltip. */
  id?: string;
  /** An agent kind id: the card shows the product's mark and display name (value holds the display name). */
  kind?: string;
}

const yesNo = (v: unknown) => (v ? "yes" : "no");
const s = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

/** Every stored parameter of an action, labelled, in the order the card shows them. */
export function actionParams(a: AssistantAction): ActionParam[] {
  let p: Record<string, unknown>;
  try {
    p = (JSON.parse(a.paramsJson || "{}") ?? {}) as Record<string, unknown>;
  } catch {
    return [{ label: "Parameters", value: a.paramsJson, long: true }];
  }
  const rows: (ActionParam | null)[] = (() => {
    switch (a.tool) {
      case "create_worktree":
        return [
          { label: "Project", value: s(p.project), id: s(p.project_id) },
          { label: "Branch", value: s(p.branch) },
          { label: "Directory", value: s(p.name) },
          { label: "From", value: s(p.base) || "the default branch" },
        ];
      case "start_agent":
        return [
          { label: "Worktree", value: s(p.worktree), id: s(p.worktree_id) },
          p.profile ? { label: "Profile", value: s(p.profile) } : null,
          { label: "Agent", value: kindLabel(s(p.kind)), kind: s(p.kind) },
          Array.isArray(p.argv) && p.argv.length ? { label: "Command", value: p.argv.map(s).join(" ") } : null,
          { label: "Prompt", value: s(p.prompt) || "none", long: Boolean(p.prompt) },
          // Set by the daemon when the kind has a skip-permissions flag; absent for shell and older daemons.
          typeof p.skip_permissions === "boolean" ? { label: "Skips permission prompts", value: yesNo(p.skip_permissions) } : null,
        ];
      case "send_agent_input":
        return [
          { label: "Agent", value: s(p.agent), id: s(p.agent_id) },
          { label: "Text", value: s(p.text), long: true },
          // Control characters and escape sequences the daemon took out of the proposed text.
          ...(s(p.removed) ? [{ label: "Removed", value: s(p.removed) }] : []),
          { label: "Then Enter", value: yesNo(p.submit) },
        ];
      case "stop_agent":
        return [{ label: "Agent", value: s(p.agent), id: s(p.agent_id) }];
      case "restart_agent":
        return [
          { label: "Agent", value: s(p.agent), id: s(p.agent_id) },
          { label: "Conversation", value: p.resume ? "resume where it stopped" : "start a new one" },
        ];
      case "create_pull_request":
        return [
          { label: "Worktree", value: s(p.worktree), id: s(p.worktree_id) },
          { label: "Title", value: s(p.title) },
          { label: "Description", value: s(p.body) || "none", long: Boolean(p.body) },
          { label: "Draft", value: yesNo(p.draft) },
          { label: "Base", value: s(p.base) || "the default branch" },
        ];
      case "start_port_forward":
        return [{ label: "Remote port", value: s(p.port) }];
      case "add_project":
        return [
          { label: "Repository", value: s(p.path) },
          { label: "Name", value: s(p.name) },
          // Asked for a folder inside it, or a linked worktree: the main checkout above is what gets added.
          p.folder ? { label: "Found from", value: s(p.folder) } : null,
          p.origin ? { label: "Origin", value: s(p.origin) } : null,
        ];
      case "run_command":
        return [
          { label: "Command", value: s(p.command), long: true },
          { label: "In", value: s(p.cwd) === "~" ? "~ (home directory)" : s(p.cwd) },
        ];
      case "clone_project":
        return [
          { label: "From", value: s(p.url) },
          // Ends with the project's name.
          { label: "Into", value: s(p.destination) },
        ];
      case "apply_theme":
        return [
          { label: "Theme", value: s(p.theme), id: s(p.theme_id) },
          { label: "Mode", value: s(p.mode) || "unchanged" },
          { label: "Accent", value: p.accent === "none" ? "theme default" : s(p.accent) || "unchanged" },
        ];
      case "create_theme": {
        const t = (p.theme ?? {}) as Record<string, unknown>;
        return [
          { label: "Name", value: s(t.name) },
          { label: "Mode", value: s(t.mode) },
          t.extends ? { label: "Based on", value: s(t.extends) } : null,
          { label: "Then", value: p.apply === false ? "save only" : "save and apply" },
        ];
      }
    }
    // A tool this client does not know: every field as it is.
    return Object.entries(p).map(([k, v]) => ({ label: k.replace(/_/g, " "), value: typeof v === "string" ? v : JSON.stringify(v), long: typeof v === "string" && v.length > 60 }));
  })();
  return rows.filter((r): r is ActionParam => Boolean(r));
}

/** How far a running action is (a clone): git's phase in words, and its percentage when git gives one. */
export function actionProgress(a: AssistantAction): { text: string; percent: number | undefined } | null {
  if (!a.progress || actionState(a) !== "running") return null;
  const { label, percent } = a.progress;
  if (label === "Starting") return { text: "Starting git clone…", percent: undefined };
  return percent < 0 ? { text: `${label}…`, percent: undefined } : { text: `${label} · ${percent}%`, percent };
}

/** What a done action made: its summary and in-app link or URL. */
export function actionResult(a: AssistantAction): { summary: string; link: AppLink | null; url: string } {
  let r: Record<string, unknown> = {};
  try {
    r = (JSON.parse(a.resultJson || "{}") ?? {}) as Record<string, unknown>;
  } catch {
    // An unreadable result still says done.
  }
  const url = s(r.url);
  return { summary: s(r.summary) || "Done", link: parseAppLink(s(r.link)), url: /^https?:\/\//i.test(url) ? url : "" };
}

/** What a run_command card's command printed; bad when it did not end with 0. */
export function commandResult(a: AssistantAction): { output: string; truncated: boolean; bad: boolean } | null {
  if (a.tool !== "run_command") return null;
  try {
    const r = (JSON.parse(a.resultJson || "{}") ?? {}) as Record<string, unknown>;
    return { output: s(r.output), truncated: r.truncated === true, bad: r.exit_code !== 0 || r.timed_out === true };
  } catch {
    return null;
  }
}

/** Button text for a result link. */
export const linkLabel = (l: AppLink) => (l.kind === "page" && l.id === "profiles" ? "Open Agents" : linkLabels[l.kind]);
const linkLabels: Record<AppLink["kind"], string> = { project: "Open project", worktree: "Open worktree", agent: "Open agent", pr: "Open pull request", note: "Open note", page: "Open page" };
