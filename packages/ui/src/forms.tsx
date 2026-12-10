import { useState, type FormEvent } from "react";
import type { Worktree } from "@aven/protocol";
import { Modal } from "./Modal.js";
import type { Store } from "./store.js";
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
