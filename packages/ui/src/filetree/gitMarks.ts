import type { GitPathStatusList } from "@aven/protocol";

/** Git state of a worktree's paths, for the file tree's marks and the ignored filter. */
export interface GitMarks {
  isRepo: boolean;
  /** File (relative path) → porcelain XY code. */
  files: Map<string, string>;
  /** Ignored files and folders (relative, no trailing "/"). */
  ignored: Set<string>;
  /** Untracked folders: everything below is untracked. */
  untrackedDirs: Set<string>;
  /** Folders holding a changed or untracked path. */
  changedDirs: Set<string>;
}

export const noMarks: GitMarks = { isRepo: false, files: new Map(), ignored: new Set(), untrackedDirs: new Set(), changedDirs: new Set() };

export function buildMarks(l: GitPathStatusList): GitMarks {
  const m: GitMarks = { isRepo: l.isRepo, files: new Map(), ignored: new Set(), untrackedDirs: new Set(), changedDirs: new Set() };
  for (const e of l.entries) {
    const dir = e.path.endsWith("/");
    const rel = dir ? e.path.slice(0, -1) : e.path;
    if (e.code === "!!") {
      m.ignored.add(rel);
      continue;
    }
    if (dir) m.untrackedDirs.add(rel);
    else m.files.set(rel, e.code);
    for (let i = rel.lastIndexOf("/"); i > 0; i = rel.lastIndexOf("/", i - 1)) m.changedDirs.add(rel.slice(0, i));
  }
  return m;
}

/** rel or a folder above it is git-ignored. */
export function isIgnored(m: GitMarks, rel: string): boolean {
  return underAny(m.ignored, rel);
}

function underAny(set: Set<string>, rel: string): boolean {
  if (set.size === 0) return false;
  if (set.has(rel)) return true;
  for (let i = rel.indexOf("/"); i > 0; i = rel.indexOf("/", i + 1)) if (set.has(rel.slice(0, i))) return true;
  return false;
}

export interface Mark {
  /** One letter: M, A, D, R, U (untracked) or C (conflict). */
  letter: string;
  /** Its name for screen readers and the tooltip. */
  label: string;
  tone: "modified" | "added" | "deleted" | "conflict";
}

const names: Record<string, Omit<Mark, "letter">> = {
  M: { label: "modified", tone: "modified" },
  A: { label: "added", tone: "added" },
  D: { label: "deleted", tone: "deleted" },
  R: { label: "renamed", tone: "added" },
  U: { label: "untracked", tone: "added" },
  C: { label: "conflict", tone: "conflict" },
};

/** The mark for a porcelain XY code. */
export function markOf(code: string): Mark | null {
  const [x = " ", y = " "] = code;
  let letter: string;
  if (code === "??") letter = "U";
  else if (x === "U" || y === "U" || code === "AA" || code === "DD") letter = "C";
  else {
    const c = x !== " " ? x : y;
    letter = c === "C" ? "A" : c === "T" ? "M" : c;
  }
  const n = names[letter];
  return n ? { letter, ...n } : null;
}

/** A file's mark, if git reports one for it (or it is inside an untracked folder). */
export function fileMark(m: GitMarks, rel: string): Mark | null {
  const code = m.files.get(rel);
  if (code) return markOf(code);
  return underAny(m.untrackedDirs, rel) ? markOf("??") : null;
}
