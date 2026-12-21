import { createContext, useContext, useEffect, useRef, useState } from "react";
import { SetupSource, type Project, type ProjectSetup } from "@aven/protocol";
import { describeError } from "../errors.js";
import { Dialog } from "../primitives/Dialog.js";
import { ErrorState, LoadingState } from "../primitives/States.js";
import type { Store } from "../store.js";
import { useAction } from "../useAction.js";
import { SETUP_ENV, suggestSetupScript } from "./setupScript.js";
import "./create.css";

/**
 * Opens a project's settings page on a machine ("" = host), at a section ("general", "repository", "worktrees",
 * "danger"); without one, at Worktrees (the Setup script).
 */
export type OpenProjectSetup = (machineId: string, projectId: string, section?: string) => void;

export const ProjectSetupContext = createContext<OpenProjectSetup>(() => {});

/** Every entry point (Projects page, the sidebar, the worktree's "No setup script" line) opens the same page. */
export function useOpenProjectSetup(): OpenProjectSetup {
  return useContext(ProjectSetupContext);
}

/**
 * get_project_setup for a project, read again when its stored script
 * changes. null while loading.
 */
export function useProjectSetup(store: Store, project: Project): { setup: ProjectSetup | null; error: string | null; set: (s: ProjectSetup) => void } {
  const [setup, setSetup] = useState<ProjectSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    store.getProjectSetup(project.id).then(
      (s) => live && (setSetup(s), setError(null)),
      (e: unknown) => live && setError(describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [store, project.id, project.setupScript]);
  return { setup, error, set: setSetup };
}

/** "Runs .aven/setup.sh" and friends: what a new worktree of the project will run. */
export function setupSourceText(source: SetupSource): string {
  switch (source) {
    case SetupSource.REPO:
      return "From .aven/setup.sh in the repo";
    case SetupSource.STORED:
      return "Stored in Aven";
    default:
      return "None";
  }
}

/** The project settings dialog; today its one section is Setup script. */
export function ProjectSetupDialog({ store, project, onClose }: { store: Store; project: Project; onClose: () => void }) {
  return (
    <Dialog title={`${project.name} settings`} onClose={onClose} wide className="project-settings">
      <ProjectSetupSection store={store} project={project} />
    </Dialog>
  );
}

/**
 * Setup script: which script new worktrees run (the repo's, read-only; the
 * one stored in Aven, editable; or none, with "Create setup script" opening
 * the editor on steps suggested from the main checkout's files).
 */
export function ProjectSetupSection({
  store,
  project,
  createNow = false,
  embedded = false,
  onSaved,
  onCancel,
}: {
  store: Store;
  project: Project;
  /** Open the editor on the suggestion at once (the New worktree dialog's "Create one"). */
  createNow?: boolean;
  /** Inside another dialog whose title already names the section: no heading. */
  embedded?: boolean;
  onSaved?: () => void;
  /** Cancel in the editor leaves the section (embedded) instead of closing the editor. */
  onCancel?: () => void;
}) {
  const { setup, error, set } = useProjectSetup(store, project);
  const [draft, setDraft] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const action = useAction();
  const editor = useRef<HTMLTextAreaElement>(null);
  const started = useRef(false);

  const create = (s: ProjectSetup) => {
    setDraft(suggestSetupScript(s.markers));
    requestAnimationFrame(() => editor.current?.focus());
  };
  // Opened from "Create one": straight into the editor once the markers are in.
  useEffect(() => {
    if (createNow && setup && !started.current && setup.source === SetupSource.NONE) {
      started.current = true;
      create(setup);
    }
  }, [createNow, setup]);

  if (error) return <ErrorState message={error} />;
  if (!setup) return <LoadingState label="Reading the project's setup…" />;

  const stored = setup.storedScript;
  const editing = draft !== null || setup.source === SetupSource.STORED;
  const text = draft ?? stored;
  const save = async (script: string) => {
    const r = await action.run(() => store.setProjectSetupScript(project.id, script));
    if (!r) return;
    set(r);
    setDraft(null);
    setConfirmRemove(false);
    onSaved?.();
  };

  return (
    // Embedded, the dialog or panel around it already names it: no region or heading of its own.
    <Section embedded={embedded}>
      <p className="quiet">Runs in a terminal of each new worktree. Agents started there wait until it succeeds.</p>
      <dl className="setup-facts">
        <dt>In effect</dt>
        <dd>{draft !== null && setup.source === SetupSource.NONE ? "None (not saved yet)" : setupSourceText(setup.source)}</dd>
      </dl>

      {setup.source === SetupSource.REPO ? (
        <>
          <pre className="setup-code" tabIndex={0} aria-label=".aven/setup.sh">
            {setup.repoScript}
          </pre>
          <p className="quiet">Committed in the repository, so change it there. It runs instead of a script stored in Aven.</p>
          {stored ? <p className="quiet">This project also has a script stored in Aven; it does not run while the repository has one.</p> : null}
        </>
      ) : editing ? (
        <form
          className="setup-editor"
          onSubmit={(e) => {
            e.preventDefault();
            void save(text);
          }}
        >
          {draft !== null && setup.source === SetupSource.NONE ? (
            <p className="quiet">
              {setup.markers.length
                ? `Suggested from ${setup.markers.join(", ")} in the main checkout. Check each step before saving.`
                : "No lockfile or .env found in the main checkout; add the steps a new worktree needs."}
            </p>
          ) : null}
          <textarea
            ref={editor}
            className="input mono setup-textarea"
            aria-label="Setup script"
            spellCheck={false}
            rows={12}
            value={text}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void save(text);
              }
            }}
          />
          <div className="setup-env">
            <p className="quiet">Runs with /bin/sh in the new worktree, with these variables:</p>
            <dl>
              {SETUP_ENV.map((v) => (
                <div key={v.name}>
                  <dt className="mono">{v.name}</dt>
                  <dd>{v.text}</dd>
                </div>
              ))}
            </dl>
            <p className="quiet">Stored in Aven on this machine, not committed. A committed .aven/setup.sh takes its place.</p>
          </div>
          {confirmRemove ? (
            <div className="row setup-confirm" role="group" aria-label="Remove setup script">
              <span className="grow">Remove the stored script? New worktrees will run nothing.</span>
              <button type="button" className="btn danger" disabled={action.busy} onClick={() => void save("")}>
                Remove script
              </button>
              <button type="button" className="btn ghost" onClick={() => setConfirmRemove(false)} autoFocus>
                Cancel
              </button>
            </div>
          ) : (
            <div className="row">
              <button type="submit" className="btn primary" disabled={action.busy || !text.trim() || text === stored}>
                Save
              </button>
              {draft !== null ? (
                <button type="button" className="btn ghost" onClick={() => (onCancel ? onCancel() : setDraft(null))}>
                  {setup.source === SetupSource.NONE ? "Cancel" : "Discard changes"}
                </button>
              ) : null}
              {stored && draft === null ? (
                <button type="button" className="btn ghost" onClick={() => setConfirmRemove(true)}>
                  Remove
                </button>
              ) : null}
            </div>
          )}
        </form>
      ) : (
        <>
          <p className="quiet">New worktrees start with nothing installed. A setup script can install dependencies and copy local files such as .env.</p>
          <div className="row">
            <button type="button" className="btn primary" onClick={() => create(setup)}>
              Create setup script
            </button>
          </div>
        </>
      )}
      {action.error ? (
        <p className="form-error" role="alert">
          {action.error}
        </p>
      ) : null}
    </Section>
  );
}

function Section({ embedded, children }: { embedded: boolean; children: React.ReactNode }) {
  if (embedded) return <div className="setup-section">{children}</div>;
  return (
    <section className="setup-section" aria-labelledby="setup-script-h">
      <h3 id="setup-script-h">Setup script</h3>
      {children}
    </section>
  );
}
