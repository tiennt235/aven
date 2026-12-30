/**
 * File tabs of one worktree, beside its terminal tabs: which files are
 * open, which one is the preview (replaced by the next single-click open),
 * and whether a file or a terminal is in front. Diff tabs from the Changes
 * panel live here too, keyed apart from files and sharing the one preview
 * slot. Pure functions; the App keeps one value per worktree.
 */

import type { DiffSpec } from "./changes/model.js";

/** Where to put the cursor when the file shows: a search match. */
export interface Reveal {
  /** 1-based. */
  line: number;
  /** 1-based UTF-16 column. */
  column: number;
  /** Characters to select from the column (0: just the cursor). */
  length: number;
  /** Changes on every request, so the same line can be revealed again. */
  seq: number;
  /** A file link: its lines are tinted until the next click or key, and a file changed on disk is read again. */
  link?: LinkReveal;
}

export interface LinkReveal {
  /** The last line, for a range; 0 for one line. */
  endLine: number;
  /** Lines to look for in place of a line number (line is 0 then): what an edit added. */
  find?: string | undefined;
}

export interface FileTab {
  /** Absolute path on the worktree's machine; for a diff tab its key (changes/model.ts diffKey). */
  path: string;
  /** A read-only diff tab (from the Changes panel) instead of a file. */
  diff?: DiffSpec;
  /** Italic and replaced by the next preview open, until pinned. */
  preview: boolean;
  /** Unsaved edits in the editor. */
  dirty: boolean;
  reveal?: Reveal;
  /** The editor takes focus when the tab opens (search results, Enter), not for a single click in the tree. */
  focus: boolean;
}

export interface FileTabs {
  tabs: FileTab[];
  /** The file in front; null shows the terminals. */
  active: string | null;
}

export const noFileTabs: FileTabs = { tabs: [], active: null };

let revealSeq = 0;

export interface OpenOptions {
  /** Single click: a preview tab. Double click, Enter in a result list or an edit: kept. */
  preview: boolean;
  focus?: boolean;
  line?: number;
  column?: number;
  length?: number;
  /** From a file link; line may be missing then. */
  link?: LinkReveal;
  /** The editor for an HTML file, which otherwise opens rendered in the browser (App). */
  source?: boolean;
  /** Open a diff tab: path is then its diffKey. */
  diff?: DiffSpec;
}

/** Opens path in front: an open tab is reused (and pinned unless this is a preview open); else the preview tab is replaced or a tab is added. */
export function openFile(s: FileTabs, path: string, o: OpenOptions): FileTabs {
  const reveal = o.line || o.link ? { line: o.line ?? 0, column: o.column || 1, length: o.length ?? 0, seq: ++revealSeq, ...(o.link ? { link: o.link } : {}) } : undefined;
  const focus = o.focus ?? false;
  const i = s.tabs.findIndex((t) => t.path === path);
  if (i >= 0) {
    const t = s.tabs[i]!;
    const tabs = [...s.tabs];
    tabs[i] = { ...t, preview: t.preview && o.preview, reveal: reveal ?? t.reveal, focus };
    return { tabs, active: path };
  }
  const tab: FileTab = { path, preview: o.preview, dirty: false, focus, ...(reveal ? { reveal } : {}), ...(o.diff ? { diff: o.diff } : {}) };
  const p = o.preview ? s.tabs.findIndex((t) => t.preview && !t.dirty) : -1;
  const tabs = p >= 0 ? s.tabs.map((t, j) => (j === p ? tab : t)) : [...s.tabs, tab];
  return { tabs, active: path };
}

/** Keeps a preview tab (double click on it, or an edit). */
export function pinFile(s: FileTabs, path: string): FileTabs {
  if (!s.tabs.some((t) => t.path === path && t.preview)) return s;
  return { ...s, tabs: s.tabs.map((t) => (t.path === path ? { ...t, preview: false } : t)) };
}

/** Unsaved edits pin the tab: a preview with changes is never replaced. */
export function setDirty(s: FileTabs, path: string, dirty: boolean): FileTabs {
  if (!s.tabs.some((t) => t.path === path && (t.dirty !== dirty || (dirty && t.preview)))) return s;
  return { ...s, tabs: s.tabs.map((t) => (t.path === path ? { ...t, dirty, preview: dirty ? false : t.preview } : t)) };
}

/** Closes path; the neighbour file comes to front if it was in front, else the terminals. */
export function closeFile(s: FileTabs, path: string): FileTabs {
  const i = s.tabs.findIndex((t) => t.path === path);
  if (i < 0) return s;
  const tabs = s.tabs.filter((t) => t.path !== path);
  if (s.active !== path) return { ...s, tabs };
  const next = tabs[Math.min(i, tabs.length - 1)];
  return { tabs, active: next?.path ?? null };
}

/** A file in front, or null for the terminals. */
export function activateFile(s: FileTabs, path: string | null): FileTabs {
  if (s.active === path) return s;
  if (path !== null && !s.tabs.some((t) => t.path === path)) return s;
  return { ...s, active: path };
}

/** A renamed or deleted file or folder: tabs under it follow (renamed) or close (deleted, to = null), unless they have unsaved edits. */
export function movePath(s: FileTabs, from: string, to: string | null): FileTabs {
  const under = (p: string) => p === from || p.startsWith(from + "/");
  if (!s.tabs.some((t) => under(t.path))) return s;
  let next = s;
  for (const t of s.tabs) {
    if (!under(t.path)) continue;
    if (to === null) {
      if (!t.dirty) next = closeFile(next, t.path);
      continue;
    }
    const moved = to + t.path.slice(from.length);
    next = {
      tabs: next.tabs.map((x) => (x.path === t.path ? { ...x, path: moved } : x)),
      active: next.active === t.path ? moved : next.active,
    };
  }
  return next;
}
