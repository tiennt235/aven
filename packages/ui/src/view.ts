/** What the main area shows. */
export type View =
  | { kind: "host" }
  | { kind: "agents" }
  | { kind: "files" }
  | { kind: "settings" }
  /** Agent profiles of the selected machine. */
  | { kind: "profiles" }
  | { kind: "worktree"; worktreeId: string };
