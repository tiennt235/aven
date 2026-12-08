import { PanelRight, Plus, SquareTerminal, X } from "lucide-react";
import { IconButton } from "./primitives/IconButton.js";
import { MenuButton, MenuItem } from "./primitives/Menu.js";
import { useNarrower } from "./useWidth.js";
import { StatusBadge, StatusMark } from "./primitives/StatusBadge.js";
import { EmptyState, ErrorState } from "./primitives/States.js";
import { tablistKeys } from "./primitives/Tabs.js";
import { Icon, ICON } from "./icons.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Project, Worktree } from "@aven/protocol";
import { RemoveWorktreeConfirm } from "./forms.js";
import { Modal } from "./Modal.js";
import { StartWithProfile } from "./profiles/StartWithProfile.js";
import { byCreated, isExited, sessionLabel, statusLabel, worktreeBranch, worktreeLabel } from "./model.js";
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
  panel,
  panelOpen,
  panelSheet,
  onTogglePanel,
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
  /** The context panel (Files, PR, Ports, Knowledge), shown when panelOpen. */
  panel?: ReactNode;
  panelOpen?: boolean;
  /** The panel is a sheet over the terminals (narrow windows). */
  panelSheet?: boolean;
  onTogglePanel?: () => void;
  /** The browser pane, shown beside the terminals when open. */
  browser?: ReactNode;
  browserOpen?: boolean;
  onToggleBrowser?: () => void;
  /** "Distill selection" in a terminal, with that terminal's session id. */
  onDistill?: (text: string, sessionId: string) => void;
}) {
  const [withProfile, setWithProfile] = useState(false);
  const [removing, setRemoving] = useState(false);
  const action = useAction();
  const connected = state.client !== null;
  const sessions = [...state.sessions.values()].filter((s) => s.worktreeId === worktree.id).sort(byCreated);
  const active = sessions.find((s) => s.id === activeSessionId) ?? sessions.at(-1);
  // Keep the active tab visible when the strip overflows (many tabs, or the browser pane beside it).
  const tabsEl = useRef<HTMLDivElement>(null);
  // Below this header width Files, Browser and Remove go into a More menu.
  const header = useRef<HTMLElement>(null);
  const compact = useNarrower(header, 720);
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
      {/* The top bar's breadcrumb names the machine and project; this keeps the branch and its state. */}
      <header className={`wt-header ${compact ? "compact" : ""}`} ref={header}>
        <div className="wt-title">
          <h1 className="mono">{worktreeLabel(worktree, project?.name)}</h1>
          {worktreeBranch(worktree) && worktreeBranch(worktree) !== worktreeLabel(worktree, project?.name) ? (
            <span className="wt-branch mono" title="Branch">
              {worktreeBranch(worktree)}
            </span>
          ) : null}
          {worktree.dirty ? <span className="tag warn">uncommitted changes</span> : null}
          {worktree.isMain ? <span className="tag">main checkout</span> : null}
          <span className="wt-path mono muted" title={worktree.path}>
            {worktree.path}
            {worktree.headSha ? <span> · {worktree.headSha.slice(0, 8)}</span> : null}
          </span>
        </div>
        <div className="wt-actions">
          {compact ? null : (
            <>
              <button type="button" className="btn ghost" disabled={!connected} onClick={onFiles}>
                Files
              </button>
              {onToggleBrowser ? (
                <button type="button" className="btn ghost" aria-pressed={browserOpen} onClick={onToggleBrowser}>
                  Browser
                </button>
              ) : null}
            </>
          )}
          <StartAgentMenu
            store={store}
            state={state}
            worktreeId={worktree.id}
            disabled={!connected}
            onStarted={(a) => a.sessionId && onActivate(a.sessionId)}
            onStartWithProfile={state.client ? () => setWithProfile(true) : undefined}
          />
          {!worktree.isMain && !compact ? (
            <button type="button" className="btn ghost" disabled={!connected} onClick={() => setRemoving((v) => !v)}>
              Remove
            </button>
          ) : null}
          {compact ? (
            <MenuButton label="More" menuLabel="Worktree actions" buttonClassName="btn ghost" menuClassName="wt-more">
              {(close) => (
                <>
                  <MenuItem disabled={!connected} onClick={() => (close(), onFiles())}>
                    Files
                  </MenuItem>
                  {onToggleBrowser ? (
                    <MenuItem role="menuitemcheckbox" aria-checked={browserOpen} onClick={() => (close(), onToggleBrowser())}>
                      Browser
                    </MenuItem>
                  ) : null}
                  {!worktree.isMain ? (
                    <MenuItem disabled={!connected} onClick={() => (close(), setRemoving((v) => !v))}>
                      Remove worktree
                    </MenuItem>
                  ) : null}
                </>
              )}
            </MenuButton>
          ) : null}
          {onTogglePanel ? (
            <IconButton
              icon={PanelRight}
              label={panelOpen ? "Hide worktree details" : "Show worktree details"}
              aria-pressed={panelOpen}
              aria-keyshortcuts="Control+Alt+B Meta+Alt+B"
              onClick={onTogglePanel}
            />
          ) : null}
        </div>
      </header>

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

      <div className="wt-split">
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
              <TerminalPane key={s.id} client={state.client} session={s} visible={s.id === active?.id} onClose={() => close(s.id)} onDistill={onDistill ? (text) => onDistill(text, s.id) : undefined} />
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
      {panelOpen && panelSheet && onTogglePanel ? <div className="ctx-scrim" aria-hidden onClick={onTogglePanel} /> : null}
      {panelOpen ? panel : null}
      </div>
    </div>
  );
}
