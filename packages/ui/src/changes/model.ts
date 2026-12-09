import type { GitChange, GitChanges } from "@aven/protocol";

export type ChangeGroup = "conflicted" | "staged" | "unstaged" | "untracked";

/** Conflicts first: they block everything else. */
export const groups: ChangeGroup[] = ["conflicted", "staged", "unstaged", "untracked"];

export function groupLabel(g: ChangeGroup): string {
  return { conflicted: "Conflicts", staged: "Staged", unstaged: "Unstaged", untracked: "Untracked" }[g];
}

/** One diff's side, in its tab header: "Conflict" for one file. */
export function sideLabel(g: ChangeGroup): string {
  return g === "conflicted" ? "Conflict" : groupLabel(g);
}

/** What a diff tab shows: one side of one path. */
export interface DiffSpec {
  /** Relative to the worktree root. */
  path: string;
  group: ChangeGroup;
  staged: boolean;
  origPath?: string | undefined;
  /** The status letter (D: no file to open). */
  status: string;
}

export function specOf(c: GitChange, group: ChangeGroup): DiffSpec {
  return { path: c.path, group, staged: group === "staged", status: c.status, ...(c.origPath ? { origPath: c.origPath } : {}) };
}

/** A diff tab's key among the file tabs; a file tab's key is its absolute path, which never starts with this. */
export function diffKey(s: Pick<DiffSpec, "path" | "staged">): string {
  return `diff:${s.staged ? "staged" : "work"}:${s.path}`;
}

export function isDiffKey(k: string): boolean {
  return k.startsWith("diff:");
}

const WORDS: Record<string, string> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type changed",
  U: "conflict",
  "?": "untracked",
};

export function statusWord(letter: string): string {
  return WORDS[letter] ?? "changed";
}

/** The tree's letter classes (styles.css .git-*), so Changes and Files mark alike. */
export function statusClass(letter: string): string {
  if (letter === "M" || letter === "T") return "git-modified";
  if (letter === "A" || letter === "?" || letter === "C") return "git-added";
  if (letter === "D" || letter === "U") return "git-deleted";
  return "git-dot";
}

export function groupOf(d: GitChanges, g: ChangeGroup): GitChange[] {
  return d[g];
}

/** "3 staged · 2 unstaged · 1 untracked", conflicts first; "" when clean. */
export function summary(d: GitChanges): string {
  return groups
    .filter((g) => d[g].length > 0)
    .map((g) => `${d[g].length} ${g === "conflicted" ? (d[g].length === 1 ? "conflict" : "conflicts") : g}`)
    .join(" · ");
}
