import type { Agent, AgentStatus } from "@aven/protocol";
import { HOST, type MachineEntry } from "../fleet.js";
import { kindLabel } from "../kinds/kindLabel.js";
import { isExited, machineWidePlace, sessionLabel, statusLabel, worktreeLabel } from "../model.js";
import type { StoreState } from "../store.js";
import type { View } from "../view.js";
import { redrawTerminals } from "../terminalRedraw.js";
import type { UpdateCommand, UpdateView } from "../updates/types.js";
import { bestScore } from "./match.js";
import { agentEnded, canResume } from "../agents/Restart.js";

export type PaletteGroup = "Recent" | "Actions" | "Go to" | "Projects" | "Worktrees" | "Agents" | "Sessions" | "Ask Aven";
export const groupOrder: PaletteGroup[] = ["Recent", "Actions", "Go to", "Worktrees", "Agents", "Sessions", "Projects"];

export interface PaletteItem {
  /** Stable across openings, for the recent list. */
  id: string;
  group: Exclude<PaletteGroup, "Recent">;
  label: string;
  /** Right-hand text: machine, status, path. */
  hint?: string;
  /** More text the query may match: branch, path, kind. */
  keywords?: string[];
  /** Set when the item cannot run now. */
  reason?: string;
  /** An agent's row: its state mark and product mark lead the label (the hint says the state in words). */
  agent?: { status: AgentStatus; kind: string };
  run: () => void;
}

/** What the palette's items do; App provides them. */
export interface PaletteActions {
  go: (v: View) => void;
  openWorktree: (machine: string, worktreeId: string, sessionId?: string) => void;
  openSession: (machine: string, worktreeId: string, sessionId: string) => void;
  openProjects: (machine: string) => void;
  /** A project\'s board; "" is the board of items with no project. */
  openBoard: (machine: string, projectId: string) => void;
  /** Restart or resume an ended agent, then open its new session. */
  restartAgent?: (machine: string, agentId: string, resume: boolean) => void;
}

const destinations: { id: string; label: string; view: View; keywords?: string[] }[] = [
  { id: "home", label: "Home", view: { kind: "home" }, keywords: ["dashboard", "sessions"] },
  { id: "projects", label: "Projects", view: { kind: "projects" }, keywords: ["repos"] },
  { id: "agents", label: "Bots", view: { kind: "agents" }, keywords: ["agents", "templates", "bot templates", "profiles", "agent profiles"] },
  { id: "agent-clis", label: "Settings › Agents", view: { kind: "settings", section: "agents" }, keywords: ["agent clis", "providers", "installed", "permission prompts"] },
  { id: "knowledge", label: "Knowledge", view: { kind: "knowledge" }, keywords: ["vault", "notes", "distill"] },
  { id: "machines", label: "Machines", view: { kind: "machines" }, keywords: ["ssh", "remote", "coder"] },
  { id: "settings", label: "Settings", view: { kind: "settings" }, keywords: ["open settings", "preferences"] },
];

/**
 * Everything the palette can jump to on every connected machine: pages,
 * projects, worktrees, agents and sessions. Names carry the machine when
 * there is more than one.
 */
export function navigationItems(entries: MachineEntry[], machineLabel: (id: string) => string, a: PaletteActions): PaletteItem[] {
  const multi = entries.length > 1;
  const on = (m: string) => (multi ? machineLabel(m) : undefined);
  const items: PaletteItem[] = destinations.map((d) => ({ id: `go:${d.id}`, group: "Go to", label: d.label, keywords: d.keywords, run: () => a.go(d.view) }));
  for (const { id: m, state } of entries) {
    for (const p of state.projects.values()) {
      items.push({ id: `project:${m}/${p.id}`, group: "Projects", label: p.name, hint: on(m), keywords: [p.path], run: () => a.openProjects(m) });
      if (state.hasBoards) items.push({ id: `board:${m}/${p.id}`, group: "Projects", label: `${p.name} board`, hint: on(m), keywords: ["board", "waiting on you", "todo"], run: () => a.openBoard(m, p.id) });
    }
    if (state.hasBoards) items.push({ id: `board:${m}/`, group: "Projects", label: "No-project board", hint: on(m), keywords: ["board", "waiting on you", "todo"], run: () => a.openBoard(m, "") });
    for (const w of state.worktrees.values()) {
      const p = state.projects.get(w.projectId);
      items.push({
        id: `worktree:${m}/${w.id}`,
        group: "Worktrees",
        label: `${p ? `${p.name} / ` : ""}${worktreeLabel(w, p?.name)}`,
        hint: on(m),
        keywords: [worktreeLabel(w, p?.name), w.branch, w.path].filter(Boolean),
        run: () => a.openWorktree(m, w.id),
      });
    }
    for (const ag of state.agents.values()) {
      const kind = kindLabel(ag.kind, state.agentKinds);
      items.push({
        id: `agent:${m}/${ag.id}`,
        group: "Agents",
        label: `${ag.profile || kind} · ${place(state, ag.worktreeId, ag.instant, ag)}`,
        hint: [statusLabel(ag.status), on(m)].filter(Boolean).join(" · "),
        keywords: [kind, ag.kind, ag.statusDetail, ag.prompt.split("\n")[0] ?? ""].filter(Boolean),
        agent: { status: ag.status, kind: ag.kind },
        run: () => a.openSession(m, ag.worktreeId, ag.sessionId),
      });
      if (a.restartAgent && agentEnded(ag)) {
        const name = `${ag.profile || kind} · ${place(state, ag.worktreeId, ag.instant, ag)}`;
        const restart = a.restartAgent;
        const reason = state.client ? {} : { reason: `${machineLabel(m)} is not connected` };
        items.push({ id: `agent-restart:${m}/${ag.id}`, group: "Agents", label: `Restart ${name}`, hint: on(m), keywords: [ag.kind, "restart"], ...reason, run: () => restart(m, ag.id, false) });
        if (canResume(ag)) {
          items.push({
            id: `agent-resume:${m}/${ag.id}`,
            group: "Agents",
            label: `Resume conversation: ${name}`,
            hint: [ag.endedByRestart ? "ended by restart" : "", on(m)].filter(Boolean).join(" · ") || undefined,
            keywords: [ag.kind, "resume", "continue"],
            ...reason,
            run: () => restart(m, ag.id, true),
          });
        }
      }
    }
    for (const s of state.sessions.values()) {
      if (s.agentId) continue; // listed under Agents
      // Instant sessions open in the host's instant window only.
      if (s.instant && m !== HOST) continue;
      items.push({
        id: `session:${m}/${s.id}`,
        group: "Sessions",
        label: `${sessionLabel(s, undefined)} · ${place(state, s.worktreeId, s.instant)}`,
        hint: [isExited(s) ? "exited" : "running", on(m)].filter(Boolean).join(" · "),
        keywords: [s.cwd].filter(Boolean),
        run: () => a.openSession(m, s.worktreeId, s.id),
      });
    }
  }
  return items;
}

function place(state: StoreState, worktreeId: string, instant: boolean, agent?: Agent): string {
  if (instant || !worktreeId) return machineWidePlace(agent);
  const w = state.worktrees.get(worktreeId);
  if (!w) return worktreeId;
  const p = state.projects.get(w.projectId);
  return `${p ? `${p.name} / ` : ""}${worktreeLabel(w, p?.name)}`;
}

export interface Section {
  group: PaletteGroup;
  items: PaletteItem[];
}

/** Items shown per group when searching; an empty query shows fewer. */
const PER_GROUP = 8;
const PER_GROUP_EMPTY = 5;

/**
 * The palette's sections for a query: matches by score within each group,
 * groups in a fixed order. With no query, recently run items come first,
 * then actions, pages and a few of each kind.
 */
export function search(items: PaletteItem[], query: string, recent: string[]): Section[] {
  const q = query.trim();
  if (!q) {
    const byId = new Map(items.map((i) => [i.id, i]));
    const rec = recent.map((id) => byId.get(id)).filter((i): i is PaletteItem => Boolean(i));
    const seen = new Set(rec.map((i) => i.id));
    const sections: Section[] = rec.length ? [{ group: "Recent", items: rec }] : [];
    for (const g of groupOrder) {
      if (g === "Recent") continue;
      const list = items.filter((i) => i.group === g && !seen.has(i.id));
      const cap = g === "Actions" || g === "Go to" ? Infinity : PER_GROUP_EMPTY;
      if (list.length) sections.push({ group: g, items: list.slice(0, cap) });
    }
    return sections;
  }
  const scored = items
    .map((i) => ({ i, s: bestScore(q, [i.label, ...(i.keywords ?? [])]) }))
    .filter((x): x is { i: PaletteItem; s: number } => x.s !== null);
  const sections: Section[] = [];
  for (const g of groupOrder) {
    const list = scored.filter((x) => x.i.group === g).sort((a, b) => b.s - a.s || a.i.label.localeCompare(b.i.label));
    if (list.length) sections.push({ group: g, items: list.slice(0, PER_GROUP).map((x) => x.i) });
  }
  // The group holding the single best match goes first.
  const best = (s: Section) => Math.max(...s.items.map((i) => scored.find((x) => x.i === i)!.s));
  return sections.sort((a, b) => best(b) - best(a) || groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group));
}

const RECENT_KEY = "aven.palette.recent";
const MAX_RECENT = 6;

export function loadRecent(): string[] {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(RECENT_KEY) ?? "[]") as unknown;
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string").slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

export function pushRecent(id: string): string[] {
  const next = [id, ...loadRecent().filter((x) => x !== id)].slice(0, MAX_RECENT);
  try {
    globalThis.localStorage?.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Storage blocked: recents last until reload.
  }
  return next;
}

/** The palette's Actions: the quick-create entries plus a few app commands. */
export function actionItems(
  create: { id: string; label: string; reason?: string | undefined; run: () => void }[],
  extra: {
    toggleSidebar: () => void;
    sidebarCollapsed: boolean;
    /** Null when no worktree is open (the panel belongs to the worktree view). */
    togglePanel: (() => void) | null;
    panelOpen: boolean;
    markAllRead: () => void;
    unread: number;
    /** The desktop updater; null on web clients (no update items). */
    updates?: { view: UpdateView; send: (c: UpdateCommand) => void } | null;
  },
): PaletteItem[] {
  return [
    ...updateItems(extra.updates ?? null),
    ...create.map((c) => ({ id: `create:${c.id}`, group: "Actions" as const, label: c.label.replace(/…$/, ""), reason: c.reason, keywords: ["new", "create"], run: c.run })),
    { id: "action:sidebar", group: "Actions", label: extra.sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar", keywords: ["toggle sidebar", "rail"], run: extra.toggleSidebar },
    {
      id: "action:panel",
      group: "Actions",
      label: extra.panelOpen ? "Hide context panel" : "Show context panel",
      keywords: ["toggle panel", "files", "pr", "ports"],
      reason: extra.togglePanel ? undefined : "Open a worktree first",
      run: () => extra.togglePanel?.(),
    },
    {
      id: "action:terminal-redraw",
      group: "Actions",
      label: "Terminal: Redraw",
      keywords: ["repaint", "refresh", "broken text", "glyphs", "atlas"],
      run: redrawTerminals,
    },
    {
      id: "action:read",
      group: "Actions",
      label: "Mark notifications read",
      keywords: ["inbox", "notifications"],
      reason: extra.unread === 0 ? "No unread notifications" : undefined,
      run: extra.markAllRead,
    },
  ];
}

/** "Check for updates" and "Restart to update", desktop only. */
function updateItems(u: { view: UpdateView; send: (c: UpdateCommand) => void } | null): PaletteItem[] {
  if (!u) return [];
  const s = u.view.status;
  const busy = s.state === "checking" || s.state === "downloading" || (s.state === "available" && !s.manual);
  return [
    {
      id: "action:update-check",
      group: "Actions",
      label: "Check for updates",
      keywords: ["update", "upgrade", "version"],
      reason: s.state === "unsupported" ? s.message : busy ? "Already checking or downloading" : s.state === "ready" ? `Aven ${s.version} is ready` : undefined,
      run: () => u.send({ op: "check" }),
    },
    {
      id: "action:update-install",
      group: "Actions",
      label: "Restart to update",
      hint: s.state === "ready" ? s.version : undefined,
      keywords: ["update", "install", "relaunch"],
      reason: s.state === "ready" ? undefined : "No update downloaded yet",
      run: () => u.send({ op: "install" }),
    },
  ];
}
