/**
 * Unified diff text (`git diff` output for one path) as rows to draw:
 * file facts from the header, hunk headers, and lines with their old and
 * new line numbers. Combined diffs (conflicts, `diff --cc`) carry one
 * prefix column per parent and only new line numbers.
 */

export type DiffLineKind = "context" | "add" | "del" | "hunk" | "note";

export interface DiffLine {
  kind: DiffLineKind;
  /** The line without its prefix; for a hunk, the text after the range (a function name). */
  text: string;
  /** The prefix columns as git wrote them ("+", "-", " ", "++", " -"). */
  prefix: string;
  old?: number;
  new?: number;
}

export interface ParsedDiff {
  /** "new file", "deleted", "renamed from x", "mode 100644 → 100755". */
  facts: string[];
  lines: DiffLine[];
  added: number;
  removed: number;
  /** A merge diff with one prefix column per parent. */
  combined: boolean;
}

const HUNK = /^(@@+) -(\d+)(?:,\d+)?(?: -\d+(?:,\d+)?)* \+(\d+)(?:,\d+)? @@+ ?(.*)$/;

export function parseDiff(text: string): ParsedDiff {
  const out: ParsedDiff = { facts: [], lines: [], added: 0, removed: 0, combined: false };
  const rows = text.split("\n");
  if (rows.at(-1) === "") rows.pop();
  let inHunk = false;
  let cols = 1;
  let oldN = 0;
  let newN = 0;
  for (const row of rows) {
    const h = HUNK.exec(row);
    if (h) {
      inHunk = true;
      cols = h[1]!.length - 1;
      out.combined ||= cols > 1;
      oldN = Number(h[2]);
      newN = Number(h[3]);
      out.lines.push({ kind: "hunk", text: h[4] ?? "", prefix: "", old: oldN, new: newN });
      continue;
    }
    if (!inHunk || row.startsWith("diff --")) {
      inHunk = false;
      const fact = headerFact(row);
      if (fact) out.facts.push(fact);
      continue;
    }
    if (row.startsWith("\\")) {
      out.lines.push({ kind: "note", text: row.slice(2), prefix: "" });
      continue;
    }
    const prefix = row.slice(0, cols);
    const body = row.slice(cols);
    if (prefix.includes("+")) {
      out.added++;
      out.lines.push({ kind: "add", text: body, prefix, new: newN++ });
    } else if (prefix.includes("-")) {
      out.removed++;
      out.lines.push({ kind: "del", text: body, prefix, ...(cols === 1 ? { old: oldN++ } : {}) });
    } else {
      out.lines.push({ kind: "context", text: body, prefix, ...(cols === 1 ? { old: oldN++ } : {}), new: newN++ });
    }
  }
  return out;
}

function headerFact(row: string): string | null {
  if (row.startsWith("new file mode")) return "New file";
  if (row.startsWith("deleted file mode")) return "Deleted";
  if (row.startsWith("rename from ")) return `Renamed from ${row.slice(12)}`;
  if (row.startsWith("copy from ")) return `Copied from ${row.slice(10)}`;
  if (row.startsWith("old mode ")) return `Mode ${row.slice(9)}`;
  if (row.startsWith("new mode ")) return `→ ${row.slice(9)}`;
  if (row.startsWith("similarity index ")) return `${row.slice(17)} similar`;
  return null;
}
