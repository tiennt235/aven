import { useEffect, useState, type ReactNode } from "react";
import type { DraftNote, LintIssue } from "@aven/protocol";
import type { KnowledgeClient } from "./model.js";
import "./obsidian.css";

/** What useDraftLint lints: a draft candidate's current text. */
export interface LintInput {
  id: string;
  path: string;
  markdown: string;
  append: boolean;
}

/** Wait after the last edit before linting again. */
const LINT_DELAY_MS = 400;

/**
 * Lints the drafts on the daemon (frontmatter, tags, links, callouts,
 * embeds, against the vault and each other) and re-lints after edits.
 * Returns each draft's result by id; a draft missing from the map has not
 * been linted yet (or lint is unavailable, which shows nothing).
 */
export function useDraftLint(
  client: Partial<Pick<KnowledgeClient, "lintNotes">>,
  vaultId: string,
  drafts: LintInput[],
): Map<string, DraftNote> {
  const [results, setResults] = useState<Map<string, DraftNote>>(new Map());
  const key = JSON.stringify(drafts.map((d) => [d.id, d.path, d.markdown, d.append]));
  useEffect(() => {
    const lintNotes = client.lintNotes?.bind(client);
    if (!lintNotes || drafts.length === 0) {
      setResults(new Map());
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      lintNotes(
        vaultId,
        drafts.map((d) => ({ path: d.path.trim(), markdown: d.markdown, appendToExisting: d.append })),
      ).then(
        (notes) => {
          if (live) setResults(new Map(drafts.map((d, i) => [d.id, notes[i]!] as const).filter(([, n]) => n)));
        },
        () => {
          if (live) setResults(new Map());
        },
      );
    }, LINT_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // drafts is captured through key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, vaultId, key]);
  return results;
}

/**
 * A draft's lint findings: each with its line and whether the safe fix
 * covers it, and "Apply fixes" when fixedMarkdown has any.
 */
export function LintWarnings({ title, lint, onFix }: { title: string; lint: DraftNote | undefined; onFix: (markdown: string) => void }) {
  if (!lint || lint.lint.length === 0) return null;
  const issues = lint.lint;
  const fixable = issues.filter((i) => i.fixable).length;
  const n = issues.length;
  return (
    <section className="kn-lint" aria-label={`Obsidian checks for ${title}`}>
      <div className="kn-lint-head">
        <span className="kn-lint-mark" aria-hidden="true" />
        <span className="kn-lint-count">
          {n === 1 ? "1 check" : `${n} checks`}
          {fixable ? <span className="muted"> · {fixable === n ? "all fixable" : `${fixable} fixable`}</span> : null}
        </span>
        {lint.fixedMarkdown ? (
          <button type="button" className="btn small-btn" onClick={() => onFix(lint.fixedMarkdown)}>
            {fixable === 1 ? "Apply fix" : `Apply ${fixable} fixes`}
          </button>
        ) : null}
      </div>
      <ul className="kn-lint-list">
        {issues.map((i, k) => (
          // The fix chip only tells fixable from manual rows when both kinds are there.
          <LintRow key={k} issue={i} chip={fixable > 0 && fixable < n} />
        ))}
      </ul>
    </section>
  );
}

function LintRow({ issue, chip }: { issue: LintIssue; chip: boolean }) {
  return (
    <li>
      <span className="kn-lint-line mono">{issue.line ? `L${issue.line}` : "note"}</span>
      <span className="kn-lint-kind">{kindLabel(issue.code)}</span>
      <span className="kn-lint-msg">{dataSpans(issue.message)}</span>
      {chip && issue.fixable ? <span className="kn-lint-fix">fix</span> : <span />}
    </li>
  );
}

/** What a finding is about, from its code. */
const KIND_LABELS: Record<string, string> = {
  frontmatter: "Frontmatter",
  property: "Property",
  tag: "Tag",
  link: "Link",
  alias_link: "Link",
  mention: "Suggested link",
  callout: "Callout",
  embed: "Embed",
};

export function kindLabel(code: string): string {
  return KIND_LABELS[code] ?? (code ? code[0]!.toUpperCase() + code.slice(1).replace(/_/g, " ") : "Check");
}

/** Wikilinks, Markdown links and quoted values in a message are data: set them in mono. */
function dataSpans(message: string): ReactNode[] {
  return message.split(/(!?\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|"[^"]*")/).map((part, i) =>
    i % 2 ? (
      <code key={i} className="mono">
        {part}
      </code>
    ) : (
      part
    ),
  );
}
