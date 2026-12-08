import { Plus, SquareTerminal, X } from "lucide-react";
import { StatusBadge, StatusMark } from "./primitives/StatusBadge.js";
import { EmptyState, ErrorState } from "./primitives/States.js";
import { tablistKeys } from "./primitives/Tabs.js";
import { Icon, ICON } from "./icons.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Project, Worktree } from "@aven/protocol";
import { RemoveWorktreeConfirm } from "./forms.js";
import { Modal } from "./Modal.js";
import { StartWithProfile } from "./profiles/StartWithProfile.js";
import { PrPanel } from "./pr.js";
import { byCreated, isExited, sessionLabel, statusLabel, worktreeLabel } from "./model.js";
import { StartAgentMenu } from "./StartAgentMenu.js";
import type { Store, StoreState } from "./store.js";
import { TerminalPane } from "./TerminalPane.js";
import { useAction } from "./useAction.js";

/** A worktree: header with actions, a tab per terminal session, the active terminal. */
export function WorktreeView({
  store,
  state,
  worktree,
  project,
  activeSessionId,
  onActivate,
  onRemoved,
  onFiles,
  strip,
  browser,
  browserOpen,
  onToggleBrowser,
  onDistill,
}: {
  store: Store;
  state: StoreState;
  worktree: Worktree;
  project: Project | undefined;
  activeSessionId: string | undefined;
  onActivate: (sessionId: string) => void;
  onRemoved: () => void;
  /** Open the Files view at this worktree. */
  onFiles: () => void;
  /** Compact listening-ports strip under the header. */
  strip?: ReactNode;
  /** The browser pane, shown beside the terminals when open. */
  browser?: ReactNode;
  browserOpen?: boolean;
  onToggleBrowser?: () => void;
  /** "Distill selection…" in a terminal: hand the text to the knowledge flow. */
  onDistill?: (text: string) => void;
}) {
  const [withProfile, setWithProfile] = useState(false);
  const [removing, setRemoving] = useState(false);
  const action = useAction();
  const connected = state.client !== null;
  const sessions = [...state.sessions.values()].filter((s) => s.worktreeId === worktree.id).sort(byCreated);
  const active = sessions.find((s) => s.id === activeSessionId) ?? sessions.at(-1);
  // Keep the active tab visible when the strip overflows (many tabs, or the browser pane beside it).
  const tabsEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    tabsEl.current?.querySelector(".tab.active")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active?.id, browserOpen]);

  const newShell = async () => {
    const s = await action.run(() => store.createSession(worktree.id, 120, 32));
    if (s) onActivate(s.id);
  };
  const close = async (id: string) => {
    await action.run(() => store.killSession(id, true));
  };

  return (
    <div className="worktree-view">
      <header className="wt-header">
        <div className="wt-title">
          <span className="muted">{project?.name ?? "project"} /</span>
          <h1 className="mono">{worktreeLabel(worktree)}</h1>
          {worktree.dirty ? <span className="tag warn">uncommitted changes</span> : null}
          {worktree.isMain ? <span className="tag">main checkout</span> : null}
        </div>
        <div className="wt-actions">
          <button type="button" className="btn ghost" disabled={!connected} onClick={onFiles}>
            Files
          </button>
          {onToggleBrowser ? (
            <button type="button" className="btn ghost" aria-pressed={browserOpen} onClick={onToggleBrowser}>
              Browser
            </button>
          ) : null}
          <StartAgentMenu
            store={store}
            state={state}
            worktreeId={worktree.id}
            disabled={!connected}
            onStarted={(a) => a.sessionId && onActivate(a.sessionId)}
            onStartWithProfile={state.client ? () => setWithProfile(true) : undefined}
          />
          {!worktree.isMain ? (
            <button type="button" className="btn ghost" disabled={!connected} onClick={() => setRemoving((v) => !v)}>
              Remove…
            </button>
          ) : null}
        </div>
        <div className="wt-path mono muted" title={worktree.path}>
          {worktree.path}
          {worktree.headSha ? <span> · {worktree.headSha.slice(0, 8)}</span> : null}
        </div>
      </header>

      {strip}
      <PrPanel store={store} state={state} worktree={worktree} onActivate={onActivate} />

      {withProfile && state.client ? (
        <Modal title="Start with profile" onClose={() => setWithProfile(false)}>
          <StartWithProfile
            client={state.client}
            worktreeId={worktree.id}
            onStarted={(a) => {
              setWithProfile(false);
              if (a.sessionId) onActivate(a.sessionId);
            }}
          />
        </Modal>
      ) : null}
      {removing ? <RemoveWorktreeConfirm store={store} worktree={worktree} onCancel={() => setRemoving(false)} onRemoved={onRemoved} /> : null}

      <div className={`wt-body ${browserOpen && browser ? "with-browser" : ""}`}>
        <div className="wt-main">
          <div className="tabs" role="tablist" aria-label="Terminals" ref={tabsEl} onKeyDown={tablistKeys}>
            {sessions.map((s) => {
              const agent = s.agentId ? state.agents.get(s.agentId) : undefined;
              const exited = isExited(s);
              return (
                <div key={s.id} className={`tab ${s.id === active?.id ? "active" : ""} ${exited ? "exited" : ""}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={s.id === active?.id}
                    className="tab-label"
                    onClick={() => onActivate(s.id)}
                    title={s.argv.join(" ") || s.title}
                  >
                    {agent ? (
                      <StatusMark status={agent.status} small decorative />
                    ) : (
                      <span className="tab-glyph" aria-hidden>
                        <Icon icon={SquareTerminal} size={ICON.sm} />
                      </span>
                    )}
                    <span>{sessionLabel(s, agent)}</span>
                    {agent ? <span className="tab-status">{statusLabel(agent.status)}</span> : null}
                    {exited ? <span className="tab-status">exited {s.exitCode}</span> : null}
                  </button>
                  {exited ? (
                    <button type="button" className="tab-close" aria-label={`Close ${sessionLabel(s, agent)}`} onClick={() => close(s.id)}>
                      <Icon icon={X} />
                    </button>
                  ) : null}
                </div>
              );
            })}
            <button
              type="button"
              className="tab-new"
              title="New shell"
              aria-label="New shell"
              disabled={!connected || action.busy}
              onClick={newShell}
            >
              <Icon icon={Plus} />
            </button>
            {action.error ? <span className="quiet tab-error">{action.error}</span> : null}
          </div>

          {active?.agentId && state.agents.get(active.agentId)?.statusDetail ? (
            <div className="agent-banner">
              <StatusBadge status={state.agents.get(active.agentId)!.status} />
              <span>{state.agents.get(active.agentId)!.statusDetail}</span>
            </div>
          ) : null}

          <div className="terminals">
            {sessions.map((s) => (
              <TerminalPane key={s.id} client={state.client} session={s} visible={s.id === active?.id} onClose={() => close(s.id)} onDistill={onDistill} />
            ))}
            {sessions.length === 0 ? (
              <div className="terminals-empty">
                {state.errors.sessions ? (
                  <ErrorState message={state.errors.sessions} className="centered" />
                ) : (
                  <EmptyState className="centered">No terminals here. Open a shell with + or start an agent.</EmptyState>
                )}
              </div>
            ) : null}
          </div>
        </div>
        {browserOpen ? browser : null}
      </div>
    </div>
  );
}
