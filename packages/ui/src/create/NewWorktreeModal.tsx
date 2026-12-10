import { useId, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { Wrench } from "lucide-react";
import { SetupSource, type Project, type Worktree } from "@aven/protocol";
import { Icon, ICON } from "../icons.js";
import { Dialog } from "../primitives/Dialog.js";
import type { Store } from "../store.js";
import { useAction } from "../useAction.js";
import { ProjectSetupSection, useProjectSetup } from "./ProjectSetup.js";
import "./create.css";

/**
 * New worktree, as a modal: name (also the branch), base ref, and a line
 * saying which setup script will run. Every New worktree entry point (the
 * sidebar's per-project +, Home, the Create menu, the palette) opens it.
 * With several projects and no fixed one, a project picker comes first.
 * "Create one" on the setup line swaps the body to the Setup script editor;
 * Back returns to the form with what was typed.
 */
export function NewWorktreeModal({
  store,
  projects,
  initial,
  title,
  onDone,
  onCancel,
}: {
  store: Store;
  /** One project: no picker. */
  projects: Project[];
  initial?: string;
  /** Defaults to "New worktree in <project>" (one project) or "New worktree". */
  title?: string;
  onDone: (w: Worktree) => void;
  onCancel: () => void;
}) {
  const [projectId, setProjectId] = useState(initial && projects.some((p) => p.id === initial) ? initial : (projects[0]?.id ?? ""));
  const project = projects.find((p) => p.id === projectId);
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [view, setView] = useState<"form" | "setup">("form");
  const { busy, error, run } = useAction();
  const ids = useId();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!project || !name.trim()) return;
    const w = await run(() => store.createWorktree(project.id, name.trim(), base.trim()));
    if (w) onDone(w);
  };

  const heading = title ?? (projects.length === 1 && project ? `New worktree in ${project.name}` : "New worktree");
  // A portal: the sidebar (an entry point) is a transformed drawer on phones,
  // which would hold a fixed-position dialog inside it.
  return createPortal(
    <Dialog title={view === "setup" && project ? `Setup script for ${project.name}` : heading} onClose={onCancel} className="new-worktree">
      {view === "setup" && project ? (
        <ProjectSetupSection store={store} project={project} createNow embedded onSaved={() => setView("form")} onCancel={() => setView("form")} />
      ) : (
        <form className="create-form" onSubmit={submit} aria-label={project ? `New worktree in ${project.name}` : "New worktree"}>
          {projects.length > 1 ? (
            <label className="create-field">
              <span className="create-label">Project</span>
              <select className="input" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="create-field">
            <label className="create-label" htmlFor={`${ids}-name`}>
              Name
            </label>
            <input
              id={`${ids}-name`}
              className="input mono"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="fix-login"
              aria-describedby={`${ids}-name-help`}
              autoFocus
              spellCheck={false}
              autoComplete="off"
            />
            <span id={`${ids}-name-help`} className="quiet">
              Also the branch name.
            </span>
          </div>
          <div className="create-field">
            <label className="create-label" htmlFor={`${ids}-base`}>
              Base
            </label>
            <input
              id={`${ids}-base`}
              className="input mono"
              value={base}
              onChange={(e) => setBase(e.target.value)}
              placeholder={project?.defaultBaseBranch || "default branch"}
              aria-describedby={`${ids}-base-help`}
              spellCheck={false}
              autoComplete="off"
            />
            <span id={`${ids}-base-help`} className="quiet">
              Branch or commit to start from. Empty: {project?.defaultBaseBranch || "the default branch"}.
            </span>
          </div>
          {project ? <SetupLine key={project.id} store={store} project={project} onCreate={() => setView("setup")} /> : null}
          <div className="row">
            <button type="submit" className="btn primary" disabled={busy || !name.trim() || !project}>
              {busy ? "Creating…" : "Create"}
            </button>
            <button type="button" className="btn ghost" onClick={onCancel}>
              Cancel
            </button>
          </div>
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      )}
    </Dialog>,
    document.body,
  );
}

/** Which setup the new worktree gets: "Runs .aven/setup.sh", "Runs the project's setup script", or none with "Create one". */
function SetupLine({ store, project, onCreate }: { store: Store; project: Project; onCreate: () => void }) {
  const { setup, error } = useProjectSetup(store, project);
  let body;
  if (error) body = <span>Setup script unknown: {error}</span>;
  else if (!setup) body = <span>Checking for a setup script…</span>;
  else if (setup.source === SetupSource.REPO)
    body = (
      <span>
        Runs <span className="mono">.aven/setup.sh</span> from the repo
      </span>
    );
  else if (setup.source === SetupSource.STORED) body = <span>Runs the project's setup script</span>;
  else
    body = (
      <span>
        No setup script ·{" "}
        <button type="button" className="link-btn inline" onClick={onCreate}>
          Create one
        </button>
      </span>
    );
  return (
    <p className="setup-line" aria-live="polite">
      <Icon icon={Wrench} size={ICON.sm} />
      {body}
    </p>
  );
}
