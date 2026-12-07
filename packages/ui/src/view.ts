/** What the main area shows. */
export type View =
  | { kind: "host" }
  | { kind: "agents" }
  | { kind: "files" }
  | { kind: "settings" }
  /** Agent profiles of the selected machine. */
  | { kind: "profiles" }
  /** Distill into a knowledge vault, about a worktree when one is given. */
  | { kind: "knowledge"; worktreeId?: string }
  | { kind: "worktree"; worktreeId: string };
