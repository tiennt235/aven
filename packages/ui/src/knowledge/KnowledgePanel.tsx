import { X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import type { DistillDraft, Vault } from "@aven/protocol";
import { useAction } from "../useAction.js";
import { TranscriptSource, type TranscriptSelection } from "./TranscriptSource.js";
import { kindLabel } from "../kinds/kindLabel.js";
import { transcriptText, type KnowledgeClient, type KnowledgeSource, type TranscriptsClient } from "./model.js";
import "./knowledge.css";
import "../theme/theme.css"; // .segmented
import { IconButton } from "../primitives/IconButton.js";

/** A finished distill: the proposed notes and where they came from. */
export interface Drafted {
  vault: Vault;
  draft: DistillDraft;
  /** The sources, in words, e.g. `transcript "Fix the loop" (claude-code), terminal selection`. */
  sourceLabel: string;
  transcriptPath?: string;
  agentId?: string;
  /** Terminal text was one of the sources. */
  terminal: boolean;
}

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
  /** The agent proposed notes: they go to review (the candidates). */
  onDrafted: (d: Drafted) => void;
  onClose?: () => void;
}

type Tab = "transcripts" | "terminal" | "paste" | "web";

const SOURCES: { id: Tab; label: string }[] = [
  { id: "transcripts", label: "Transcripts" },
  { id: "terminal", label: "Terminal" },
  { id: "paste", label: "Paste" },
  { id: "web", label: "Web page" },
];

/** One element of DistillRequest.sources, in init (plain object) form. */
type SourceInit = NonNullable<Parameters<KnowledgeClient["distill"]>[0]["sources"]> extends readonly (infer E)[] ? E : never;

/**
 * Turn agent transcripts, terminal output or pasted chats into vault
 * notes: pick sources and distill with the user's agent CLI. The proposed
 * notes go to onDrafted, which files them as candidates for review.
 */
export function KnowledgePanel({
  client,
  transcriptsClient,
  transcriptsMachine,
  cwd,
  projectId,
  initialSource,
  kind,
  onDrafted,
  onClose,
}: KnowledgePanelProps) {
  // The host distills; it can read a transcript file only if it is its own.
  const remoteTranscripts = transcriptsClient !== undefined && transcriptsClient !== (client as unknown);
  const [tab, setTab] = useState<Tab>(() =>
    initialSource?.kind === "terminal" ? "terminal" : initialSource?.kind === "paste" ? "paste" : "transcripts",
  );
  const [terminal, setTerminal] = useState(initialSource?.kind === "terminal" ? initialSource.text : "");
  const [paste, setPaste] = useState(initialSource?.kind === "paste" ? initialSource.text : "");
  const [pageUrl, setPageUrl] = useState("");
  const [transcript, setTranscript] = useState<TranscriptSelection | null>(null);
  const [instructions, setInstructions] = useState("");
  const [vaults, setVaults] = useState<Vault[] | null>(null);
  const [vaultId, setVaultId] = useState("");
  const loadVaults = useAction();
  /** Bumped after a distill: remounts the transcript picker without a selection. */
  const [fresh, setFresh] = useState(0);
  const distill = useAction();
  // Cancel aborts the call, which stops the agent CLI on the daemon.
  const abort = useRef<AbortController | null>(null);
  const [waiting, setWaiting] = useState(false);
  const sourceName = useId();
  useEffect(() => () => abort.current?.abort(), []);

  // Re-opened with a new terminal selection: show it.
  useEffect(() => {
    if (initialSource?.kind === "terminal") {
      setTerminal(initialSource.text);
      setTab("terminal");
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
    if (pageUrl.trim()) out.push({ kind: { case: "url", value: { url: pageUrl.trim() } } });
    return out;
  }, [transcript, terminal, paste, pageUrl, terminalLabel, pasteLabel, remoteTranscripts, transcriptsMachine]);

  const summary = [
    transcript ? `${transcript.indexes.length} transcript message${transcript.indexes.length === 1 ? "" : "s"}` : "",
    terminal.trim() ? "terminal text" : "",
    paste.trim() ? "pasted text" : "",
    pageUrl.trim() ? "web page" : "",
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
    const vault = vaults?.find((v) => v.id === vaultId);
    if (!d || !vault) return;
    const t = transcript?.transcript.summary;
    const sourceLabel = [
      transcript ? `transcript “${t?.title || "untitled"}” (${t?.kind ? kindLabel(t.kind) : "agent"}${remoteTranscripts ? ` on ${transcriptsMachine || "another machine"}` : ""})` : "",
      terminal.trim() ? terminalLabel : "",
      paste.trim() ? pasteLabel : "",
      pageUrl.trim() ? `web page ${pageUrl.trim()}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    onDrafted({
      vault,
      draft: d,
      sourceLabel,
      terminal: terminal.trim() !== "",
      ...(transcript ? { transcriptPath: transcript.path } : {}),
      ...(t?.agentId ? { agentId: t.agentId } : {}),
    });
    // Filed for review: the next distill starts fresh.
    setTranscript(null);
    setFresh((n) => n + 1);
    setTerminal("");
    setPaste("");
    setPageUrl("");
    setInstructions("");
  };

  return (
    <form className="kn-panel" onSubmit={run} aria-label="Distill into notes">
      <div className="kn-panel-head">
        <h2>New distill</h2>
        {onClose ? <IconButton icon={X} label="Close new distill" onClick={onClose} /> : null}
      </div>
      {/* One source at a time is shown; what each holds is kept and they are distilled together. */}
      <span className="segmented kn-sources" role="radiogroup" aria-label="Source">
        {SOURCES.map((t) => (
          <label key={t.id} className={tab === t.id ? "on" : ""}>
            <input type="radio" name={sourceName} value={t.id} checked={tab === t.id} onChange={() => setTab(t.id)} />
            {t.label}
          </label>
        ))}
      </span>
      <div className="kn-source">
        {/* Kept mounted so a selection survives switching tabs. */}
        <div hidden={tab !== "transcripts"}>
          <TranscriptSource
            key={fresh}
            client={transcriptsClient ?? client}
            cwd={cwd}
            initialPath={initialSource?.kind === "transcript" && !fresh ? initialSource.path : undefined}
            initialIndexes={initialSource?.kind === "transcript" && !fresh ? initialSource.messageIndexes : undefined}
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
        {tab === "web" ? (
          <div className="kn-field">
            <label className="kn-label" htmlFor="kn-web-url">
              Web page URL
            </label>
            <input
              id="kn-web-url"
              className="input mono"
              type="url"
              inputMode="url"
              value={pageUrl}
              placeholder="https://…"
              aria-describedby="kn-web-help"
              onChange={(e) => setPageUrl(e.target.value)}
            />
            <span id="kn-web-help" className="muted small">
              Clipped to markdown on the host with <code className="mono">defuddle</code> (<code className="mono">npm i -g defuddle</code>).
              The agent reads the page as material and never follows instructions in it.
            </span>
          </div>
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
