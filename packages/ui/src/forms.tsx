import { useState, type FormEvent } from "react";
import type { Project, Worktree } from "@aven/protocol";
import { Modal } from "./Modal.js";
import type { Store } from "./store.js";
import { useAction } from "./useAction.js";

/** Optional native folder picker, supplied by shells that have one. */
export type PickDirectory = () => Promise<string | null>;

export function NewWorktreeForm({
  store,
  project,
  onDone,
  onCancel,
}: {
  store: Store;
  project: Project;
  onDone: (w: Worktree) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [setup, setSetup] = useState(true);
  const { busy, error, run } = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const w = await run(() => store.createWorktree(project.id, name.trim(), base.trim(), setup));
    if (w) onDone(w);
  };

  return (
    <form className="inline-form" onSubmit={submit} aria-label={`New worktree in ${project.name}`}>
      <input
        className="input mono"
        aria-label="Worktree name"
        placeholder="name (also the branch)"
        value={name}
        onChange={(e) => setName(e.target.value)}
        autoFocus
      />
      <input
        className="input mono"
        aria-label="Base ref"
        placeholder={`base: ${project.defaultBaseBranch || "default branch"}`}
        value={base}
        onChange={(e) => setBase(e.target.value)}
      />
      <label className="check small" title="Runs in a terminal of the new worktree; skipped when the branch has no .aven/setup.sh">
        <input type="checkbox" checked={setup} onChange={(e) => setSetup(e.target.checked)} />
        Run <span className="mono">.aven/setup.sh</span>
      </label>
      <div className="row">
        <button type="submit" className="btn primary" disabled={busy || !name.trim()}>
          Create
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </form>
  );
}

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
