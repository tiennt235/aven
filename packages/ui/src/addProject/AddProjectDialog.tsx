import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CloneFailureKind, ErrorCode, AvenError, type CloneFailure, type CloneProgress, type Project } from "@aven/protocol";
import { MarkGithubIcon } from "@primer/octicons-react";
import { FolderOpen, FolderPlus } from "lucide-react";
import { describeError } from "../errors.js";
import { Icon, ICON, Octicon } from "../icons.js";
import type { PickDirectory } from "../forms.js";
import { Dialog } from "../primitives/Dialog.js";
import { Tabs, panelProps } from "../primitives/Tabs.js";
import type { Store } from "../store.js";
import { useAction } from "../useAction.js";
import { FolderBrowser } from "./FolderBrowser.js";
import { joinDest, parseRepo } from "./cloneUrl.js";
import { folderNameProblem } from "./folderName.js";
import "./addProject.css";

/** A machine the dialog can add a project on. */
export interface AddProjectMachine {
  id: string;
  label: string;
  /** GOOS as the daemon reports it ("linux", "darwin"); "" when unknown. */
  os: string;
  /** Its store, when the machine is connected; null otherwise. */
  store: Store | null;
}

export type AddProjectTab = "folder" | "clone" | "new";

export function osName(os: string): string {
  return ({ linux: "Linux", darwin: "macOS", windows: "Windows" } as Record<string, string>)[os] ?? os;
}

/** Expands a leading ~ with the machine's home directory. */
export function expandHome(p: string, home: string): string {
  const s = p.trim();
  if (!home) return s;
  if (s === "~") return home;
  if (s.startsWith("~/")) return home.replace(/\/+$/, "") + s.slice(1);
  return s;
}

/** Shows a home-relative path with ~. */
export function tildify(p: string, home: string): string {
  const h = home.replace(/\/+$/, "");
  if (!h) return p;
  if (p === h) return "~";
  return p.startsWith(h + "/") ? "~" + p.slice(h.length) : p;
}

/**
 * The one Add project dialog: choose the machine, then add a folder that is
 * already there (typed, picked in the in-app folder browser, or from the
 * desktop's system dialog on the host; a folder without git can be
 * initialized), clone a repository onto it, or create a new one from a name
 * in its projects folder.
 */
export function AddProjectDialog({
  machines,
  initialMachine,
  initialTab = "folder",
  pickDirectory,
  onDone,
  onClose,
  onManageMachines,
}: {
  machines: AddProjectMachine[];
  initialMachine: string;
  initialTab?: AddProjectTab;
  /** The host desktop's native folder dialog; offered only for the host. */
  pickDirectory?: PickDirectory | undefined;
  onDone: (machineId: string, project: Project) => void;
  onClose: () => void;
  onManageMachines: () => void;
}) {
  const connected = machines.filter((m) => m.store);
  const [machineId, setMachineId] = useState(() =>
    machines.find((m) => m.id === initialMachine && m.store) ? initialMachine : (connected[0]?.id ?? initialMachine),
  );
  const [tab, setTab] = useState<AddProjectTab>(initialTab);
  /** A clone in progress blocks switching machine or tab. */
  const [cloning, setCloning] = useState(false);
  /** New project's "add the existing folder instead": the folder tab, filled in. */
  const [prefill, setPrefill] = useState("");
  const machine = machines.find((m) => m.id === machineId && m.store);
  const offline = machines.filter((m) => !m.store);
  const idPrefix = useId().replace(/:/g, "");

  return (
    <Dialog title="Add project" onClose={onClose} wide className="add-project">
      <div className="add-project-machine">
        <label className="field-label" htmlFor={`${idPrefix}-machine`}>
          Machine
        </label>
        <select
          id={`${idPrefix}-machine`}
          className="input add-machine-select"
          value={machine ? machineId : ""}
          disabled={cloning}
          onChange={(e) => setMachineId(e.target.value)}
        >
          {machine ? null : <option value="">No machine connected</option>}
          {machines.map((m) => (
            <option key={m.id || "host"} value={m.id} disabled={!m.store}>
              {m.label}
              {m.os ? ` (${osName(m.os)})` : ""}
              {m.store ? "" : " · Connect first"}
            </option>
          ))}
        </select>
        {offline.length > 0 ? (
          <p className="quiet add-offline">
            {offline.map((m) => m.label).join(", ")} {offline.length === 1 ? "is" : "are"} not connected. Connect first in{" "}
            <button type="button" className="link" onClick={onManageMachines}>
              Machines
            </button>
            .
          </p>
        ) : null}
      </div>
      {machine ? (
        <>
          <Tabs
            label="How to add"
            idPrefix={idPrefix}
            className="page-tabs add-project-tabs"
            value={tab}
            onChange={(t) => !cloning && setTab(t)}
            items={[
              {
                id: "folder",
                label: (
                  <>
                    <Icon icon={FolderOpen} size={ICON.sm} />
                    Existing folder
                  </>
                ),
              },
              {
                id: "clone",
                label: (
                  <>
                    <Octicon icon={MarkGithubIcon} size={ICON.sm} />
                    Clone from GitHub
                  </>
                ),
              },
              {
                id: "new",
                label: (
                  <>
                    <Icon icon={FolderPlus} size={ICON.sm} />
                    New project
                  </>
                ),
              },
            ]}
          />
          <div {...panelProps(idPrefix, tab)} className="add-project-panel">
            {tab === "folder" ? (
              <ExistingFolder
                key={`${machine.id}:${prefill}`}
                machine={machine}
                initialPath={prefill}
                pickDirectory={machine.id === "" ? pickDirectory : undefined}
                onDone={(p) => onDone(machine.id, p)}
                onCancel={onClose}
              />
            ) : tab === "new" ? (
              <NewProject
                key={machine.id}
                machine={machine}
                onDone={(p) => onDone(machine.id, p)}
                onCancel={onClose}
                onAddExisting={(path) => {
                  setPrefill(path);
                  setTab("folder");
                }}
              />
            ) : (
              <CloneRepo key={machine.id} machine={machine} onBusy={setCloning} onDone={(p) => onDone(machine.id, p)} onCancel={onClose} />
            )}
          </div>
        </>
      ) : (
        <p className="quiet">
          No machine is connected. Connect one in{" "}
          <button type="button" className="link" onClick={onManageMachines}>
            Machines
          </button>{" "}
          to add a project there.
        </p>
      )}
    </Dialog>
  );
}

/** add_project's refusal of a folder outside any repository (FAILED_PRECONDITION; INVALID_ARGUMENT from daemons before init_git). */
function isNotRepo(e: unknown): boolean {
  return (
    e instanceof AvenError &&
    (e.code === ErrorCode.FAILED_PRECONDITION || e.code === ErrorCode.INVALID_ARGUMENT) &&
    /not (inside )?a git repository/i.test(e.message)
  );
}

function ExistingFolder({
  machine,
  initialPath = "",
  pickDirectory,
  onDone,
  onCancel,
}: {
  machine: AddProjectMachine;
  initialPath?: string;
  pickDirectory: PickDirectory | undefined;
  onDone: (p: Project) => void;
  onCancel: () => void;
}) {
  const store = machine.store!;
  const home = store.getState().info?.homeDir ?? "";
  const client = store.getState().client;
  const [path, setPath] = useState(initialPath);
  const [browsing, setBrowsing] = useState(false);
  /** The folder add_project refused as not a repository; offered to initialize while the field still names it. */
  const [notRepo, setNotRepo] = useState<string | null>(null);
  const { busy, error, run, clear } = useAction();
  const pathInput = useRef<HTMLInputElement>(null);
  const abs = expandHome(path, home);
  const offerInit = notRepo !== null && notRepo === abs;

  const add = async (p: string) => {
    setNotRepo(null);
    const project = await run(async () => {
      try {
        return await store.addProject(p);
      } catch (e) {
        if (!isNotRepo(e)) throw e;
        setNotRepo(p);
        return undefined;
      }
    });
    if (project) onDone(project);
  };
  const initAndAdd = async (p: string) => {
    const project = await run(async () => {
      try {
        return await store.addProject(p, "", true);
      } catch (e) {
        // A daemon without init_git refuses the same way again.
        if (isNotRepo(e)) throw new Error(`The daemon on ${machine.label} is too old to initialize git. Reconnect it in Machines to update it, or run git init there.`);
        throw e;
      }
    });
    if (project) onDone(project);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!path.trim() || busy) return;
    void (offerInit ? initAndAdd(abs) : add(abs));
  };
  const system = async () => {
    const dir = await run(() => pickDirectory!("Add project"));
    if (dir) setPath(dir);
  };
  const start = (() => {
    const p = expandHome(path, home);
    return p.startsWith("/") ? p.replace(/\/+$/, "") || "/" : home || "/";
  })();

  return (
    <form className="inline-form add-folder" onSubmit={submit} aria-label="Add existing folder">
      <label className="field-label" htmlFor="add-project-path">
        Folder on {machine.label}
      </label>
      <div className="row">
        <input
          id="add-project-path"
          ref={pathInput}
          className="input mono"
          aria-label="Repository path"
          placeholder={home ? `${home}/src/repo` : "/path/to/repo"}
          value={path}
          onChange={(e) => (setPath(e.target.value), clear())}
          autoFocus
          spellCheck={false}
          autoComplete="off"
        />
        <button type="button" className="btn" aria-expanded={browsing} onClick={() => setBrowsing((b) => !b)} disabled={!client}>
          Browse
        </button>
      </div>
      {pickDirectory ? (
        <p className="quiet add-system">
          <button type="button" className="link" onClick={system} disabled={busy}>
            System dialog…
          </button>
        </p>
      ) : null}
      {browsing && client ? (
        <FolderBrowser
          key={start}
          client={client}
          start={start}
          machineLabel={machine.label}
          onPick={(p) => {
            setPath(p);
            setBrowsing(false);
            clear();
            pathInput.current?.focus();
          }}
          onClose={() => {
            setBrowsing(false);
            pathInput.current?.focus();
          }}
        />
      ) : null}
      {offerInit ? (
        <div className="init-offer" role="status">
          <p className="init-offer-title">
            <span className="mono">{tildify(notRepo, home)}</span> is not a git repository.
          </p>
          <p className="quiet">
            Initialize git here to add it: <code>git init</code> on branch <code>main</code> and an empty first commit, so worktrees can branch from it. The files in it stay as they are, untracked. Or pick the folder that holds <code>.git</code>.
          </p>
        </div>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="row add-actions">
        <button type="submit" className="btn primary" disabled={busy || !path.trim()}>
          {offerInit ? (busy ? "Initializing…" : "Initialize git and add") : "Add project"}
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

type CloneState =
  | { kind: "idle" }
  | { kind: "running"; progress: CloneProgress | null }
  | { kind: "failed"; failure: CloneFailure }
  | { kind: "error"; message: string }
  | { kind: "cancelled" };

function CloneRepo({
  machine,
  onBusy,
  onDone,
  onCancel,
}: {
  machine: AddProjectMachine;
  onBusy: (busy: boolean) => void;
  onDone: (p: Project) => void;
  onCancel: () => void;
}) {
  const store = machine.store!;
  const home = store.getState().info?.homeDir ?? "";
  const [url, setUrl] = useState("");
  const [nameEdit, setNameEdit] = useState<string | null>(null);
  const [folder, setFolder] = useProjectsFolder(machine);
  const [editingFolder, setEditingFolder] = useState(false);
  const [state, setState] = useState<CloneState>({ kind: "idle" });
  const [adding, setAdding] = useState(false);
  const running = useRef<{ cancel: () => void } | null>(null);

  // Closing the dialog stops a clone that is still running.
  useEffect(() => () => running.current?.cancel(), []);

  const parsed = parseRepo(url);
  const name = nameEdit ?? parsed?.name ?? "";
  const dir = folder ?? "~/aven/projects";
  const dest = name ? joinDest(dir, name) : "";
  const busy = state.kind === "running";

  const clone = async (e: FormEvent) => {
    e.preventDefault();
    if (!parsed || !name || busy) return;
    setState({ kind: "running", progress: null });
    onBusy(true);
    try {
      const op = store.cloneProject({ url: url.trim(), parentDir: dir, name: nameEdit ?? "" }, (p) =>
        setState((s) => (s.kind === "running" ? { kind: "running", progress: p } : s)),
      );
      running.current = op;
      const r = await op.done;
      if ("project" in r) return onDone(r.project);
      setState("failure" in r ? { kind: "failed", failure: r.failure } : { kind: "cancelled" });
    } catch (err) {
      const message =
        err instanceof AvenError && err.code === ErrorCode.UNIMPLEMENTED
          ? `The daemon on ${machine.label} is too old to clone. Reconnect it in Machines to update it.`
          : describeError(err);
      setState({ kind: "error", message });
    } finally {
      running.current = null;
      onBusy(false);
    }
  };
  const cancel = () => running.current?.cancel();
  const addExisting = async (path: string) => {
    setAdding(true);
    try {
      onDone(await store.addProject(path));
    } catch (err) {
      setState({ kind: "error", message: describeError(err) });
    } finally {
      setAdding(false);
    }
  };

  return (
    <form className="inline-form add-clone" onSubmit={clone} aria-label="Clone repository">
      <label className="field-label" htmlFor="add-project-url">
        Repository
      </label>
      <input
        id="add-project-url"
        className="input mono"
        placeholder="owner/repo or https://github.com/owner/repo"
        value={url}
        onChange={(e) => {
          setUrl(e.target.value);
          if (state.kind !== "running") setState({ kind: "idle" });
        }}
        disabled={busy}
        autoFocus
        spellCheck={false}
        autoComplete="off"
        aria-describedby="add-project-url-hint"
      />
      <p id="add-project-url-hint" className="quiet">
        {url.trim() && !parsed ? (
          <span className="bad">
            Not a repository URL. Use <code>owner/repo</code>, <code>https://github.com/owner/repo</code> or <code>git@github.com:owner/repo.git</code>.
          </span>
        ) : (
          <>
            GitHub <code>owner/repo</code>, an https or ssh URL, or any other git URL. {machine.label} clones it with its own git credentials.
          </>
        )}
      </p>

      <Destination
        machine={machine}
        folder={folder}
        onFolder={setFolder}
        onEditing={setEditingFolder}
        name={name}
        onName={setNameEdit}
        placeholder="repo"
        disabled={busy}
      />

      {state.kind === "running" ? <CloneProgressView progress={state.progress} dest={dest} /> : null}
      {state.kind === "failed" ? (
        <CloneFailureView failure={state.failure} machine={machine.label} home={home} adding={adding} onAddExisting={addExisting} />
      ) : null}
      {state.kind === "error" ? (
        <p className="form-error" role="alert">
          {state.message}
        </p>
      ) : null}
      {state.kind === "cancelled" ? (
        <p className="quiet" role="status">
          Clone cancelled. The partial clone was removed.
        </p>
      ) : null}

      <div className="row add-actions">
        {busy ? (
          <button type="button" className="btn" onClick={cancel}>
            Cancel clone
          </button>
        ) : (
          <>
            <button type="submit" className="btn primary" disabled={!parsed || !name.trim() || folder === null || editingFolder}>
              Clone
            </button>
            <button type="button" className="btn ghost" onClick={onCancel}>
              Cancel
            </button>
          </>
        )}
      </div>
    </form>
  );
}

function CloneProgressView({ progress, dest }: { progress: CloneProgress | null; dest: string }) {
  const pct = progress && progress.percent >= 0 ? progress.percent : null;
  const phase = !progress || progress.phase === "Starting" ? "Starting git clone…" : progress.phase;
  return (
    <div className="clone-progress" role="status" aria-live="polite">
      <div className="row">
        <span className="grow">
          {phase}
          {pct !== null ? ` · ${pct}%` : ""}
        </span>
        <span className="mono muted ellipsis">{progress?.destination || dest}</span>
      </div>
      <progress aria-label="Clone progress" max={100} value={pct ?? undefined} />
      <p className="quiet">Cancel stops git and removes the partial clone. Closing this dialog cancels too.</p>
    </div>
  );
}

function CloneFailureView({
  failure,
  machine,
  home,
  adding,
  onAddExisting,
}: {
  failure: CloneFailure;
  machine: string;
  home: string;
  adding: boolean;
  onAddExisting: (path: string) => void;
}) {
  const dest = tildify(failure.destination, home);
  let title: string;
  let next: ReactNode = null;
  switch (failure.kind) {
    case CloneFailureKind.DESTINATION_EXISTS:
      if (failure.sameRepository) {
        title = `${dest} already exists and is a clone of this repository.`;
        next = (
          <button type="button" className="btn" onClick={() => onAddExisting(failure.destination)} disabled={adding}>
            Add existing folder
          </button>
        );
      } else {
        title = `${dest} already exists.`;
        next = <>Choose another folder name, or change the projects folder.</>;
      }
      break;
    case CloneFailureKind.AUTH:
      title = `Authentication failed on ${machine}.`;
      next = (
        <>
          Authenticate git on {machine}: run <code>gh auth login</code> there, or add an SSH key.
        </>
      );
      break;
    case CloneFailureKind.NOT_FOUND:
      title = "Repository not found.";
      next = <>Check the owner and name. A private repository also shows as not found when {machine} has no access to it.</>;
      break;
    case CloneFailureKind.NETWORK:
      title = `${machine} could not reach the server.`;
      next = <>Check its network connection, then clone again.</>;
      break;
    default:
      title = "git clone failed.";
  }
  const detail = failure.message && failure.kind !== CloneFailureKind.DESTINATION_EXISTS ? failure.message : "";
  return (
    <div className="clone-failure" role="alert">
      <p className="form-error">{title}</p>
      {next ? <div className="clone-next">{next}</div> : null}
      {detail ? <pre className="clone-detail mono">{detail}</pre> : null}
    </div>
  );
}

/** The machine's projects folder setting, as set ("~/aven/projects"); null while loading. */
function useProjectsFolder(machine: AddProjectMachine): [string | null, (f: string) => void] {
  const client = machine.store!.getState().client;
  const [folder, setFolder] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    client
      ?.getProjectSettings()
      .then((s) => live && setFolder(s.projectsDir))
      .catch(() => live && setFolder("~/aven/projects"));
    return () => {
      live = false;
    };
  }, [client]);
  return [folder, setFolder];
}

/**
 * "<projects folder>/" then the name field, with Change folder, which edits
 * and saves the machine's projects folder in place. Clone and New project
 * share it.
 */
function Destination({
  machine,
  folder,
  onFolder,
  onEditing,
  name,
  onName,
  nameLabel = "Folder name",
  describedBy,
  placeholder,
  disabled,
  autoFocus,
}: {
  machine: AddProjectMachine;
  folder: string | null;
  onFolder: (f: string) => void;
  onEditing: (editing: boolean) => void;
  name: string;
  onName: (n: string) => void;
  /** The name field's accessible name. */
  nameLabel?: string;
  describedBy?: string;
  placeholder: string;
  disabled: boolean;
  autoFocus?: boolean;
}) {
  const store = machine.store!;
  const client = store.getState().client;
  const home = store.getState().info?.homeDir ?? "";
  const [edit, setEdit] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dir = folder ?? "~/aven/projects";
  const editing = (v: string | null) => {
    setEdit(v);
    onEditing(v !== null);
  };
  const save = async () => {
    if (edit === null || !client) return;
    setError(null);
    try {
      const s = await client.setProjectSettings(edit.trim());
      onFolder(s.projectsDir);
      editing(null);
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <div className="clone-dest" role="group" aria-label="Destination">
      <span className="field-label">Destination</span>
      <div className="row clone-dest-row">
        {edit === null ? (
          <>
            <span className="mono clone-folder" title={expandHome(dir, home)}>
              {dir}/
            </span>
            <input
              className="input mono clone-name"
              aria-label={nameLabel}
              aria-describedby={describedBy}
              placeholder={placeholder}
              value={name}
              onChange={(e) => onName(e.target.value)}
              disabled={disabled}
              autoFocus={autoFocus}
              spellCheck={false}
              autoComplete="off"
            />
            <button type="button" className="btn ghost" onClick={() => editing(dir)} disabled={disabled || folder === null}>
              Change folder
            </button>
          </>
        ) : (
          <>
            <input
              className="input mono"
              aria-label={`Projects folder on ${machine.label}`}
              value={edit}
              onChange={(e) => setEdit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void save();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  editing(null);
                }
              }}
              autoFocus
              spellCheck={false}
            />
            <button type="button" className="btn" onClick={save}>
              Save folder
            </button>
            <button type="button" className="btn ghost" onClick={() => (editing(null), setError(null))}>
              Cancel
            </button>
          </>
        )}
      </div>
      {edit !== null ? <p className="quiet">New projects and clones on {machine.label} go here; also in Settings › Projects folder.</p> : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** What is at a new project's destination: nothing, a folder (a repository or not), or unknown yet. */
type DestState = { path: string; kind: "free" | "folder" | "repo" | "checking" };

/**
 * New project: a name, and Aven creates <projects folder>/<name> on the
 * machine as a git repository (create_project). The full path shows live
 * under the field; a name that is taken offers adding that folder instead.
 */
function NewProject({
  machine,
  onDone,
  onCancel,
  onAddExisting,
}: {
  machine: AddProjectMachine;
  onDone: (p: Project) => void;
  onCancel: () => void;
  onAddExisting: (path: string) => void;
}) {
  const store = machine.store!;
  const client = store.getState().client;
  const home = store.getState().info?.homeDir ?? "";
  const [name, setName] = useState("");
  const [folder, setFolder] = useProjectsFolder(machine);
  const [editingFolder, setEditingFolder] = useState(false);
  const [dest, setDest] = useState<DestState | null>(null);
  const { busy, error, run, clear } = useAction();
  const hintId = useId();

  const problem = folderNameProblem(name);
  const dir = folder ?? "~/aven/projects";
  const path = name && !problem ? expandHome(joinDest(dir, name), home) : "";

  // Is the destination taken? Checked as the name settles.
  useEffect(() => {
    if (!path || !client) {
      setDest(null);
      return;
    }
    let live = true;
    setDest({ path, kind: "checking" });
    const t = setTimeout(() => {
      client.statPath(path).then(
        () =>
          client.statPath(`${path}/.git`).then(
            () => live && setDest({ path, kind: "repo" }),
            () => live && setDest({ path, kind: "folder" }),
          ),
        () => live && setDest({ path, kind: "free" }),
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [path, client]);

  const taken = dest?.path === path && (dest.kind === "folder" || dest.kind === "repo");
  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!path || taken || busy || folder === null || editingFolder) return;
    const project = await run(async () => {
      try {
        return await store.createProject(name, dir);
      } catch (err) {
        if (err instanceof AvenError && err.code === ErrorCode.ALREADY_EXISTS) setDest({ path, kind: "folder" });
        else if (err instanceof AvenError && err.code === ErrorCode.UNIMPLEMENTED) {
          throw new Error(`The daemon on ${machine.label} is too old to create projects. Reconnect it in Machines to update it.`);
        }
        throw err;
      }
    });
    if (project) onDone(project);
  };

  let hint: ReactNode;
  if (problem) hint = <span className="bad">{problem}</span>;
  else if (!path) hint = <>Aven makes the folder on {machine.label} and runs git init there: branch main, an empty first commit.</>;
  else if (taken)
    hint = (
      <>
        <span className="bad">
          <span className="mono">{tildify(path, home)}</span> already exists{dest.kind === "repo" ? " and is a git repository" : ""}.
        </span>{" "}
        <button type="button" className="link" onClick={() => onAddExisting(path)}>
          Add that folder instead
        </button>
      </>
    );
  else
    hint = (
      <>
        Creates <span className="mono new-path">{path}</span> with git on branch main and an empty first commit.
      </>
    );

  return (
    <form className="inline-form add-new" onSubmit={create} aria-label="New project">
      <Destination
        machine={machine}
        folder={folder}
        onFolder={setFolder}
        onEditing={setEditingFolder}
        name={name}
        onName={(n) => (setName(n), clear())}
        nameLabel="Project name"
        describedBy={hintId}
        placeholder="my-project"
        disabled={busy}
        autoFocus
      />
      <p id={hintId} className="quiet new-hint" aria-live="polite">
        {hint}
      </p>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="row add-actions">
        <button type="submit" className="btn primary" disabled={busy || !path || taken || folder === null || editingFolder}>
          {busy ? "Creating…" : "Create project"}
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
