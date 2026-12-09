import { useState } from "react";
import { AvenError, ErrorCode, type SaveNotesResult, type Vault } from "@aven/protocol";
import { describeError } from "../errors.js";
import type { KnowledgeClient } from "./model.js";

type State =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "exists" }
  | { kind: "current"; message: string }
  | { kind: "done"; result: SaveNotesResult }
  | { kind: "error"; message: string };

/**
 * "Add Aven views": writes Aven/Knowledge.base (Obsidian Bases views of the
 * notes Aven distilled: all notes, by kind, recent, needs links) and
 * commits it like a note, only on the user's click. When the file exists
 * it asks before replacing it.
 */
export function AvenViews({
  client,
  vault,
  offer,
  onDismiss,
}: {
  client: Pick<KnowledgeClient, "addAvenViews">;
  vault: Vault;
  /** Shown right after connecting: an offer with "Not now" instead of a plain button. */
  offer?: boolean;
  onDismiss?: () => void;
}) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const push = vault.remoteUrl !== "";

  const add = async (replace: boolean) => {
    setState({ kind: "busy" });
    try {
      setState({ kind: "done", result: await client.addAvenViews({ vaultId: vault.id, replace, push }) });
    } catch (e) {
      if (e instanceof AvenError && e.code === ErrorCode.ALREADY_EXISTS) {
        setState(/up to date/.test(e.message) ? { kind: "current", message: e.message } : { kind: "exists" });
      } else {
        setState({ kind: "error", message: describeError(e) });
      }
    }
  };

  const busy = state.kind === "busy";
  return (
    <div className={`kn-views${offer && state.kind !== "done" && state.kind !== "current" ? " kn-views-offer" : ""}`} aria-label={`Aven views for ${vault.name}`}>
      <div className="kn-views-text">
        <span className="kn-views-title">Aven views</span>
        <span className="muted small">
          Obsidian Bases views of Aven's notes in <code className="mono">Aven/Knowledge.base</code>: all notes, by kind, recent,
          and notes without links.
        </span>
      </div>
      <div className="row kn-views-actions">
        {state.kind === "exists" ? (
          <>
            <span className="small warn-text" role="status">
              Aven/Knowledge.base already exists.
            </span>
            <button type="button" className="btn small-btn" onClick={() => void add(true)}>
              Replace
            </button>
            <button type="button" className="btn small-btn ghost" onClick={() => setState({ kind: "idle" })}>
              Keep mine
            </button>
          </>
        ) : state.kind === "done" ? (
          <span className="small" role="status">
            Committed <code className="mono">{state.result.commitSha.slice(0, 7)}</code>{" "}
            {state.result.pushed ? "and pushed" : state.result.error ? <span className="warn-text">locally: {state.result.error}</span> : "locally"}
          </span>
        ) : state.kind === "current" ? (
          <span className="small muted" role="status">
            Already up to date.
          </span>
        ) : (
          <>
            <button type="button" className="btn small-btn" onClick={() => void add(false)} disabled={busy}>
              {busy ? "Adding…" : "Add Aven views"}
            </button>
            {offer && onDismiss ? (
              <button type="button" className="btn small-btn ghost" onClick={onDismiss} disabled={busy}>
                Not now
              </button>
            ) : null}
          </>
        )}
      </div>
      {state.kind === "error" ? (
        <p className="form-error" role="alert">
          {state.message}
        </p>
      ) : null}
    </div>
  );
}
