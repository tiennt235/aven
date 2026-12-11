import { useEffect, useMemo, useState, type ReactNode } from "react";
import { FileText, FolderSearch, RotateCw } from "lucide-react";
import type { AvenClient, GitDiff } from "@aven/protocol";
import { describeError } from "../errors.js";
import { formatSize, joinPath, readGitWhole, readWhole } from "../files.js";
import { BinaryDiff, MAX_DIFF_IMAGE, type SideReader } from "./BinaryDiff.js";
import { IconButton } from "../primitives/IconButton.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import { parseDiff, type DiffLine } from "./diff.js";
import { wordHighlights, type Span } from "./wordDiff.js";
import { sideLabel, type DiffSpec } from "./model.js";
import "./changes.css";

/** Rows drawn before "Show all": a 1 MiB diff can hold tens of thousands. */
const FIRST_ROWS = 4000;

/**
 * One path's diff, read-only, as a tab beside the file tabs: a header with
 * the path, which side (Staged, Unstaged, Untracked, Conflict), +/- counts,
 * Refresh, Open file and Reveal in Files; then the hunks with old and new
 * line numbers. A binary file shows its images (BinaryDiff.tsx) or a
 * notice with Open. Added and removed lines carry a + or − as text, so the
 * tint is never the only mark. Paired removed and added lines mark the
 * words that changed with a stronger tint (wordDiff.ts). Reloads when the worktree's changes do
 * (seq), keeping the old text on screen meanwhile.
 */
export function DiffView({
  client,
  worktreeId,
  worktreePath,
  spec,
  seq,
  onOpenFile,
  onReveal,
}: {
  client: AvenClient | null;
  worktreeId: string;
  /** The worktree's root on its machine: the work tree side of a binary file is read from there. */
  worktreePath: string;
  spec: DiffSpec;
  /** The worktree's changes reloaded: fetch again. */
  seq: number;
  /** Absent when the file is gone from the work tree (deleted). */
  onOpenFile?: (() => void) | undefined;
  onReveal?: (() => void) | undefined;
}) {
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [all, setAll] = useState(false);
  useEffect(() => {
    if (!client) return;
    let live = true;
    client
      .gitDiff({ worktreeId, path: spec.path, staged: spec.staged, origPath: spec.origPath ?? "" })
      .then((d) => live && (setDiff(d), setError(null)))
      .catch((e) => live && setError(describeError(e)));
    return () => {
      live = false;
    };
  }, [client, worktreeId, spec.path, spec.staged, spec.origPath, seq, reload]);
  const parsed = useMemo(() => (diff && !diff.binary ? parseDiff(diff.text) : null), [diff]);
  const rows = useMemo(() => (parsed ? (all ? parsed.lines : parsed.lines.slice(0, FIRST_ROWS)) : []), [parsed, all]);
  // Only the rows on screen: "Show all" computes the rest when asked.
  const words = useMemo(() => wordHighlights(rows, parsed?.combined), [rows, parsed]);
  const sides = useMemo(() => binarySides(client, worktreeId, worktreePath, spec), [client, worktreeId, worktreePath, spec]);
  const [size, setSize] = useState<bigint | undefined>(undefined);
  useEffect(() => {
    if (!client || !diff?.binary || spec.status === "D") return;
    let live = true;
    client.statPath(joinPath(worktreePath, spec.path)).then(
      (e) => live && setSize(e.size),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [client, diff?.binary, worktreePath, spec.path, spec.status, seq, reload]);

  return (
    <section className="diff-view" aria-label={`Changes in ${spec.path}, ${sideLabel(spec.group).toLowerCase()}`}>
      <header className="diff-head">
        <span className={`diff-side diff-side-${spec.group}`}>{sideLabel(spec.group)}</span>
        <span className="diff-path mono" title={spec.path}>
          {spec.origPath ? (
            <>
              <span className="diff-from">{spec.origPath}</span> → {spec.path}
            </>
          ) : (
            spec.path
          )}
        </span>
        {parsed && (parsed.added > 0 || parsed.removed > 0) ? (
          <span className="diff-counts" aria-label={[parsed.added > 0 ? `${parsed.added} added` : "", parsed.removed > 0 ? `${parsed.removed} removed` : ""].filter(Boolean).join(", ")}>
            {parsed.added > 0 ? <span className="diff-add-n">+{parsed.added}</span> : null}
            {parsed.removed > 0 ? <span className="diff-del-n">−{parsed.removed}</span> : null}
          </span>
        ) : null}
        <span className="diff-actions">
          <IconButton icon={RotateCw} label="Refresh diff" onClick={() => setReload((n) => n + 1)} disabled={!client} />
          <IconButton icon={FileText} label="Open file" description={onOpenFile ? undefined : "The file is deleted in the work tree"} onClick={onOpenFile} disabled={!onOpenFile} />
          <IconButton icon={FolderSearch} label="Reveal in Files" onClick={onReveal} disabled={!onReveal} />
        </span>
      </header>
      {parsed && parsed.facts.length > 0 ? <p className="diff-facts">{parsed.facts.join(" · ")}</p> : null}
      <div className="diff-body">
        {!client ? (
          <EmptyState>Not connected.</EmptyState>
        ) : error && !diff ? (
          <ErrorState message={error} onRetry={() => setReload((n) => n + 1)} />
        ) : !diff ? (
          <LoadingState label="Loading diff…" />
        ) : diff.binary ? (
          <BinaryDiff path={spec.path} oldSide={sides.old} newSide={sides.new} size={size} onOpenFile={onOpenFile} reloadKey={`${spec.path}:${spec.staged}:${seq}:${reload}`} />
        ) : rows.length === 0 ? (
          <EmptyState>No differences left: this side matches. Refresh the Changes list.</EmptyState>
        ) : (
          <>
            {error ? <ErrorState message={`Refresh failed: ${error}`} /> : null}
            {diff.truncated ? <p className="diff-notice">Showing the first 1 MiB of this diff.</p> : null}
            <table className={`diff-table ${parsed!.combined ? "combined" : ""}`}>
              <thead className="visually-hidden">
                <tr>
                  <th scope="col">Old line</th>
                  <th scope="col">New line</th>
                  <th scope="col">Change</th>
                  <th scope="col">Text</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((l, i) => (
                  <Row key={i} line={l} words={words.get(i)} />
                ))}
              </tbody>
            </table>
            {parsed!.lines.length > rows.length ? (
              <div className="diff-more">
                <button type="button" className="btn small-btn" onClick={() => setAll(true)}>
                  Show all {parsed!.lines.length.toLocaleString()} lines
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

/**
 * Where each side of a binary change comes from. Unstaged: the index, then
 * the work tree. Staged: HEAD (the old path of a rename), then the index.
 * Conflicts: HEAD, then the work tree. Added and untracked files have no
 * old side, deleted ones no new side.
 */
export function binarySides(client: AvenClient | null, worktreeId: string, worktreePath: string, spec: DiffSpec): { old: SideReader; new: SideReader } {
  if (!client) return { old: null, new: null };
  const git = (rev: string, p: string) => () => readGitWhole(client, worktreeId, p, rev, MAX_DIFF_IMAGE);
  const work = async () => {
    const abs = joinPath(worktreePath, spec.path);
    const e = await client.statPath(abs);
    if (Number(e.size) > MAX_DIFF_IMAGE) throw new Error(`it is ${formatSize(e.size)}; images over ${formatSize(MAX_DIFF_IMAGE)} are not shown`);
    return readWhole(client, abs, undefined, MAX_DIFF_IMAGE);
  };
  const added = spec.status === "A" || spec.status === "?";
  const old = added ? null : spec.staged || spec.group === "conflicted" ? git("HEAD", spec.origPath ?? spec.path) : git("", spec.path);
  const neu = spec.status === "D" ? null : spec.staged ? git("", spec.path) : work;
  return { old, new: neu };
}

const SIGN: Record<DiffLine["kind"], string> = { add: "+", del: "−", context: "", hunk: "", note: "" };
const SR: Record<DiffLine["kind"], string> = { add: "added", del: "removed", context: "", hunk: "", note: "" };

function Row({ line, words }: { line: DiffLine; words?: Span[] | undefined }) {
  if (line.kind === "hunk") {
    return (
      <tr className="diff-hunk">
        <td colSpan={4}>
          <span className="mono">
            Line {line.new}
            {line.text ? <span className="diff-hunk-ctx"> · {line.text}</span> : null}
          </span>
        </td>
      </tr>
    );
  }
  if (line.kind === "note") {
    return (
      <tr className="diff-note">
        <td colSpan={4}>{line.text}</td>
      </tr>
    );
  }
  return (
    <tr className={`diff-line diff-${line.kind}`}>
      <td className="diff-n">{line.old ?? ""}</td>
      <td className="diff-n">{line.new ?? ""}</td>
      <td className="diff-sign">
        <span aria-hidden>{SIGN[line.kind]}</span>
        {SR[line.kind] ? <span className="visually-hidden">{SR[line.kind]}</span> : null}
      </td>
      <td className="diff-text">{words ? <Marked text={line.text} spans={words} /> : line.text || " "}</td>
    </tr>
  );
}

/** The text with its changed ranges wrapped; plain inline spans, so a copy is the plain line. */
function Marked({ text, spans }: { text: string; spans: Span[] }) {
  const out: ReactNode[] = [];
  let at = 0;
  for (const [a, b] of spans) {
    if (a > at) out.push(text.slice(at, a));
    out.push(
      <span key={a} className="diff-word">
        {text.slice(a, b)}
      </span>,
    );
    at = b;
  }
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}
