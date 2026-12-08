import { lazy, Suspense, useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { Vault } from "@aven/protocol";
import { EmptyState } from "../primitives/States.js";
import { useAction } from "../useAction.js";
import { useCandidates, type Candidate, type CandidateStore } from "./candidates.js";
import { MarkdownPreview } from "./MarkdownPreview.js";
import { commitMessage, type KnowledgeClient } from "./model.js";

const CodeEditor = lazy(() => import("../editor/CodeEditor.js"));

export interface CandidateReviewProps {
  client: Pick<KnowledgeClient, "saveNotes">;
  vaults: Vault[];
  store: CandidateStore;
  /** The source worktree's name, or undefined when it is gone (no link then). */
  worktreeName?: (machine: string, worktreeId: string) => string | undefined;
  onOpenWorktree?: (machine: string, worktreeId: string) => void;
  onNewDistill: () => void;
}

/**
 * The review queue: each candidate note with where it came from, why the
 * agent proposed it, its project and status. Drafts can be edited, approved
 * (saved to the vault, alone or as a batch with an editable commit message)
 * or rejected; rejected ones stay until "Clear rejected".
 */
export function CandidateReview({ client, vaults, store, worktreeName, onOpenWorktree, onNewDistill }: CandidateReviewProps) {
  useCandidates(store);
  const groups = vaults.map((v) => ({ vault: v, list: store.list(v.id) })).filter((g) => g.list.length > 0);

  if (groups.length === 0)
    return (
      <EmptyState
        title="Nothing to review"
        action={
          <button type="button" className="btn primary" onClick={onNewDistill}>
            New distill
          </button>
        }
      >
        <p>Distill a transcript, terminal output or a pasted chat: the notes your agent CLI proposes wait here until you approve or reject them.</p>
      </EmptyState>
    );

  return (
    <div className="kn-review-queue">
      {groups.map(({ vault, list }) => (
        <VaultCandidates
          key={vault.id}
          client={client}
          vault={vault}
          list={list}
          store={store}
          showVault={groups.length > 1}
          worktreeName={worktreeName}
          onOpenWorktree={onOpenWorktree}
        />
      ))}
    </div>
  );
}

function VaultCandidates({
  client,
  vault,
  list,
  store,
  showVault,
  worktreeName,
  onOpenWorktree,
}: {
  client: CandidateReviewProps["client"];
  vault: Vault;
  list: Candidate[];
  store: CandidateStore;
  showVault: boolean;
  worktreeName: CandidateReviewProps["worktreeName"];
  onOpenWorktree: CandidateReviewProps["onOpenWorktree"];
}) {
  const drafts = list.filter((c) => c.status === "draft");
  const rejected = list.filter((c) => c.status === "rejected");
  const approved = list.filter((c) => c.status === "approved");
  // Drafts are selected unless unticked, so a fresh distill is one click from saving.
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const selected = drafts.filter((c) => !unticked.has(c.id) && c.path.trim());
  const defaultMessage = commitMessage(selected);
  const [message, setMessage] = useState<string | null>(null); // null: follow the default
  const [push, setPush] = useState(vault.remoteUrl !== "");
  const save = useAction();
  const [result, setResult] = useState<{ sha: string; pushed: boolean; count: number; error: string } | null>(null);
  const remarks = drafts.find((c) => c.remarks)?.remarks;

  useEffect(() => setPush(vault.remoteUrl !== ""), [vault.remoteUrl]);

  const approve = async (cs: Candidate[], msg: string) => {
    const r = await save.run(() =>
      client.saveNotes({
        vaultId: vault.id,
        commitMessage: msg.trim(),
        push,
        notes: cs.map((c) => ({ path: c.path.trim(), markdown: c.markdown, appendToExisting: c.append })),
      }),
    );
    if (!r) return;
    store.approve(
      vault.id,
      cs.map((c) => c.id),
      r.commitSha,
      r.pushed,
    );
    setResult({ sha: r.commitSha, pushed: r.pushed, count: cs.length, error: r.error });
    setMessage(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void approve(selected, message ?? defaultMessage);
  };

  return (
    <section className="kn-vault-review" aria-label={`Candidates for ${vault.name}`}>
      <div className="kn-review-head">
        <h2>
          {showVault ? `${vault.name}: ` : ""}
          {drafts.length === 1 ? "1 draft" : `${drafts.length} drafts`} to review
        </h2>
        {!showVault ? <span className="muted small">Vault {vault.name}</span> : null}
      </div>
      {remarks ? (
        <blockquote className="kn-remarks" aria-label="Agent remarks">
          {remarks}
        </blockquote>
      ) : null}
      {result ? (
        <p className="kn-result" role="status">
          Saved {result.count === 1 ? "1 note" : `${result.count} notes`} in <code className="mono">{result.sha.slice(0, 12)}</code>{" "}
          {result.pushed ? <span className="tag">pushed</span> : push ? <span className="tag warn">not pushed</span> : <span className="tag">local commit</span>}
          {result.error ? <span className="form-error"> {result.error}</span> : null}
        </p>
      ) : null}

      {drafts.length ? (
        <form className="kn-drafts" onSubmit={submit} aria-label={`Approve drafts for ${vault.name}`}>
          <ul className="kn-cards">
            {drafts.map((c) => (
              <li key={c.id}>
                <CandidateCard
                  c={c}
                  checked={!unticked.has(c.id)}
                  onCheck={(on) =>
                    setUnticked((s) => {
                      const n = new Set(s);
                      if (on) n.delete(c.id);
                      else n.add(c.id);
                      return n;
                    })
                  }
                  busy={save.busy}
                  worktreeName={worktreeName}
                  onOpenWorktree={onOpenWorktree}
                  onEdit={(patch) => store.update(vault.id, c.id, patch)}
                  onApprove={() => void approve([c], commitMessage([c]))}
                  onReject={() => store.reject(vault.id, c.id)}
                />
              </li>
            ))}
          </ul>
          <div className="kn-approve-bar">
            <label className="kn-field kn-grow">
              <span className="kn-label">Commit message</span>
              <input className="input mono" value={message ?? defaultMessage} onChange={(e) => setMessage(e.target.value)} disabled={!selected.length} />
            </label>
            <label className="kn-check">
              <input type="checkbox" checked={push} onChange={(e) => setPush(e.target.checked)} disabled={!vault.remoteUrl} />
              {vault.remoteUrl ? "Push" : "Push (no remote)"}
            </label>
            <button type="submit" className="btn primary" disabled={save.busy || selected.length === 0}>
              {save.busy ? "Saving…" : `Approve ${selected.length} selected`}
            </button>
          </div>
          {save.error ? (
            <p className="form-error" role="alert">
              {save.error}
            </p>
          ) : null}
        </form>
      ) : (
        <p className="quiet">No drafts waiting in {vault.name}.</p>
      )}

      {rejected.length ? (
        <Decided
          title={`Rejected (${rejected.length})`}
          list={rejected}
          action={
            <button type="button" className="btn small-btn ghost" onClick={() => store.clear(vault.id, "rejected")}>
              Clear rejected
            </button>
          }
          row={(c) => (
            <button type="button" className="btn small-btn" onClick={() => store.restore(vault.id, c.id)} aria-label={`Restore ${c.title}`}>
              Restore
            </button>
          )}
        />
      ) : null}
      {approved.length ? (
        <Decided
          title={`Approved (${approved.length})`}
          list={approved}
          action={
            <button type="button" className="btn small-btn ghost" onClick={() => store.clear(vault.id, "approved")}>
              Clear approved
            </button>
          }
          row={(c) => (
            <span className="muted small">
              <code className="mono">{c.commitSha?.slice(0, 7)}</code> {c.pushed ? "pushed" : "local"}
            </span>
          )}
        />
      ) : null}
    </section>
  );
}

function CandidateCard({
  c,
  checked,
  onCheck,
  busy,
  worktreeName,
  onOpenWorktree,
  onEdit,
  onApprove,
  onReject,
}: {
  c: Candidate;
  checked: boolean;
  onCheck: (on: boolean) => void;
  busy: boolean;
  worktreeName: CandidateReviewProps["worktreeName"];
  onOpenWorktree: CandidateReviewProps["onOpenWorktree"];
  onEdit: (patch: Partial<Pick<Candidate, "path" | "markdown">>) => void;
  onApprove: () => void;
  onReject: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const s = c.source;
  const wtName = s.worktreeId ? worktreeName?.(s.machine ?? "", s.worktreeId) : undefined;
  return (
    <article className="kn-card" aria-label={`Candidate: ${c.title}`}>
      <div className="kn-card-head">
        <input type="checkbox" checked={checked} onChange={(e) => onCheck(e.target.checked)} aria-label={`Select ${c.title}`} />
        <span className="kn-kind">{c.kind || "note"}</span>
        <h3 className="kn-card-title">{c.title}</h3>
        <span className={`tag${c.append ? " warn" : ""}`}>{c.append ? "append" : "new note"}</span>
        <span className="tag kn-status">draft</span>
      </div>
      <p className={`kn-why${c.reason ? "" : " muted"}`}>
        <span className="kn-label">Why </span>
        {c.reason || "The agent gave no reason."}
      </p>
      <dl className="kn-card-facts">
        <dt>Source</dt>
        <dd>
          {s.label || "unknown"}
          {s.worktreeId && wtName && onOpenWorktree ? (
            <>
              {" · "}
              <button type="button" className="kn-link" onClick={() => onOpenWorktree(s.machine ?? "", s.worktreeId!)}>
                {wtName}
              </button>
            </>
          ) : s.worktreePath ? (
            <span className="mono"> · {s.worktreePath}</span>
          ) : null}
        </dd>
        <dt>Project</dt>
        <dd>{c.project || <span className="muted">none</span>}</dd>
        <dt>Proposed</dt>
        <dd>
          <time dateTime={new Date(c.createdAt).toISOString()}>{new Date(c.createdAt).toLocaleString()}</time>
        </dd>
      </dl>
      <label className="kn-field">
        <span className="kn-label">Path</span>
        <input className="input mono" value={c.path} onChange={(e) => onEdit({ path: e.target.value })} />
      </label>
      {editing ? (
        <div className="kn-note-body">
          <Suspense fallback={<pre className="kn-pre">{c.markdown}</pre>}>
            <CodeEditor path={`/aven-review/${c.id}.md`} value={c.markdown} language="markdown" onChange={(text) => onEdit({ markdown: text })} onSave={() => {}} />
          </Suspense>
          <MarkdownPreview markdown={c.markdown} />
        </div>
      ) : null}
      <div className="row kn-card-actions">
        <button type="button" className="btn small-btn" aria-expanded={editing} onClick={() => setEditing((e) => !e)}>
          {editing ? "Done editing" : "Edit"}
        </button>
        <button type="button" className="btn small-btn primary" disabled={busy || !c.path.trim()} onClick={onApprove}>
          Approve
        </button>
        <button type="button" className="btn small-btn ghost" onClick={onReject}>
          Reject
        </button>
      </div>
    </article>
  );
}

function Decided({
  title,
  list,
  action,
  row,
}: {
  title: string;
  list: Candidate[];
  action: ReactNode;
  row: (c: Candidate) => ReactNode;
}) {
  return (
    <section className="kn-decided" aria-label={title}>
      <div className="kn-review-head">
        <h3 className="kn-decided-head">{title}</h3>
        {action}
      </div>
      <ul className="kn-decided-list">
        {list.map((c) => (
          <li key={c.id}>
            <span className="kn-kind">{c.kind || "note"}</span>
            <span className="kn-decided-title">{c.title}</span>
            <span className="mono muted small kn-ellipsis">{c.path}</span>
            {row(c)}
          </li>
        ))}
      </ul>
    </section>
  );
}
