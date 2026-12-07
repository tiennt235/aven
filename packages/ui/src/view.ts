/** What the main area shows. */
export type View = { kind: "host" } | { kind: "agents" } | { kind: "files" } | { kind: "worktree"; worktreeId: string };
