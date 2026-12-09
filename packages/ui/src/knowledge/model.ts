import type { AvenClient } from "@aven/protocol";

/** The client calls the knowledge UI uses; an AvenClient has them all. */
export type KnowledgeClient = Pick<
  AvenClient,
  | "listVaults"
  | "connectVault"
  | "updateVault"
  | "removeVault"
  | "syncVault"
  | "listTranscripts"
  | "getTranscript"
  | "distill"
  | "saveNotes"
  | "lintNotes"
  | "addAvenViews"
  | "listProjects"
>;

/** Transcript calls; the worktree's machine client has them. */
export type TranscriptsClient = Pick<AvenClient, "listTranscripts" | "getTranscript">;

/**
 * Selected transcript messages as text, for distilling on the host a
 * transcript it cannot read (one on another machine).
 */
export function transcriptText(messages: { role: string; text: string }[]): string {
  return messages.map((m) => `[${m.role}] ${m.text}`).join("\n\n");
}

/**
 * Something to open KnowledgePanel with. The terminal view passes its
 * xterm selection as { kind: "terminal", text }.
 */
export type KnowledgeSource =
  | { kind: "terminal"; text: string; label?: string }
  | { kind: "paste"; text: string; label?: string }
  | { kind: "transcript"; path: string; messageIndexes?: number[] };

/** The source for a terminal selection, for <KnowledgePanel initialSource>. */
export function terminalSource(text: string, label = "terminal selection"): KnowledgeSource {
  return { kind: "terminal", text, label };
}

/** Title of a note: frontmatter title, else the first "# " heading, else "". */
export function noteTitle(markdown: string): string {
  const md = markdown.replace(/\r\n/g, "\n");
  const fm = /^---\n([\s\S]*?)\n---/.exec(md);
  if (fm) {
    const t = /^title:\s*(.+)$/m.exec(fm[1]!);
    if (t) return t[1]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  const h = /^#\s+(.+?)\s*#*\s*$/m.exec(fm ? md.slice(fm[0].length) : md);
  return h ? h[1]! : "";
}

/** Default commit message for saved notes, like the daemon's. */
export function commitMessage(paths: { path: string; markdown: string }[]): string {
  if (paths.length === 0) return "";
  const first = paths[0]!;
  const title = noteTitle(first.markdown) || (first.path.split("/").pop() ?? "").replace(/\.md$/i, "");
  return `distill: ${title}${paths.length > 1 ? ` (+${paths.length - 1} more)` : ""}`;
}

/** Indexes selected by a click: a plain click toggles one, shift-click selects the range from the last click. */
export function toggleSelection(selected: Set<number>, index: number, anchor: number | null, shift: boolean): Set<number> {
  const next = new Set(selected);
  if (shift && anchor !== null) {
    const [a, b] = anchor < index ? [anchor, index] : [index, anchor];
    for (let i = a; i <= b; i++) next.add(i);
    return next;
  }
  if (next.has(index)) next.delete(index);
  else next.add(index);
  return next;
}
