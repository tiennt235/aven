import { useState, type FormEvent } from "react";
import type { Project, Worktree } from "@aven/protocol";
import type { Store } from "./store.js";
import { useAction } from "./useAction.js";

/** Optional native folder picker, supplied by shells that have one. */
export type PickDirectory = () => Promise<string | null>;

export function AddProjectForm({
  store,
  pickDirectory,
  onDone,
  onCancel,
}: {
  store: Store;
  pickDirectory?: PickDirectory | undefined;
  onDone?: (p: Project) => void;
  onCancel?: () => void;
}) {
  const [path, setPath] = useState("");
  const { busy, error, run } = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = await run(() => store.addProject(path.trim()));
    if (p) {
      setPath("");
      onDone?.(p);
    }
  };
  const browse = async () => {
    const dir = await run(() => pickDirectory!());
    if (dir) setPath(dir);
  };

  return (
    <form className="inline-form" onSubmit={submit} aria-label="Add project">
      <div className="row">
        <input
          className="input mono"
          aria-label="Repository path"
          placeholder="/path/to/repo"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          autoFocus
        />
        {pickDirectory ? (
          <button type="button" className="btn" onClick={browse} disabled={busy}>
            Browse…
          </button>
        ) : null}
      </div>
      <div className="row">
        <button type="submit" className="btn primary" disabled={busy || !path.trim()}>
          Add project
        </button>
        {onCancel ? (
          <button type="button" className="btn ghost" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </form>
  );
}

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

export function RemoveWorktreeConfirm({
  store,
  worktree,
  onRemoved,
  onCancel,
}: {
  store: Store;
  worktree: Worktree;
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
    <form className="confirm" onSubmit={submit} aria-label="Remove worktree">
      <p>
        Remove the worktree at <code>{worktree.path}</code>? Its terminals and agents stop.
      </p>
      {worktree.dirty ? <p className="warn-text">It has uncommitted changes. Removing it needs force and loses them.</p> : null}
      <div className="row">
        <label className="check">
          <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
          Force{worktree.dirty ? " (discard changes)" : ""}
        </label>
        <label className="check">
          <input type="checkbox" checked={deleteBranch} onChange={(e) => setDeleteBranch(e.target.checked)} />
          Delete branch {worktree.branch ? <code>{worktree.branch}</code> : null}
        </label>
      </div>
      <div className="row">
        <button type="submit" className="btn danger" disabled={busy || blocked}>
          Remove worktree
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </form>
  );
}
