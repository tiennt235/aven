import { useState, type FormEvent } from "react";
import type { Agent, AgentKind } from "@aven/protocol";
import { MenuButton, MenuItem, MenuSeparator } from "./primitives/Menu.js";
import type { Store, StoreState } from "./store.js";
import { useAction } from "./useAction.js";
import { KindIcon } from "./kinds/kindIcons.js";
import { notInstalledDetail } from "./kinds/kindLabel.js";
import { ICON } from "./icons.js";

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
  const [kind, setKind] = useState<AgentKind | null>(null);
  const [prompt, setPrompt] = useState("");
  const { busy, error, run, clear } = useAction();

  // Every close (pick, Escape, outside click) starts the menu over at the kind list.
  const reset = (open: boolean) => {
    if (open) return;
    setKind(null);
    setPrompt("");
    clear();
  };

  const kinds = state.agentKinds;
  return (
    <MenuButton label="Start agent" menuLabel="Start agent" disabled={disabled} onOpenChange={reset}>
      {(close) => {
        const start = async (e: FormEvent) => {
          e.preventDefault();
          if (!kind) return;
          const a = await run(() => store.startAgent(worktreeId, kind.id, prompt.trim(), 120, 32));
          if (a) {
            close();
            onStarted(a);
          }
        };
        return kind ? (
          <form onSubmit={start} className="menu-form" aria-label={`Start ${kind.displayName}`}>
            <div className="menu-title">
              <KindIcon kind={kind.id} size={ICON.md} />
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
            {error ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
          </form>
        ) : (
          <>
            {state.errors.agentKinds ? <p className="quiet menu-note">{state.errors.agentKinds}</p> : null}
            {kinds && kinds.length === 0 ? <p className="quiet menu-note">The daemon knows no agent CLIs.</p> : null}
            {!kinds && !state.errors.agentKinds ? <p className="quiet menu-note">Loading…</p> : null}
            {kinds?.map((k) => (
              <MenuItem
                key={k.id}
                disabled={!k.installed}
                title={k.installed ? `${k.command} ${k.version}` : notInstalledDetail(k.command, state.info?.hostname)}
                onClick={() => setKind(k)}
              >
                <KindIcon kind={k.id} size={ICON.md} />
                <span className="grow">{k.displayName}</span>
                <span className="muted mono small">{k.installed ? k.version : "not installed"}</span>
              </MenuItem>
            ))}
            {onStartWithProfile ? (
              <>
                <MenuSeparator />
                <MenuItem
                  onClick={() => {
                    close();
                    onStartWithProfile();
                  }}
                >
                  <span className="grow">Start from a template…</span>
                </MenuItem>
              </>
            ) : null}
          </>
        );
      }}
    </MenuButton>
  );
}
