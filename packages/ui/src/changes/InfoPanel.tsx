import { useEffect, useState, type ReactNode } from "react";
import { Copy, FolderOpen, Trash2 } from "lucide-react";
import type { AvenClient, Worktree, WorktreeInfo } from "@aven/protocol";
import { describeError, isUnimplemented } from "../errors.js";
import { Icon, ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { ErrorState, LoadingState } from "../primitives/States.js";
import { ago } from "../statusbar/format.js";
import type { GitChangesState } from "./gitChanges.js";
import { summary } from "./model.js";
import "./changes.css";

/**
 * The Info tab: the facts the old worktree header had, and more. Project
 * and machine; branch (or detached) and upstream with ahead/behind; HEAD
 * sha, subject and age; path with Copy (the one copy control, beside the
 * path); main checkout or linked worktree; uncommitted counts linking to
 * Changes; the remote URL. Then Open in Files and Remove worktree (not for
 * the main checkout).
 */
export function InfoPanel({
  client,
  worktree,
  projectName,
  machineName,
  git,
  onChanges,
  onCopy,
  onFiles,
  onRemove,
}: {
  client: AvenClient | null;
  worktree: Worktree;
  projectName: string;
  machineName: string;
  git: GitChangesState;
  /** The dirty counts link to the Changes tab. */
  onChanges: () => void;
  onCopy: (text: string, what: string) => void;
  onFiles: () => void;
  /** Absent for the main checkout. */
  onRemove?: (() => void) | undefined;
}) {
  const [info, setInfo] = useState<WorktreeInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // HEAD moves with commits: reload with the changes (they refresh on the same watches).
  useEffect(() => {
    if (!client) return;
    let live = true;
    client
      .worktreeInfo(worktree.id)
      .then((i) => live && (setInfo(i), setError(null), setNow(Date.now())))
      .catch((e) => live && setError(isUnimplemented(e) ? "This machine's daemon is older and cannot read branch details. Update Aven on it." : describeError(e)));
    return () => {
      live = false;
    };
  }, [client, worktree.id, git.seq]);

  const sha = info?.headSha || worktree.headSha;
  const branch = info ? info.branch : worktree.branch;
  const d = git.data;
  const dirty = d ? summary(d) : "";

  return (
    <div className="info-panel">
      <dl className="info-facts">
        <Fact label="Project">{projectName}</Fact>
        <Fact label="Machine">{machineName}</Fact>
        <Fact label="Branch">{branch ? <span className="mono">{branch}</span> : <span className="muted">Detached HEAD</span>}</Fact>
        <Fact label="Upstream">
          {!info ? (
            <span className="muted">{error ? "—" : "…"}</span>
          ) : info.upstream ? (
            <>
              <span className="mono">{info.upstream}</span>
              <span className="info-sub">{aheadBehind(info.ahead, info.behind)}</span>
            </>
          ) : (
            <span className="muted">{branch ? "Not tracking a remote branch" : "None while detached"}</span>
          )}
        </Fact>
        <Fact label="HEAD">
          {sha ? (
            <>
              <span className="mono" title={sha}>
                {sha.slice(0, 7)}
              </span>
              {info?.headSubject ? <span className="info-subject">{info.headSubject}</span> : null}
              {info && info.headTimeUnixMs > 0n ? <span className="info-sub">{ago(Number(info.headTimeUnixMs), now)}</span> : null}
            </>
          ) : (
            <span className="muted">No commits yet</span>
          )}
        </Fact>
        <Fact label="Path">
          <span className="info-path">
            <span className="mono">{breakable(worktree.path)}</span>
            <IconButton icon={Copy} label="Copy path" iconSize={ICON.sm} onClick={() => onCopy(worktree.path, "path")} />
          </span>
        </Fact>
        <Fact label="Checkout">{worktree.isMain ? "Main checkout" : "Linked worktree"}</Fact>
        <Fact label="Changes">
          {d ? (
            dirty ? (
              <button type="button" className="link-btn" onClick={onChanges}>
                {dirty}
              </button>
            ) : (
              <span className="muted">None uncommitted</span>
            )
          ) : (
            <span className="muted">{git.error ? "—" : "…"}</span>
          )}
        </Fact>
        <Fact label="Remote">
          {info?.remoteUrl ? (
            <span className="mono info-url">
              {info.remoteName !== "origin" ? `${info.remoteName} · ` : ""}
              {info.remoteUrl}
            </span>
          ) : (
            <span className="muted">{info ? "No remote" : error ? "—" : "…"}</span>
          )}
        </Fact>
      </dl>
      {!info && !error && client ? <LoadingState label="Reading branch details…" /> : null}
      {error ? <ErrorState message={error} /> : null}
      <div className="info-actions">
        <button type="button" className="btn small-btn" onClick={onFiles} disabled={!client}>
          <Icon icon={FolderOpen} size={ICON.sm} />
          Open in Files
        </button>
        {onRemove ? (
          <button type="button" className="btn ghost small-btn info-remove" onClick={onRemove} disabled={!client}>
            <Icon icon={Trash2} size={ICON.sm} />
            Remove worktree…
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="info-fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** Lets a long path wrap after its slashes instead of mid-name. */
function breakable(path: string): ReactNode {
  return path.split("/").map((part, i) => (
    <span key={i}>
      {i > 0 ? "/" : ""}
      {part}
      <wbr />
    </span>
  ));
}

function aheadBehind(ahead: number, behind: number): string {
  if (ahead === 0 && behind === 0) return "Up to date";
  const parts = [];
  if (ahead > 0) parts.push(`${ahead} ahead`);
  if (behind > 0) parts.push(`${behind} behind`);
  return parts.join(", ");
}
