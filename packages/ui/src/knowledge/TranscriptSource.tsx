import { ArrowLeft } from "lucide-react";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import { Icon } from "../icons.js";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { Transcript, TranscriptSummary } from "@aven/protocol";
import { useAction } from "../useAction.js";
import { toggleSelection, type TranscriptsClient } from "./model.js";
import { RelativeTime } from "./RelativeTime.js";

/** A message's author in words: "You", the agent's name, "Tool". */
function roleName(role: string, kind: string | undefined): string {
  if (role === "user") return "You";
  if (role === "assistant") return kind === "codex" ? "Codex" : "Claude Code";
  return role ? role[0]!.toUpperCase() + role.slice(1) : "";
}

export interface TranscriptSelection {
  path: string;
  /** Selected message indexes, ascending. */
  indexes: number[];
  transcript: Transcript;
}

/**
 * Agent transcripts on the machine: a list (filtered to cwd unless "All
 * folders" is on), then one transcript's messages with checkboxes.
 * Shift-click selects a range.
 */
export function TranscriptSource({
  client,
  cwd,
  initialPath,
  initialIndexes,
  onChange,
}: {
  client: TranscriptsClient;
  cwd?: string | undefined;
  initialPath?: string | undefined;
  initialIndexes?: number[] | undefined;
  onChange: (sel: TranscriptSelection | null) => void;
}) {
  const [all, setAll] = useState(!cwd);
  const [list, setList] = useState<TranscriptSummary[] | null>(null);
  const [open, setOpen] = useState<Transcript | null>(null);
  const [selected, setSelected] = useState<Set<number>>(() => new Set(initialIndexes ?? []));
  const anchor = useRef<number | null>(null);
  const load = useAction();
  const opening = useAction();

  useEffect(() => {
    let live = true;
    setList(null);
    void load.run(async () => {
      const l = await client.listTranscripts(all ? "" : (cwd ?? ""), 50);
      if (live) setList(l);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, cwd, all]);

  const openPath = async (path: string, keep = false) => {
    const t = await opening.run(() => client.getTranscript(path));
    if (!t) return;
    setOpen(t);
    // The whole conversation is the common case: start with every message selected.
    if (!keep) setSelected(new Set(t.messages.map((m) => m.index)));
    anchor.current = null;
  };

  useEffect(() => {
    if (initialPath) void openPath(initialPath, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPath]);

  useEffect(() => {
    onChange(open && selected.size ? { path: open.summary!.path, indexes: [...selected].sort((a, b) => a - b), transcript: open } : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selected]);

  const click = (i: number, e: MouseEvent) => {
    setSelected((s) => toggleSelection(s, i, anchor.current, e.shiftKey));
    anchor.current = i;
  };

  if (open) {
    return (
      <div className="kn-transcript">
        <div className="kn-transcript-head">
          <button type="button" className="btn small-btn ghost" onClick={() => setOpen(null)}>
            <Icon icon={ArrowLeft} />
            Transcripts
          </button>
          <strong className="kn-ellipsis">{open.summary?.title}</strong>
          <span className="muted small">
            {selected.size} of {open.messages.length} selected
          </span>
          <button type="button" className="btn small-btn" onClick={() => setSelected(new Set(open.messages.map((m) => m.index)))}>
            All
          </button>
          <button type="button" className="btn small-btn" onClick={() => setSelected(new Set())} disabled={!selected.size}>
            None
          </button>
        </div>
        <p className="muted small">Click to select messages; shift-click selects a range.</p>
        <ol className="kn-messages" aria-label="Messages">
          {open.messages.map((m) => (
            <li key={m.index} className={`kn-msg kn-msg-${m.role}${selected.has(m.index) ? " selected" : ""}`}>
              <label
                className="kn-msg-label"
                onClick={(e) => {
                  // The checkbox's own change is suppressed so shift is seen here.
                  e.preventDefault();
                  click(m.index, e);
                }}
              >
                <input type="checkbox" checked={selected.has(m.index)} readOnly aria-label={`Message ${m.index + 1}`} />
                <span className="kn-role">{roleName(m.role, open.summary?.kind)}</span>
                <span className={m.role === "tool" ? "mono small kn-msg-text" : "kn-msg-text"}>{m.text}</span>
              </label>
            </li>
          ))}
        </ol>
      </div>
    );
  }

  return (
    <div className="kn-transcripts">
      {cwd ? (
        <label className="kn-check small">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          All folders (not only <span className="mono">{cwd}</span>)
        </label>
      ) : null}
      {load.error ? <ErrorState message={load.error} /> : null}
      {opening.error ? <p className="form-error" role="alert">{opening.error}</p> : null}
      {list === null && !load.error ? <LoadingState label="Loading transcripts…" /> : null}
      {list && list.length === 0 ? <EmptyState>No Claude Code or Codex transcripts{all ? "" : " for this folder"}.</EmptyState> : null}
      <ul className="kn-transcript-list" aria-label="Transcripts">
        {list?.map((t) => (
          <li key={t.path}>
            <button type="button" className="kn-transcript-item" onClick={() => void openPath(t.path)} disabled={opening.busy}>
              <span className="kn-ellipsis">{t.title}</span>
              <span className="muted small">
                <span className="tag">{t.kind === "codex" ? "Codex" : "Claude"}</span> {t.messageCount > 0 ? `${t.messageCount} message${t.messageCount === 1 ? "" : "s"}` : "counting…"} ·{" "}
                <RelativeTime ms={Number(t.updatedAtUnixMs)} />
                {all ? <span className="mono"> · {t.cwd}</span> : null}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
