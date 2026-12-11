import { useEffect, useRef, useState } from "react";
import type { AgentMemory } from "@aven/protocol";
import { describeError, isUnimplemented } from "../errors.js";
import type { ProfilesClient } from "./ProfilesPanel.js";
import { Section } from "./Section.js";

const KB = 1024;
const kb = (n: number) => `${(n / KB).toFixed(n < 10 * KB ? 1 : 0)} KB`;

/**
 * Memory: a switch, then the agent's MEMORY.md as text with its size against the limit, Save memory and
 * Clear memory (with a confirm). The file is saved on its own call, not with the agent: the agent itself
 * writes it while it runs.
 */
export function MemorySection({
  client,
  name,
  enabled,
  kind,
  onToggle,
  onDirty,
}: {
  client: Pick<ProfilesClient, "getAgentMemory" | "setAgentMemory">;
  /** The saved agent's name; "" for an agent not saved yet. */
  name: string;
  enabled: boolean;
  kind: string;
  onToggle: (on: boolean) => void;
  /** Called with whether the memory text has unsaved edits. */
  onDirty?: (dirty: boolean) => void;
}) {
  return (
    <Section
      id="memory"
      title="Memory"
      hint="A markdown file the agent keeps across sessions. It gets the file at start, is told to update it with what will matter next time, and may edit it while it runs."
    >
      <label className="check">
        <input type="checkbox" checked={enabled} disabled={kind === "shell"} onChange={(e) => onToggle(e.target.checked)} />
        Keep a memory
      </label>
      {name ? <MemoryFile client={client} name={name} enabled={enabled} onDirty={onDirty} /> : <p className="profile-hint">Save the agent to see and edit its memory.</p>}
    </Section>
  );
}

function MemoryFile({
  client,
  name,
  enabled,
  onDirty,
}: {
  client: Pick<ProfilesClient, "getAgentMemory" | "setAgentMemory">;
  name: string;
  enabled: boolean;
  onDirty?: ((dirty: boolean) => void) | undefined;
}) {
  const [mem, setMem] = useState<AgentMemory | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [note, setNote] = useState("");
  const clearButton = useRef<HTMLButtonElement>(null);
  const refocusClear = useRef(false);
  const changed = mem !== null && text !== mem.content;
  useEffect(() => onDirty?.(changed), [changed, onDirty]);
  useEffect(() => () => onDirty?.(false), [onDirty]);
  useEffect(() => {
    if (!confirmClear && refocusClear.current) {
      refocusClear.current = false;
      clearButton.current?.focus();
    }
  }, [confirmClear]);
  const cancelClear = () => {
    refocusClear.current = true;
    setConfirmClear(false);
  };

  useEffect(() => {
    let live = true;
    client.getAgentMemory(name).then(
      (m) => {
        if (!live) return;
        setMem(m);
        setText(m.content);
      },
      (e: unknown) => live && setError(isUnimplemented(e) ? "This machine's avend is older and has no agent memory; update it." : describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [client, name]);

  const write = async (content: string, done: string) => {
    setBusy(true);
    setError("");
    try {
      const m = await client.setAgentMemory(name, content);
      setMem(m);
      setText(m.content);
      setNote(done);
      if (confirmClear) refocusClear.current = true;
      setConfirmClear(false);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  if (!mem) return error ? <p className="form-error">{error}</p> : <p className="profile-hint">Loading memory…</p>;
  const size = new TextEncoder().encode(text).length;
  const over = size > mem.limitBytes;
  return (
    <div className={`memory${enabled ? "" : " off"}`}>
      <div className="memory-head">
        <span className="mono small ellipsis" title={mem.path}>
          {mem.path}
        </span>
        <span className={`memory-size${over ? " over" : ""}`} aria-live="polite">
          {kb(size)} of {kb(mem.limitBytes)}
        </span>
      </div>
      <textarea
        className="input memory-text"
        aria-label="Memory"
        rows={8}
        value={text}
        placeholder={enabled ? "Empty. The agent fills it as it works; you can write in it too." : "Memory is off: the agent does not get or update this file."}
        aria-invalid={over || undefined}
        onChange={(e) => {
          setText(e.target.value);
          setNote("");
        }}
      />
      {over ? (
        <p className="form-error" role="alert">
          Over the {kb(mem.limitBytes)} limit by {kb(size - mem.limitBytes)}: only the first {kb(mem.limitBytes)} would reach the agent. Shorten it to save.
        </p>
      ) : (
        <p className="profile-hint">Up to {kb(mem.limitBytes)} goes into the system prompt; the agent is told to keep it under that.</p>
      )}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="row">
        <button type="button" className="btn small-btn" disabled={busy || !changed || over} onClick={() => void write(text, "Memory saved.")}>
          Save memory
        </button>
        {confirmClear ? (
          <>
            <span className="small">Clear everything {name} remembers?</span>
            <button type="button" className="btn danger small-btn" disabled={busy} onClick={() => void write("", "Memory cleared.")}>
              Clear memory
            </button>
            <button type="button" className="btn ghost small-btn" autoFocus onClick={cancelClear} onKeyDown={(e) => e.key === "Escape" && cancelClear()}>
              Cancel
            </button>
          </>
        ) : (
          <button ref={clearButton} type="button" className="btn ghost small-btn" disabled={busy || (!mem.content && !text)} onClick={() => setConfirmClear(true)}>
            Clear memory
          </button>
        )}
        {note ? (
          <span className="muted small" role="status">
            {note}
          </span>
        ) : null}
      </div>
    </div>
  );
}
