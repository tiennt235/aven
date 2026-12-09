import { Ellipsis, FolderOpen, GitCompareArrows, Globe, PanelRight, SquareTerminal, X } from "lucide-react";
import { IconButton } from "./primitives/IconButton.js";
import { MenuButton, MenuItem, MenuLabel } from "./primitives/Menu.js";
import { StatusBadge, StatusMark } from "./primitives/StatusBadge.js";
import { EmptyState, ErrorState } from "./primitives/States.js";
import { tablistKeys } from "./primitives/Tabs.js";
import { Icon, ICON } from "./icons.js";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { AgentStatus, type Agent, type Project, type Session, type Worktree } from "@aven/protocol";
import { hideTab, showTab, useHiddenTabs } from "./hiddenTabs.js";
import { useSettings } from "./settings.js";
import { RemoveWorktreeConfirm } from "./forms.js";
import type { FileTab, FileTabs } from "./fileTabs.js";
import type { FileControl } from "./FileViewer.js";
import { baseName } from "./files.js";
import { fileIcon } from "./filetree/fileIcons.js";
import { Modal } from "./Modal.js";
import { StartWithProfile } from "./profiles/StartWithProfile.js";
import { agentStatusText, bannerDetail, byCreated, isExited, sessionLabel, worktreeLabel } from "./model.js";
import { StartAgentForm } from "./create/QuickCreate.js";
import { SkipsPromptsMark } from "./agents/SkipsPrompts.js";
import { RestartActions, agentEnded } from "./agents/Restart.js";
import { NewTabButton } from "./kinds/NewTabButton.js";
import type { Store, StoreState } from "./store.js";
import { TerminalPane } from "./TerminalPane.js";
import { useAction } from "./useAction.js";

/** A worktree: a tab per terminal session ending in the worktree's actions, then the active terminal. */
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
  removeRequest = 0,
  onDistill,
  fileTabs,
  fileActions,
  renderFile,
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
  /** The context panel (Files, Changes, PR, Ports, Info), shown when panelOpen. */
  panel?: ReactNode;
  panelOpen?: boolean;
  /** The panel is a sheet over the terminals (narrow windows). */
  panelSheet?: boolean;
  onTogglePanel?: () => void;
  /** The browser pane, shown beside the terminals when open. */
  browser?: ReactNode;
  browserOpen?: boolean;
  onToggleBrowser?: () => void;
  /** Changes when the palette asks to remove this worktree. */
  removeRequest?: number;
  /** "Distill selection" in a terminal, with that terminal's session id. */
  onDistill?: (text: string, sessionId: string) => void;
  /** Files open as tabs after the terminals (opened from the Files panel). */
  fileTabs?: FileTabs;
  fileActions?: {
    /** A file to front, or null for the terminals. */
    activate: (path: string | null) => void;
    pin: (path: string) => void;
    close: (path: string) => void;
  };
  /** The viewer of one file tab; visible is false while another tab is in front. */
  renderFile?: (tab: FileTab, visible: boolean, control: (c: FileControl | null) => void) => ReactNode;
}) {
  const [withProfile, setWithProfile] = useState(false);
  // The + row's "…": an agent with a first prompt, or a profile.
  const [withPrompt, setWithPrompt] = useState(false);
  const [removing, setRemoving] = useState(false);
  // The palette's "Remove worktree…" (the value on mount is not a request).
  const firstRequest = useRef(removeRequest);
  useEffect(() => {
    if (removeRequest !== firstRequest.current && !worktree.isMain) setRemoving(true);
  }, [removeRequest, worktree.isMain]);
  const action = useAction();
  const connected = state.client !== null;
  const settings = useSettings();
  const hidden = useHiddenTabs();
  const all = [...state.sessions.values()].filter((s) => s.worktreeId === worktree.id).sort(byCreated);
  // Tabs closed with "Keep running in background" are left out until opened again.
  const sessions = all.filter((s) => !hidden.has(s.id));
  const hiddenHere = all.filter((s) => hidden.has(s.id));
  const active = sessions.find((s) => s.id === activeSessionId) ?? sessions.at(-1);
  const activeAgent = active?.agentId ? state.agents.get(active.agentId) : undefined;
  const files = fileTabs?.tabs ?? [];
  /** The file tab in front, if any: then no terminal tab is selected. */
  const activeFile = fileTabs?.active ? files.find((t) => t.path === fileTabs.active) : undefined;
  /** Each file viewer's save, for "Save" when closing a tab with unsaved edits. */
  const controls = useRef(new Map<string, FileControl>());
  const controlFor = useRef(new Map<string, (c: FileControl | null) => void>());
  const control = (path: string) => {
    let fn = controlFor.current.get(path);
    if (!fn) {
      fn = (c) => (c ? controls.current.set(path, c) : controls.current.delete(path));
      controlFor.current.set(path, fn);
    }
    return fn;
  };
  /** The file tab whose × asked "Save / Discard / Cancel". */
  const [confirmFile, setConfirmFile] = useState<string | null>(null);
  const requestCloseFile = (t: FileTab) => {
    if (t.dirty) return setConfirmFile(t.path);
    fileActions?.close(t.path);
  };
  const saveAndClose = async (path: string) => {
    const ok = (await controls.current.get(path)?.save()) ?? false;
    setConfirmFile(null);
    if (ok) fileActions?.close(path);
    else fileActions?.activate(path); // the viewer shows why (conflict, error)
  };
  const confirmingFile = confirmFile ? files.find((t) => t.path === confirmFile) : undefined;
  /** The running tab whose × asked "Stop it / Keep running / Cancel". */
  const [confirm, setConfirm] = useState<string | null>(null);
  /** Stopped from a tab: shown as "stopping…", forgotten once they exit. */
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  // Keep the active tab visible when the strip overflows (many tabs, or the browser pane beside it).
  const tabsEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    tabsEl.current?.querySelector(".tab.active")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active?.id, browserOpen, activeFile?.path]);

  const newShell = async () => {
    const s = await action.run(() => store.createSession(worktree.id, 120, 32));
    if (s) onActivate(s.id);
  };
  /** The + row's Claude Code or Codex: the Start agent menu's call, no prompt; the daemon decides skip_permissions. */
  const newAgent = async (kind: string) => {
    const a = await action.run(() => store.startAgent(worktree.id, kind, "", 120, 32));
    if (a?.sessionId) onActivate(a.sessionId);
  };
  // Only the agent's current session restarts it (an older one is replaced on restart).
  const activeEnded = Boolean(activeAgent && agentEnded(activeAgent) && activeAgent.sessionId === active?.id);
  /** Restart or resume an ended agent: its new session takes the ended tab's place. */
  const restart = async (a: Agent, resume: boolean) => {
    const next = await action.run(() => store.restartAgent(a.id, resume));
    if (next?.sessionId) onActivate(next.sessionId);
  };
  const close = async (id: string) => {
    await action.run(() => store.killSession(id, true));
  };
  const labelOf = (s: Session) => sessionLabel(s, s.agentId ? state.agents.get(s.agentId) : undefined);
  const focusTab = (id: string) =>
    [...(tabsEl.current?.querySelectorAll<HTMLElement>("[data-session]") ?? [])]
      .find((el) => el.dataset.session === id)
      ?.querySelector<HTMLElement>('[role="tab"]')
      ?.focus();
  /** × or middle-click: an exited tab closes; a running one asks first (Settings › Terminal), or stops. */
  const requestClose = (s: Session) => {
    if (isExited(s)) return void close(s.id);
    if (stopping.has(s.id)) return;
    if (settings.confirmCloseRunning) return setConfirm(s.id);
    void stop(s);
  };
  const stop = async (s: Session) => {
    setConfirm(null);
    setStopping((st) => new Set(st).add(s.id));
    const ok = await action.run(async () => {
      if (s.agentId) await store.stopAgent(s.agentId);
      else await store.killSession(s.id, false);
      return true;
    });
    if (!ok) setStopping((st) => without(st, s.id));
  };
  const keep = (s: Session) => {
    setConfirm(null);
    hideTab(s.id);
    const next = sessions.filter((x) => x.id !== s.id).at(-1);
    if (next && s.id === active?.id) onActivate(next.id);
  };
  const cancel = (id: string) => {
    setConfirm(null);
    focusTab(id);
  };
  // Tabs being stopped go away once their session has exited.
  useEffect(() => {
    for (const id of stopping) {
      const s = state.sessions.get(id);
      if (s && !isExited(s)) continue;
      setStopping((st) => without(st, id));
      if (s) void store.killSession(id, true).catch(() => {});
    }
  }, [stopping, state.sessions, store]);
  const confirming = confirm ? sessions.find((s) => s.id === confirm) : undefined;
  // The session exited or went away while asking: nothing left to ask.
  useEffect(() => {
    if (confirm && (!confirming || isExited(confirming))) setConfirm(null);
  }, [confirm, confirming]);

  return (
    <div className="worktree-view">
      {/* No header row: the sidebar row's tooltip has the branch, path, sha and state; the strip ends in the actions. */}
      <h1 className="visually-hidden">{worktreeLabel(worktree, project?.name)}</h1>

      {withPrompt ? (
        <Modal title={`Start agent in ${worktreeLabel(worktree, project?.name)}`} onClose={() => setWithPrompt(false)}>
          <StartAgentForm
            store={store}
            state={state}
            worktreeId={worktree.id}
            onStarted={(a) => {
              setWithPrompt(false);
              if (a.sessionId) onActivate(a.sessionId);
            }}
            onCancel={() => setWithPrompt(false)}
          />
          {state.client ? (
            <button type="button" className="btn ghost" onClick={() => (setWithPrompt(false), setWithProfile(true))}>
              Start with profile…
            </button>
          ) : null}
        </Modal>
      ) : null}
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
          <div className="wt-tabbar">
          <div className="tabs wt-tabs" role="tablist" aria-label="Terminals" ref={tabsEl} onKeyDown={tablistKeys}>
            {sessions.map((s) => {
              const agent = s.agentId ? state.agents.get(s.agentId) : undefined;
              const exited = isExited(s);
              const isStopping = stopping.has(s.id) && !exited;
              return (
                <div
                  key={s.id}
                  data-session={s.id}
                  className={`tab ${s.id === active?.id && !activeFile ? "active" : ""} ${exited ? "exited" : ""}`}
                  onAuxClick={(e) => {
                    if (e.button !== 1) return;
                    e.preventDefault();
                    requestClose(s);
                  }}
                  // Middle button down would start autoscroll on some platforms.
                  onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={s.id === active?.id && !activeFile}
                    className="tab-label"
                    onClick={() => onActivate(s.id)}
                    title={[s.argv.join(" ") || s.title, bannerDetail(agent)].filter(Boolean).join("\n")}
                  >
                    {agent ? (
                      <StatusMark status={agent.status} small decorative />
                    ) : (
                      <span className="tab-glyph" aria-hidden>
                        <Icon icon={SquareTerminal} size={ICON.sm} />
                      </span>
                    )}
                    <span>{sessionLabel(s, agent)}</span>
                    <SkipsPromptsMark agent={agent} />
                    {isStopping ? (
                      <span className="tab-status">stopping…</span>
                    ) : agent ? (
                      <span className="tab-status">{agentStatusText(agent)}</span>
                    ) : null}
                    {exited ? <span className="tab-status">exited {s.exitCode}</span> : null}
                  </button>
                  <button
                    type="button"
                    className="tab-close"
                    aria-label={`Close ${sessionLabel(s, agent)}`}
                    title="Close"
                    data-asking={confirm === s.id ? "" : undefined}
                    disabled={isStopping}
                    onClick={() => requestClose(s)}
                  >
                    <Icon icon={X} />
                  </button>
                </div>
              );
            })}
            {files.map((t) => {
              const name = baseName(t.diff ? t.diff.path : t.path);
              const rel = t.diff ? t.diff.path : t.path.startsWith(worktree.path + "/") ? t.path.slice(worktree.path.length + 1) : t.path;
              const side = t.diff ? (t.diff.staged ? "staged" : "diff") : "";
              return (
                <div
                  key={t.path}
                  data-file={t.path}
                  className={`tab file-tab ${t.path === activeFile?.path ? "active" : ""} ${t.preview ? "preview" : ""}`}
                  onAuxClick={(e) => {
                    if (e.button !== 1) return;
                    e.preventDefault();
                    requestCloseFile(t);
                  }}
                  onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={t.path === activeFile?.path}
                    className="tab-label"
                    aria-label={`${name}${t.diff ? (t.diff.staged ? ", staged diff" : ", diff") : ""}${t.preview ? " (preview)" : ""}${t.dirty ? ", unsaved changes" : ""}`}
                    title={`${rel}${t.diff ? (t.diff.staged ? " · staged changes" : " · changes") : ""}${t.preview ? " (preview: double-click to keep)" : ""}`}
                    onClick={() => fileActions?.activate(t.path)}
                    onDoubleClick={() => fileActions?.pin(t.path)}
                  >
                    <span className="tab-glyph" aria-hidden>
                      <Icon icon={t.diff ? GitCompareArrows : fileIcon(name)} size={ICON.sm} />
                    </span>
                    <span className="file-tab-name">{name}</span>
                    {side ? <span className="tab-status">{side}</span> : null}
                    {t.dirty ? <span className="dirty-dot" aria-hidden /> : null}
                  </button>
                  <button
                    type="button"
                    className="tab-close"
                    aria-label={`Close ${name}`}
                    title="Close"
                    data-asking={confirmFile === t.path ? "" : undefined}
                    onClick={() => requestCloseFile(t)}
                  >
                    <Icon icon={X} />
                  </button>
                </div>
              );
            })}
            <NewTabButton
              state={state}
              disabled={!connected || action.busy}
              onPick={(c) => void (c === "terminal" ? newShell() : newAgent(c))}
              onMore={() => setWithPrompt(true)}
            />
            {action.error ? <span className="quiet tab-error">{action.error}</span> : null}
          </div>
          {hiddenHere.length > 0 ? (
            <MenuButton
              label={`${hiddenHere.length} hidden`}
              buttonLabel={`${hiddenHere.length} hidden ${hiddenHere.length === 1 ? "tab" : "tabs"}`}
              menuLabel="Hidden tabs"
              buttonClassName="tab-hidden"
              menuClassName="tab-hidden-menu"
            >
              {(closeMenu) => (
                <>
                  <MenuLabel>Hidden in this window</MenuLabel>
                  {hiddenHere.map((s) => (
                    <MenuItem
                      key={s.id}
                      onClick={() => {
                        closeMenu();
                        showTab(s.id);
                        onActivate(s.id);
                      }}
                    >
                      <span>Show {labelOf(s)}</span>
                      {isExited(s) ? <span className="muted">exited {s.exitCode}</span> : null}
                    </MenuItem>
                  ))}
                </>
              )}
            </MenuButton>
          ) : null}
          <div className="wt-strip-actions">
            <IconButton icon={FolderOpen} label="Open in Files" disabled={!connected} onClick={onFiles} />
            {onToggleBrowser ? (
              <IconButton icon={Globe} label={browserOpen ? "Hide browser" : "Show browser"} aria-pressed={browserOpen} onClick={onToggleBrowser} />
            ) : null}
            {!worktree.isMain ? (
              <MenuButton
                label={<Icon icon={Ellipsis} size={ICON.md} />}
                buttonLabel="More worktree actions"
                menuLabel="Worktree actions"
                buttonClassName="icon-btn wt-more-btn"
                menuClassName="wt-more"
              >
                {(closeMenu) => (
                  <MenuItem disabled={!connected} onClick={() => (closeMenu(), setRemoving(true))}>
                    Remove worktree…
                  </MenuItem>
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
          </div>

          {confirmingFile ? (
            <FileCloseConfirm
              name={baseName(confirmingFile.path)}
              onSave={() => void saveAndClose(confirmingFile.path)}
              onDiscard={() => {
                setConfirmFile(null);
                fileActions?.close(confirmingFile.path);
              }}
              onCancel={() => {
                setConfirmFile(null);
                [...(tabsEl.current?.querySelectorAll<HTMLElement>("[data-file]") ?? [])]
                  .find((el) => el.dataset.file === confirmingFile.path)
                  ?.querySelector<HTMLElement>('[role="tab"]')
                  ?.focus();
              }}
            />
          ) : null}

          {confirming ? (
            <CloseConfirm
              label={labelOf(confirming)}
              onStop={() => void stop(confirming)}
              onKeep={() => keep(confirming)}
              onCancel={() => cancel(confirming.id)}
            />
          ) : null}

          {!activeFile && activeAgent && (bannerDetail(activeAgent) || activeEnded) ? (
            <div className={`agent-banner ${activeAgent.status === AgentStatus.ERROR ? "error" : ""} ${activeEnded ? "ended" : ""}`}>
              <StatusBadge status={activeAgent.status} />
              <span className="grow">{bannerDetail(activeAgent)}</span>
              {activeEnded ? <RestartActions agent={activeAgent} busy={!connected || action.busy} onRestart={(resume) => void restart(activeAgent, resume)} /> : null}
            </div>
          ) : null}

          {renderFile && files.length > 0 ? (
            <div className="file-tabs-body" hidden={!activeFile}>
              {files.map((t) => (
                <div key={t.path} className="file-tab-pane" hidden={t.path !== activeFile?.path}>
                  {renderFile(t, t.path === activeFile?.path, control(t.path))}
                </div>
              ))}
            </div>
          ) : null}

          <div className="terminals" hidden={Boolean(activeFile)}>
            {sessions.map((s) => (
              <TerminalPane key={s.id} client={state.client} session={s} visible={s.id === active?.id && !activeFile} onClose={() => close(s.id)} onDistill={onDistill ? (text) => onDistill(text, s.id) : undefined} />
            ))}
            {sessions.length === 0 ? (
              <div className="terminals-empty">
                {state.errors.sessions ? (
                  <ErrorState message={state.errors.sessions} className="centered" />
                ) : (
                  <EmptyState className="centered">
                    {hiddenHere.length > 0
                      ? `${hiddenHere.length} hidden in this window: show them from "${hiddenHere.length} hidden", or open a shell with +.`
                      : "No terminals here. Open a shell with + or start an agent."}
                  </EmptyState>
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

/** A file tab with unsaved edits asks before closing. Focus starts on Save; Escape cancels. */
function FileCloseConfirm({ name, onSave, onDiscard, onCancel }: { name: string; onSave: () => void; onDiscard: () => void; onCancel: () => void }) {
  const saveBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => saveBtn.current?.focus(), []);
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onCancel();
  };
  return (
    <div className="confirm wt-confirm" role="alertdialog" aria-label="Unsaved changes" aria-describedby="wt-file-confirm-text" onKeyDown={onKey}>
      <p id="wt-file-confirm-text">{name} has unsaved changes.</p>
      <div className="row">
        <button type="button" className="btn" ref={saveBtn} onClick={onSave}>
          Save
        </button>
        <button type="button" className="btn danger" onClick={onDiscard}>
          Discard
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function without<T>(set: ReadonlySet<T>, v: T): ReadonlySet<T> {
  const next = new Set(set);
  next.delete(v);
  return next;
}

/**
 * The instant window's question for a running tab, under the strip. Focus
 * starts on Cancel; Escape cancels (focus goes back to the tab).
 */
function CloseConfirm({ label, onStop, onKeep, onCancel }: { label: string; onStop: () => void; onKeep: () => void; onCancel: () => void }) {
  const cancelBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => cancelBtn.current?.focus(), []);
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onCancel();
  };
  return (
    <div className="confirm wt-confirm" role="alertdialog" aria-label="Session still running" aria-describedby="wt-confirm-text" onKeyDown={onKey}>
      <p id="wt-confirm-text">{label} is still running.</p>
      <div className="row">
        <button type="button" className="btn danger" onClick={onStop}>
          Stop it
        </button>
        <button type="button" className="btn" onClick={onKeep}>
          Keep running in background
        </button>
        <button type="button" className="btn ghost" ref={cancelBtn} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
