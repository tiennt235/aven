import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Agent, AgentKind } from "@aven/protocol";
import { useOverlay } from "./overlay.js";
import type { Store, StoreState } from "./store.js";
import { useAction } from "./useAction.js";

/** "Start agent" button: pick an installed agent CLI, give an optional first prompt. */
export function StartAgentMenu({
  store,
  state,
  worktreeId,
  disabled,
  onStarted,
  onStartWithProfile,
}: {
  store: Store;
  state: StoreState;
  worktreeId: string;
  disabled: boolean;
  onStarted: (a: Agent) => void;
  /** Opens the profile picker (StartWithProfile). */
  onStartWithProfile?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<AgentKind | null>(null);
  const [prompt, setPrompt] = useState("");
  const { busy, error, run, clear } = useAction();
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useOverlay(menu, open);

  const close = () => {
    setOpen(false);
    setKind(null);
    setPrompt("");
    clear();
  };

  // Close on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => root.current?.contains(e.target as Node) || close();
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const start = async (e: FormEvent) => {
    e.preventDefault();
    if (!kind) return;
    const a = await run(() => store.startAgent(worktreeId, kind.id, prompt.trim(), 120, 32));
    if (a) {
      close();
      onStarted(a);
    }
  };

  const kinds = state.agentKinds;
  return (
    <div className="menu-root" ref={root}>
      <button type="button" className="btn" aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => (open ? close() : setOpen(true))}>
        Start agent ▾
      </button>
      {open ? (
        <div className="menu" role="menu" ref={menu}>
          {kind ? (
            <form onSubmit={start} className="menu-form" aria-label={`Start ${kind.displayName}`}>
              <div className="menu-title">
                {kind.displayName} <span className="muted mono">{kind.version}</span>
              </div>
              <textarea
                className="input mono"
                aria-label="Prompt"
                placeholder="First prompt (optional)"
                rows={3}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void start(e);
                }}
                autoFocus
              />
              <div className="row">
                <button type="submit" className="btn primary" disabled={busy}>
                  Start
                </button>
                <button type="button" className="btn ghost" onClick={() => setKind(null)}>
                  Back
                </button>
              </div>
              {error ? <p className="form-error" role="alert">{error}</p> : null}
            </form>
          ) : (
            <>
              {state.errors.agentKinds ? <p className="quiet menu-note">{state.errors.agentKinds}</p> : null}
              {kinds && kinds.length === 0 ? <p className="quiet menu-note">The daemon knows no agent CLIs.</p> : null}
              {!kinds && !state.errors.agentKinds ? <p className="quiet menu-note">Loading…</p> : null}
              {kinds?.map((k) => (
                <button
                  key={k.id}
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  disabled={!k.installed}
                  title={k.installed ? `${k.command} ${k.version}` : `${k.command} not found on PATH`}
                  onClick={() => setKind(k)}
                >
                  <span className="grow">{k.displayName}</span>
                  <span className="muted mono small">{k.installed ? k.version : `not installed: ${k.command} not on PATH`}</span>
                </button>
              ))}
              {onStartWithProfile ? (
                <>
                  <div className="menu-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      close();
                      onStartWithProfile();
                    }}
                  >
                    <span className="grow">Start with profile…</span>
                  </button>
                </>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
