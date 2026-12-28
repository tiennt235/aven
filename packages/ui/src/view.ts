import type { AgentProfile } from "@aven/protocol";

/** A proposed profile to open unsaved: replace edits the saved one of that name. */
export interface ProfileDraftRequest {
  profile: AgentProfile;
  replace: boolean;
  seq: number;
}

/** What the Agents page's Settings tab (the template editor) should open with (each field carries its own new number or seq per request). */
export interface TemplatesRequest {
  /** Quick create: open the New template menu (a new number each time). */
  newProfile?: number;
  /** Aven's Edit…: open this profile unsaved in the editor (a new seq each time). */
  profileDraft?: ProfileDraftRequest;
  /** A profile saved elsewhere (Aven's Save): reload the list and select it (a new seq each time). */
  savedProfile?: { name: string; seq: number };
}

export type AgentsTab = "running" | "settings";

/** What the main area shows. */
export type View =
  /** The workspace overview of the selected machine. */
  | { kind: "home" }
  /** The selected machine's projects. */
  | { kind: "projects" }
  /**
   * The Agents page: tab "running" (default) lists the running bots (templates started machine-wide) of every
   * machine with + New; tab "settings" is the template editor, opened with templates when asked.
   */
  | { kind: "agents"; tab?: AgentsTab; templates?: TemplatesRequest }
  /** One bot, in its chat or terminal: the agent's machine and id (any machine, not only the selected one). */
  | { kind: "bot"; machine: string; agentId: string }
  | { kind: "knowledge"; worktreeId?: string }
  /** The machines the host knows, and the selected one's daemon facts. */
  | { kind: "machines" }
  /** section: scroll to that Settings section (its id, e.g. "agents"; a new seq each time, so asking again jumps again). */
  | { kind: "settings"; section?: string; seq?: number }
  | { kind: "worktree"; worktreeId: string }
  /** One project's graph: its worktrees, what runs in them and the workers between them (graph/). */
  | { kind: "graph"; projectId: string }
  /**
   * A project's board: what waits on the user (board/). projectId "" is the board of items with no project.
   * itemId brings one item into view, ready to answer (a new seq each time).
   */
  | { kind: "board"; projectId: string; itemId?: string; seq?: number }
  /** One project's settings (projectSettings/): section scrolls to it ("general", "repository", "worktrees", "danger"; a new seq each time). */
  | { kind: "project"; projectId: string; section?: string; seq?: number };

/** The four sidebar destinations, in Cmd/Ctrl+1..4 order. */
export const destinations = ["home", "projects", "agents", "knowledge"] as const;
export type Destination = (typeof destinations)[number];

/** The destination a view belongs to, for the sidebar highlight; null for workspace-menu pages. */
export function destinationOf(v: View): Destination | null {
  switch (v.kind) {
    case "home":
    case "projects":
    case "agents":
    case "knowledge":
      return v.kind;
    case "bot":
      return "agents";
    case "worktree":
    case "graph":
    case "board":
    case "project":
      return "projects";
    default:
      return null;
  }
}
