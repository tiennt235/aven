/** What the main area shows. */
export type View =
  /** The workspace overview of the selected machine. */
  | { kind: "home" }
  /** The selected machine's projects. */
  | { kind: "projects" }
  /** Agent runs, profiles (per machine) and providers (agent CLIs per machine). */
  | { kind: "agents"; tab?: AgentsTab; /** Quick create: open Profiles' New menu (a new number each time). */ newProfile?: number }
  | { kind: "knowledge"; worktreeId?: string }
  /** The machines the host knows, and the selected one's daemon facts. */
  | { kind: "machines" }
  | { kind: "files" }
  | { kind: "settings" }
  | { kind: "worktree"; worktreeId: string };

/** The Agents page's tabs, in order; runs when none is given. */
export const agentsTabs = ["runs", "profiles", "providers"] as const;
export type AgentsTab = (typeof agentsTabs)[number];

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
    case "worktree":
      return "projects";
    default:
      return null;
  }
}
