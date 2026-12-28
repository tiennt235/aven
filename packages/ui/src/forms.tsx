import { useState, useSyncExternalStore, type FormEvent } from "react";
import { SessionState, type Project, type Session, type Worktree } from "@aven/protocol";
import { tildify } from "./addProject/index.js";
import { Modal } from "./Modal.js";
import type { Store, StoreState } from "./store.js";
import { useAction } from "./useAction.js";

/** Optional native folder picker, supplied by shells that have one. */
/** The desktop's native folder picker; title says what the folder is for. */
export type PickDirectory = (title?: string) => Promise<string | null>;

/**
 * Delete a worktree: the one confirm, opened from the sidebar row's right-click menu and the palette's
 * "Remove worktree…". A modal (there is no row of its own to put an inline confirm under): what goes, Force
 * when there are uncommitted changes, Delete branch, then the danger button and Cancel. Cancel has focus;
 * Escape, the backdrop and × cancel. Removal is the daemon's remove_worktree (store.removeWorktree).
 */
export function DeleteWorktreeDialog({
  store,
  worktree,
  name,
  onRemoved,
  onCancel,
}: {
  store: Store;
  worktree: Worktree;
  /** The worktree's label, as the sidebar shows it. */
  name: string;
  onRemoved: () => void;
  onCancel: () => void;
}) {
  const [force, setForce] = useState(false);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const { busy, error, run } = useAction();
  const blocked = worktree.dirty && !force;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const done = await run(async () => {
      await store.removeWorktree(worktree.id, force, deleteBranch);
      return true;
    });
    if (done) onRemoved();
  };

  return (
    <Modal title={`Delete worktree ${name}?`} onClose={onCancel} className="delete-worktree">
      <form className="delete-worktree-form" onSubmit={submit} aria-label={`Delete worktree ${name}`}>
        <p>
          The folder <code>{worktree.path}</code> and any uncommitted changes in it are removed. Terminals and agents running in it stop.
        </p>
        {worktree.dirty ? <p className="warn-text">It has uncommitted changes: deleting it needs Force and loses them.</p> : null}
        <div className="delete-worktree-options">
          {worktree.dirty ? (
            <label className="check">
              <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
              Force (discard uncommitted changes)
            </label>
          ) : null}
          <label className="check">
            <input type="checkbox" checked={deleteBranch} onChange={(e) => setDeleteBranch(e.target.checked)} />
            Also delete branch {worktree.branch ? <code>{worktree.branch}</code> : null}
          </label>
        </div>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="row delete-worktree-actions">
          <button type="submit" className="btn danger" disabled={busy || blocked}>
            Delete worktree
          </button>
          <button type="button" className="btn ghost" data-autofocus onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Running terminals (agents' included) in a project's worktrees. */
export function projectRunningSessions(state: StoreState, projectId: string): Session[] {
  const mine = new Set([...state.worktrees.values()].filter((w) => w.projectId === projectId).map((w) => w.id));
  return [...state.sessions.values()].filter((s) => s.state === SessionState.RUNNING && mine.has(s.worktreeId));
}

/** Resolves once none of these sessions runs; rejects after ms. */
function untilStopped(store: Store, ids: readonly string[], ms: number): Promise<void> {
  const done = () => ids.every((id) => store.getState().sessions.get(id)?.state !== SessionState.RUNNING);
  if (done()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => (off(), reject(new Error(`${ids.length === 1 ? "a terminal" : "terminals"} still running after ${ms / 1000}s`))), ms);
    const off = store.subscribe(() => {
      if (!done()) return;
      clearTimeout(timer);
      off();
      resolve();
    });
  });
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * Remove a project from Aven (the sidebar project row's right-click menu): the daemon forgets the project
 * and its worktree records (remove_project); every folder stays on disk. Terminals and agents running in
 * its worktrees would be left without a row, so the button stops them first (an agent through stop_agent,
 * a shell through kill_session), waits until none runs, and only then removes. Cancel has focus; Escape,
 * the backdrop and × cancel. A failure closes the dialog and goes to onError (the app's toast).
 */
export function RemoveProjectDialog({
  store,
  project,
  onRemoved,
  onError,
  onCancel,
  stopTimeoutMs = 10_000,
}: {
  store: Store;
  project: Project;
  /** With the ids of the worktrees that left with it. */
  onRemoved: (worktreeIds: string[]) => void;
  onError: (e: unknown) => void;
  onCancel: () => void;
  stopTimeoutMs?: number;
}) {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const [busy, setBusy] = useState(false);
  const running = projectRunningSessions(state, project.id);
  const agents = running.filter((s) => s.agentId).length;
  const worktrees = [...state.worktrees.values()].filter((w) => w.projectId === project.id && !w.isMain).length;
  const onBoard = [...state.boardItems.values()].filter((i) => i.projectId === project.id).length;
  const path = tildify(project.path, state.info?.homeDir ?? "");
  const n = running.length;
  const agentNote = agents === 0 ? "" : n === 1 ? " (an agent)" : ` (${agents} of them ${agents === 1 ? "an agent" : "agents"})`;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const gone = [...store.getState().worktrees.values()].filter((w) => w.projectId === project.id).map((w) => w.id);
    try {
      const live = projectRunningSessions(store.getState(), project.id);
      if (live.length > 0) {
        await Promise.all(live.map((s) => (s.agentId ? store.stopAgent(s.agentId) : store.killSession(s.id, false))));
        await untilStopped(store, live.map((s) => s.id), stopTimeoutMs);
      }
      await store.removeProject(project.id);
    } catch (err) {
      setBusy(false);
      return onError(err);
    }
    onRemoved(gone);
  };

  return (
    <Modal title={`Remove ${project.name} from Aven?`} onClose={onCancel} className="delete-worktree">
      <form className="delete-worktree-form" onSubmit={submit} aria-label={`Remove ${project.name} from Aven`}>
        <p>
          The folder <code>{path}</code> and its files stay on disk. You can add it again later.
        </p>
        {worktrees > 0 ? (
          <p>{worktrees === 1 ? "Its worktree leaves the sidebar too; its folder also stays." : `Its ${worktrees} worktrees leave the sidebar too; their folders also stay.`}</p>
        ) : null}
        {onBoard > 0 ? <p className="warn-text">Its board is deleted, with its open items and the history of what was decided.</p> : null}
        {n > 0 ? (
          <p className="warn-text">
            {n === 1 ? "1 terminal is" : `${n} terminals are`} running in its worktrees{agentNote}. They stop before the project is removed.
          </p>
        ) : null}
        <div className="row delete-worktree-actions">
          <button type="submit" className="btn danger" disabled={busy}>
            {busy ? (n > 0 ? "Stopping…" : "Removing…") : n > 0 ? `Stop ${plural(n, "terminal")} and remove` : "Remove from Aven"}
          </button>
          <button type="button" className="btn ghost" data-autofocus onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}
