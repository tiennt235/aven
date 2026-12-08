import { ArrowLeft } from "lucide-react";
import { Icon } from "../icons.js";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { DistillDraft, SaveNotesResult, Vault } from "@aven/protocol";
import { useAction } from "../useAction.js";
import { MarkdownPreview } from "./MarkdownPreview.js";
import { TranscriptSource, type TranscriptSelection } from "./TranscriptSource.js";
import { commitMessage, transcriptText, type KnowledgeClient, type KnowledgeSource, type TranscriptsClient } from "./model.js";
import "./knowledge.css";

const CodeEditor = lazy(() => import("../editor/CodeEditor.js"));

export interface KnowledgePanelProps {
  client: KnowledgeClient;
  /**
   * Client of the machine the worktree is on, for its agent transcripts;
   * default client (the host). Vaults and distill always use client.
   */
  transcriptsClient?: TranscriptsClient;
  /** Name of that machine, for labelling its transcripts in the prompt. */
  transcriptsMachine?: string;
  /** Current worktree path (on the transcripts machine): transcripts are filtered to it by default. */
  cwd?: string;
  /** Current project: picks its default vault and goes in the notes' frontmatter. */
  projectId?: string;
  /** Opens the panel with a source already chosen, e.g. a terminal selection. */
  initialSource?: KnowledgeSource;
  /** Agent CLI that distills; default claude-code. */
  kind?: string;
  onClose?: () => void;
}

type Tab = "transcripts" | "terminal" | "paste";

/** One element of DistillRequest.sources, in init (plain object) form. */
type SourceInit = NonNullable<Parameters<KnowledgeClient["distill"]>[0]["sources"]> extends readonly (infer E)[] ? E : never;

/** A proposed note under review. */
interface ReviewNote {
  path: string;
  markdown: string;
  append: boolean;
  accepted: boolean;
}

/**
 * Turn agent transcripts, terminal output or pasted chats into vault
 * notes: pick sources, distill with the user's agent CLI, review each
 * proposed note, then commit (and push) the accepted ones.
 */
export function KnowledgePanel({
  client,
  transcriptsClient,
  transcriptsMachine,
  cwd,
  projectId,
  initialSource,
  kind,
  onClose,
}: KnowledgePanelProps) {
  // The host distills; it can read a transcript file only if it is its own.
  const remoteTranscripts = transcriptsClient !== undefined && transcriptsClient !== (client as unknown);
  const [tab, setTab] = useState<Tab>(() =>
    initialSource?.kind === "terminal" ? "terminal" : initialSource?.kind === "paste" ? "paste" : "transcripts",
  );
  const [terminal, setTerminal] = useState(initialSource?.kind === "terminal" ? initialSource.text : "");
  const [paste, setPaste] = useState(initialSource?.kind === "paste" ? initialSource.text : "");
  const [transcript, setTranscript] = useState<TranscriptSelection | null>(null);
  const [instructions, setInstructions] = useState("");
  const [vaults, setVaults] = useState<Vault[] | null>(null);
  const [vaultId, setVaultId] = useState("");
  const [draft, setDraft] = useState<DistillDraft | null>(null);
  const loadVaults = useAction();
  const distill = useAction();
  // Cancel aborts the call, which stops the agent CLI on the daemon.
  const abort = useRef<AbortController | null>(null);
  const [waiting, setWaiting] = useState(false);
  useEffect(() => () => abort.current?.abort(), []);

  // Re-opened with a new terminal selection: show it.
  useEffect(() => {
    if (initialSource?.kind === "terminal") {
      setTerminal(initialSource.text);
      setTab("terminal");
      setDraft(null);
    }
  }, [initialSource]);

  useEffect(() => {
    void loadVaults.run(async () => {
      const list = await client.listVaults();
      setVaults(list);
      const preferred = list.find((v) => projectId && v.defaultForProjectIds.includes(projectId)) ?? list[0];
      setVaultId((id) => id || preferred?.id || "");
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, projectId]);

  const terminalLabel = initialSource?.kind === "terminal" ? (initialSource.label ?? "terminal selection") : "terminal selection";
  const pasteLabel = initialSource?.kind === "paste" ? (initialSource.label ?? "pasted chat") : "pasted chat";

  const sources = useMemo(() => {
    const out: SourceInit[] = [];
    if (transcript && remoteTranscripts) {
      // Another machine's file: send the selected messages themselves.
      const picked = new Set(transcript.indexes);
      const title = transcript.transcript.summary?.title ?? "";
      out.push({
        kind: {
          case: "text",
          value: {
            label: `transcript "${title}" on ${transcriptsMachine || "another machine"}`,
            text: transcriptText(transcript.transcript.messages.filter((m) => picked.has(m.index))),
          },
        },
      });
    } else if (transcript) {
      out.push({ kind: { case: "transcript", value: { path: transcript.path, messageIndexes: transcript.indexes } } });
    }
    if (terminal.trim()) out.push({ kind: { case: "text", value: { label: terminalLabel, text: terminal } } });
    if (paste.trim()) out.push({ kind: { case: "text", value: { label: pasteLabel, text: paste } } });
    return out;
  }, [transcript, terminal, paste, terminalLabel, pasteLabel, remoteTranscripts, transcriptsMachine]);

  const summary = [
    transcript ? `${transcript.indexes.length} transcript message${transcript.indexes.length === 1 ? "" : "s"}` : "",
    terminal.trim() ? "terminal text" : "",
    paste.trim() ? "pasted text" : "",
  ].filter(Boolean);

  const run = async (e: FormEvent) => {
    e.preventDefault();
    const ctl = new AbortController();
    abort.current = ctl;
    setWaiting(true);
    const d = await distill.run(() =>
      client.distill(
        { vaultId, sources, instructions: instructions.trim(), projectId: projectId ?? "", kind: kind ?? "" },
        { signal: ctl.signal },
      ),
    );
    if (ctl.signal.aborted) {
      distill.clear(); // cancelled: the abort is not an error to show
      return;
    }
    abort.current = null;
    setWaiting(false);
    if (d) setDraft(d);
  };

  const vault = vaults?.find((v) => v.id === vaultId);

  if (draft && vault) {
    return (
      <Review
        client={client}
        vault={vault}
        draft={draft}
        onBack={() => setDraft(null)}
        onClose={onClose}
        onSaved={() => {
          // Saved: clear the selection so the next distill starts fresh.
          setTranscript(null);
          setTerminal("");
          setPaste("");
          setInstructions("");
        }}
      />
    );
  }

  return (
    <form className="kn-panel" onSubmit={run} aria-label="Distill into notes">
      <div className="kn-panel-head">
        <h2>Distill into notes</h2>
        {onClose ? (
          <button type="button" className="btn small-btn ghost" onClick={onClose}>
            Close
          </button>
        ) : null}
      </div>
      <div className="tabs kn-tabs" role="tablist">
        {(
          [
            ["transcripts", "Transcripts"],
            ["terminal", "Terminal"],
            ["paste", "Paste"],
          ] as const
        ).map(([id, label]) => (
          <div key={id} className={`tab${tab === id ? " active" : ""}`}>
            <button type="button" role="tab" aria-selected={tab === id} className="tab-label" onClick={() => setTab(id)}>
              {label}
            </button>
          </div>
        ))}
      </div>
      <div className="kn-source" role="tabpanel">
        {/* Kept mounted so a selection survives switching tabs. */}
        <div hidden={tab !== "transcripts"}>
          <TranscriptSource
            client={transcriptsClient ?? client}
            cwd={cwd}
            initialPath={initialSource?.kind === "transcript" ? initialSource.path : undefined}
            initialIndexes={initialSource?.kind === "transcript" ? initialSource.messageIndexes : undefined}
            onChange={setTranscript}
          />
        </div>
        {tab === "terminal" ? (
          <label className="kn-field">
            <span className="kn-label">Terminal selection</span>
            <textarea
              className="input mono kn-textarea"
              value={terminal}
              placeholder="Select text in a terminal and choose “Distill into notes”, or paste terminal output here."
              onChange={(e) => setTerminal(e.target.value)}
            />
          </label>
        ) : null}
        {tab === "paste" ? (
          <label className="kn-field">
            <span className="kn-label">Pasted chat</span>
            <textarea
              className="input kn-textarea"
              value={paste}
              placeholder="Paste a conversation from claude.ai, ChatGPT, Slack…"
              onChange={(e) => setPaste(e.target.value)}
            />
          </label>
        ) : null}
      </div>

      <div className="kn-distill">
        <label className="kn-field">
          <span className="kn-label">Instructions (optional)</span>
          <input
            className="input"
            value={instructions}
            placeholder="e.g. focus on the retry decision"
            onChange={(e) => setInstructions(e.target.value)}
          />
        </label>
        <div className="kn-pair">
          <label className="kn-field">
            <span className="kn-label">Vault</span>
            <select className="input" value={vaultId} onChange={(e) => setVaultId(e.target.value)} disabled={!vaults?.length}>
              {vaults?.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          </label>
          <div className="kn-field">
            <span className="kn-label">Sources</span>
            <span className="small">{summary.length ? summary.join(", ") : <span className="muted">nothing selected</span>}</span>
          </div>
        </div>
        {vaults && vaults.length === 0 ? <p className="warn-text small">Connect a vault in Settings → Knowledge first.</p> : null}
        {loadVaults.error ? <p className="form-error" role="alert">{loadVaults.error}</p> : null}
        {distill.error && !waiting ? <p className="form-error" role="alert">{distill.error}</p> : null}
        <div className="row">
          <button type="submit" className="btn primary" disabled={waiting || !vaultId || sources.length === 0}>
            {waiting ? (
              <>
                <span className="kn-spinner" aria-hidden="true" /> Distilling…
              </>
            ) : (
              "Distill"
            )}
          </button>
          {waiting ? (
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  abort.current?.abort();
                  abort.current = null;
                  setWaiting(false);
                }}
              >
                Cancel
              </button>
              <span className="muted small" role="status">
                Your agent CLI is drafting notes; this can take a minute.
              </span>
            </>
          ) : null}
        </div>
      </div>
    </form>
  );
}

function Review({
  client,
  vault,
  draft,
  onBack,
  onSaved,
  onClose,
}: {
  client: KnowledgeClient;
  vault: Vault;
  draft: DistillDraft;
  onBack: () => void;
  onSaved: () => void;
  onClose?: (() => void) | undefined;
}) {
  const [notes, setNotes] = useState<ReviewNote[]>(() =>
    draft.notes.map((n) => ({ path: n.path, markdown: n.markdown, append: n.appendToExisting, accepted: true })),
  );
  const accepted = notes.filter((n) => n.accepted && n.path.trim());
  const [message, setMessage] = useState(() => commitMessage(accepted));
  const [messageEdited, setMessageEdited] = useState(false);
  const [push, setPush] = useState(vault.remoteUrl !== "");
  const [result, setResult] = useState<SaveNotesResult | null>(null);
  const save = useAction();

  // Keep the prefilled message in step with the accepted notes until edited.
  useEffect(() => {
    if (!messageEdited) setMessage(commitMessage(accepted));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notes, messageEdited]);

  const update = (i: number, patch: Partial<ReviewNote>) => setNotes((ns) => ns.map((n, j) => (j === i ? { ...n, ...patch } : n)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await save.run(() =>
      client.saveNotes({
        vaultId: vault.id,
        commitMessage: message.trim(),
        push,
        notes: accepted.map((n) => ({ path: n.path.trim(), markdown: n.markdown, appendToExisting: n.append })),
      }),
    );
    if (r) {
      setResult(r);
      onSaved();
    }
  };

  if (result) {
    return (
      <div className="kn-panel kn-saved" role="status" aria-label="Notes saved">
        <h2>Saved to {vault.name}</h2>
        <p>
          Commit <code className="mono">{result.commitSha.slice(0, 12)}</code>{" "}
          {result.pushed ? <span className="tag">pushed</span> : push ? <span className="tag warn">not pushed</span> : <span className="tag">local commit</span>}
        </p>
        {result.error ? <p className="form-error">{result.error}</p> : null}
        <div className="row">
          <button type="button" className="btn" onClick={onBack}>
            Distill more
          </button>
          {onClose ? (
            <button type="button" className="btn ghost" onClick={onClose}>
              Close
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <form className="kn-panel kn-review" onSubmit={submit} aria-label="Review notes">
      <div className="kn-panel-head">
        <h2>Review notes for {vault.name}</h2>
        <button type="button" className="btn small-btn ghost" onClick={onBack}>
          <Icon icon={ArrowLeft} />
          Back
        </button>
      </div>
      {draft.remarks ? (
        <blockquote className="kn-remarks" aria-label="Remarks">
          {draft.remarks}
        </blockquote>
      ) : null}
      {notes.length === 0 ? <p className="muted">The agent proposed no notes.</p> : null}
      {notes.map((n, i) => (
        <article key={i} className={`kn-note${n.accepted ? "" : " skipped"}`} aria-label={`Note ${i + 1}`}>
          <div className="kn-note-head">
            <span className={`tag${n.append ? " warn" : ""}`}>{n.append ? "append" : "create"}</span>
            <input
              className="input mono"
              aria-label="Path"
              value={n.path}
              onChange={(e) => update(i, { path: e.target.value })}
              disabled={!n.accepted}
            />
            <label className="kn-check">
              <input type="checkbox" checked={n.accepted} onChange={(e) => update(i, { accepted: e.target.checked })} />
              Accept
            </label>
          </div>
          {n.accepted ? (
            <div className="kn-note-body">
              <Suspense fallback={<pre className="kn-pre">{n.markdown}</pre>}>
                <CodeEditor
                  path={`/aven-review/note-${i}.md`}
                  value={n.markdown}
                  language="markdown"
                  onChange={(text) => update(i, { markdown: text })}
                  onSave={() => {}}
                />
              </Suspense>
              <MarkdownPreview markdown={n.markdown} />
            </div>
          ) : null}
        </article>
      ))}
      <div className="kn-save">
        <label className="kn-field">
          <span className="kn-label">Commit message</span>
          <input
            className="input mono"
            value={message}
            onChange={(e) => {
              setMessage(e.target.value);
              setMessageEdited(true);
            }}
          />
        </label>
        <label className="kn-check">
          <input type="checkbox" checked={push} onChange={(e) => setPush(e.target.checked)} disabled={!vault.remoteUrl} />
          Push to {vault.remoteUrl || "remote (none configured)"}
        </label>
        {save.error ? <p className="form-error" role="alert">{save.error}</p> : null}
        <div className="row">
          <button type="submit" className="btn primary" disabled={save.busy || accepted.length === 0}>
            {save.busy ? "Saving…" : `Save ${accepted.length} note${accepted.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </form>
  );
}
