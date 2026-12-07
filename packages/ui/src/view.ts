/** What the main area shows. */
export type View = { kind: "host" } | { kind: "agents" } | { kind: "worktree"; worktreeId: string };
