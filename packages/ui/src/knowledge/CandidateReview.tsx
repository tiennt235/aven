import { lazy, Suspense, useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import type { Vault } from "@aven/protocol";
import { ArchiveRestore, BrushCleaning, Check, Pencil } from "lucide-react";
import { ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { EmptyState } from "../primitives/States.js";
import { useAction } from "../useAction.js";
import { useCandidates, type Candidate, type CandidateStore, type KeptDistillSource, type ResolveSource } from "./candidates.js";
import { MarkdownPreview, stripFrontmatter } from "./MarkdownPreview.js";
import { LintWarnings, useDraftLint } from "./LintWarnings.js";
import type { DraftNote } from "@aven/protocol";
import { commitMessage, type KnowledgeClient } from "./model.js";
import { RelativeTime } from "./RelativeTime.js";

const CodeEditor = lazy(() => import("../editor/CodeEditor.js"));

export interface CandidateReviewProps {
  /** lintNotes, when present, checks drafts against Obsidian's rules. */
  client: Pick<KnowledgeClient, "saveNotes"> & Partial<Pick<KnowledgeClient, "lintNotes">>;
  vaults: Vault[];
  store: CandidateStore;
  /** The candidate's session (if it still exists) or worktree, as a link. */
  sourceLink?: ResolveSource | undefined;
  onNewDistill: () => void;
}

/**
 * The review queue: each candidate note with where it came from, why the
 * agent proposed it, its project and status. Drafts can be edited, approved
 * (saved to the vault, alone or as a batch with an editable commit message)
 * or rejected; rejected ones stay until "Clear rejected".
 */
export function CandidateReview({ client, vaults, store, sourceLink, onNewDistill }: CandidateReviewProps) {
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
          sourceLink={sourceLink}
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
  sourceLink,
}: {
  client: CandidateReviewProps["client"];
  vault: Vault;
  list: Candidate[];
  store: CandidateStore;
  showVault: boolean;
  sourceLink: CandidateReviewProps["sourceLink"];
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
  const lint = useDraftLint(client, vault.id, drafts);

  useEffect(() => setPush(vault.remoteUrl !== ""), [vault.remoteUrl]);

  // Each distill's material, shown once above its drafts.
  const kept = distillSources(store, drafts);
  const keepOf = (k: KeptDistillSource) => k.keep ?? vault.keepSources;

  /** Saves cs, one commit per distill so each carries its own source. msg overrides the default messages. */
  const approve = async (cs: Candidate[], msg: string | null) => {
    const groups = new Map<string, Candidate[]>();
    for (const c of cs) groups.set(c.distillId ?? "", [...(groups.get(c.distillId ?? "") ?? []), c]);
    const r = await save.run(async () => {
      let last = { sha: "", pushed: true, error: "" };
      for (const [distillId, group] of groups) {
        const k = store.keptSource(vault.id, distillId);
        const res = await client.saveNotes({
          vaultId: vault.id,
          commitMessage: (msg ?? commitMessage(group)).trim(),
          push,
          notes: group.map((c) => ({ path: c.path.trim(), markdown: c.markdown, appendToExisting: c.append })),
          ...(k ? { source: k.source, keepSource: keepOf(k) } : {}),
        });
        store.approve(
          vault.id,
          group.map((c) => c.id),
          res.commitSha,
          res.pushed,
        );
        if (k && res.sourcePath) store.sourceSaved(vault.id, distillId, res.sourcePath);
        last = { sha: res.commitSha, pushed: last.pushed && res.pushed, error: [last.error, res.error].filter(Boolean).join(" ") };
      }
      return last;
    });
    if (!r) return;
    setResult({ ...r, count: cs.length });
    setMessage(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void approve(selected, message);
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
          {kept.map(({ distillId, kept: k, label }) => (
            <KeepSource
              key={distillId}
              kept={k}
              keep={keepOf(k)}
              label={kept.length > 1 ? label : ""}
              onChange={(on) => store.setKeepSource(vault.id, distillId, on)}
            />
          ))}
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
                  sourceLink={sourceLink}
                  lint={lint.get(c.id)}
                  onEdit={(patch) => store.update(vault.id, c.id, patch)}
                  onApprove={() => void approve([c], null)}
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
            <IconButton icon={BrushCleaning} iconSize={ICON.sm} label="Clear rejected" onClick={() => store.clear(vault.id, "rejected")} />
          }
          row={(c) => (
            <IconButton icon={ArchiveRestore} iconSize={ICON.sm} label={`Restore ${c.title}`} onClick={() => store.restore(vault.id, c.id)} />
          )}
        />
      ) : null}
      {approved.length ? (
        <Decided
          title={`Approved (${approved.length})`}
          list={approved}
          action={
            <IconButton icon={BrushCleaning} iconSize={ICON.sm} label="Clear approved" onClick={() => store.clear(vault.id, "approved")} />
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

/** The drafts' distills that returned a source, in the order of their drafts. */
function distillSources(store: CandidateStore, drafts: Candidate[]) {
  const out: { distillId: string; kept: KeptDistillSource; label: string }[] = [];
  const seen = new Set<string>();
  for (const c of drafts) {
    if (!c.distillId || seen.has(c.distillId)) continue;
    seen.add(c.distillId);
    const k = store.keptSource(c.vaultId, c.distillId);
    if (k) out.push({ distillId: c.distillId, kept: k, label: c.source.label });
  }
  return out;
}

/** 1.2 KB, 34 KB. */
function size(text: string): string {
  const n = new TextEncoder().encode(text).length;
  return n < 1024 ? `${n} B` : n < 10240 ? `${(n / 1024).toFixed(1)} KB` : `${Math.round(n / 1024)} KB`;
}

/**
 * The per-distill "Keep the source" toggle: whether save_notes writes the
 * distill's material to Sources/ and links each note to it.
 */
function KeepSource({ kept, keep, label, onChange }: { kept: KeptDistillSource; keep: boolean; label: string; onChange: (on: boolean) => void }) {
  const s = kept.source;
  const hint = useId();
  return (
    <div className={`kn-keep-source${keep ? " on" : ""}`}>
      <label className="kn-check">
        <input type="checkbox" checked={keep} aria-describedby={hint} onChange={(e) => onChange(e.target.checked)} />
        {label ? `Keep the source: ${label}` : "Keep the source"}
      </label>
      <p className="muted small" id={hint}>
        {keep ? (
          <>
            Saved with the notes as <code className="mono">{s.path}</code> ({size(s.body)}
            {s.truncated ? ", cut at 200 KB" : ""}); new notes link it in <code className="mono">sources</code>, appended sections in a Source line.
          </>
        ) : (
          "Not saved: the notes keep no copy of the material they came from."
        )}
      </p>
    </div>
  );
}

function CandidateCard({
  c,
  checked,
  onCheck,
  busy,
  sourceLink,
  lint,
  onEdit,
  onApprove,
  onReject,
}: {
  c: Candidate;
  checked: boolean;
  onCheck: (on: boolean) => void;
  busy: boolean;
  sourceLink: CandidateReviewProps["sourceLink"];
  lint: DraftNote | undefined;
  onEdit: (patch: Partial<Pick<Candidate, "path" | "markdown">>) => void;
  onApprove: () => void;
  onReject: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const s = c.source;
  const link = sourceLink?.(s);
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
      <LintWarnings title={c.title} lint={lint} onFix={(markdown) => onEdit({ markdown })} />
      <dl className="kn-card-facts">
        <dt>Source</dt>
        <dd>
          {s.label || "unknown"}
          {link ? (
            <>
              {" · "}
              <button type="button" className="kn-link" onClick={link.open}>
                {link.label}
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
          <RelativeTime ms={c.createdAt} />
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
      ) : (
        <NoteExcerpt c={c} />
      )}
      <div className="row kn-card-actions">
        <IconButton icon={editing ? Check : Pencil} iconSize={ICON.sm} label={editing ? "Done editing" : "Edit"} aria-expanded={editing} onClick={() => setEditing((e) => !e)} />
        <button type="button" className="btn small-btn" disabled={busy || !c.path.trim()} onClick={onApprove}>
          Approve
        </button>
        <button type="button" className="btn small-btn ghost" onClick={onReject}>
          Reject
        </button>
      </div>
    </article>
  );
}

/**
 * What Approve commits, before anyone opens Edit: the note rendered (its
 * frontmatter is the facts above), cut at about eight lines with "Show all".
 * An append shows the section that will be added to the existing note.
 */
function NoteExcerpt({ c }: { c: Candidate }) {
  const [all, setAll] = useState(false);
  const id = useId();
  const body = stripFrontmatter(c.markdown);
  const long = body.split("\n").length > 8 || body.length > 600;
  return (
    <section className={`kn-excerpt${all || !long ? " open" : ""}`} aria-label={c.append ? `Section to append to ${c.path}` : `Note: ${c.title}`}>
      {c.append ? (
        <p className="kn-excerpt-head small muted">
          Appended to <code className="mono">{c.path || "the existing note"}</code>
        </p>
      ) : null}
      <div className="kn-excerpt-body" id={id}>
        {body.trim() ? <MarkdownPreview markdown={body} /> : <p className="quiet">The note has no text.</p>}
      </div>
      {long ? (
        <button type="button" className="kn-link kn-excerpt-toggle small" aria-expanded={all} aria-controls={id} onClick={() => setAll((a) => !a)}>
          {all ? "Show less" : "Show all"}
        </button>
      ) : null}
    </section>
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
