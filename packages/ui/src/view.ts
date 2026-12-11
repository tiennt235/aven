import type { AgentProfile } from "@aven/protocol";

/** A proposed profile to open unsaved: replace edits the saved one of that name. */
export interface ProfileDraftRequest {
  profile: AgentProfile;
  replace: boolean;
  seq: number;
}

/** What the main area shows. */
export type View =
  /** The workspace overview of the selected machine. */
  | { kind: "home" }
  /** The selected machine's projects. */
  | { kind: "projects" }
  /** The agents (saved agent definitions, "bots") of one machine. */
  | {
      kind: "agents";
      /** Quick create: open the New agent menu (a new number each time). */
      newProfile?: number;
      /** Aven's Edit…: open this profile unsaved in the editor (a new seq each time). */
      profileDraft?: ProfileDraftRequest;
      /** A profile saved elsewhere (Aven's Save): reload the list and select it (a new seq each time). */
      savedProfile?: { name: string; seq: number };
    }
  | { kind: "knowledge"; worktreeId?: string }
  /** The machines the host knows, and the selected one's daemon facts. */
  | { kind: "machines" }
  /** section: scroll to that Settings section (its id, e.g. "agents"; a new seq each time, so asking again jumps again). */
  | { kind: "settings"; section?: string; seq?: number }
  | { kind: "worktree"; worktreeId: string };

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
