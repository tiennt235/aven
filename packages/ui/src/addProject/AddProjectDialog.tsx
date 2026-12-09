import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CloneFailureKind, ErrorCode, AvenError, type CloneFailure, type CloneProgress, type Project } from "@aven/protocol";
import { describeError } from "../errors.js";
import type { PickDirectory } from "../forms.js";
import { Dialog } from "../primitives/Dialog.js";
import { Tabs, panelProps } from "../primitives/Tabs.js";
import type { Store } from "../store.js";
import { useAction } from "../useAction.js";
import { FolderBrowser } from "./FolderBrowser.js";
import { joinDest, parseRepo } from "./cloneUrl.js";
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

export type AddProjectTab = "folder" | "clone";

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
 * desktop's system dialog on the host) or clone a repository onto it.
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
              { id: "folder", label: "Existing folder" },
              { id: "clone", label: "Clone from GitHub" },
            ]}
          />
          <div {...panelProps(idPrefix, tab)} className="add-project-panel">
            {tab === "folder" ? (
              <ExistingFolder
                key={machine.id}
                machine={machine}
                pickDirectory={machine.id === "" ? pickDirectory : undefined}
                onDone={(p) => onDone(machine.id, p)}
                onCancel={onClose}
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

function ExistingFolder({
  machine,
  pickDirectory,
  onDone,
  onCancel,
}: {
  machine: AddProjectMachine;
  pickDirectory: PickDirectory | undefined;
  onDone: (p: Project) => void;
  onCancel: () => void;
}) {
  const store = machine.store!;
  const home = store.getState().info?.homeDir ?? "";
  const client = store.getState().client;
  const [path, setPath] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const { busy, error, run, clear } = useAction();
  const pathInput = useRef<HTMLInputElement>(null);

  const add = async (p: string) => {
    const project = await run(() => store.addProject(expandHome(p, home)));
    if (project) onDone(project);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (path.trim()) void add(path);
  };
  const system = async () => {
    const dir = await run(() => pickDirectory!());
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
      {error ? (
        <p className="form-error" role="alert">
          {error}
          {/not (inside )?a git repository/i.test(error) ? (
            <>
              {" "}
              Pick the folder that holds <code>.git</code>, or use Clone from GitHub.
            </>
          ) : null}
        </p>
      ) : null}
      <div className="row add-actions">
        <button type="submit" className="btn primary" disabled={busy || !path.trim()}>
          Add project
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
  const client = store.getState().client;
  const home = store.getState().info?.homeDir ?? "";
  const [url, setUrl] = useState("");
  const [nameEdit, setNameEdit] = useState<string | null>(null);
  /** The machine's projects folder setting, as set ("~/aven/projects"). */
  const [folder, setFolder] = useState<string | null>(null);
  const [folderEdit, setFolderEdit] = useState<string | null>(null);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [state, setState] = useState<CloneState>({ kind: "idle" });
  const [adding, setAdding] = useState(false);
  const running = useRef<{ cancel: () => void } | null>(null);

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
  // Closing the dialog stops a clone that is still running.
  useEffect(() => () => running.current?.cancel(), []);

  const parsed = parseRepo(url);
  const name = nameEdit ?? parsed?.name ?? "";
  const dir = folder ?? "~/aven/projects";
  const dest = name ? joinDest(dir, name) : "";
  const busy = state.kind === "running";

  const saveFolder = async () => {
    if (folderEdit === null || !client) return;
    setFolderError(null);
    try {
      const s = await client.setProjectSettings(folderEdit.trim());
      setFolder(s.projectsDir);
      setFolderEdit(null);
    } catch (e) {
      setFolderError(describeError(e));
    }
  };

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

      <div className="clone-dest" role="group" aria-label="Destination">
        <span className="field-label">Destination</span>
        <div className="row clone-dest-row">
          {folderEdit === null ? (
            <>
              <span className="mono clone-folder" title={expandHome(dir, home)}>
                {dir}/
              </span>
              <input
                className="input mono clone-name"
                aria-label="Folder name"
                placeholder="repo"
                value={name}
                onChange={(e) => setNameEdit(e.target.value)}
                disabled={busy}
                spellCheck={false}
              />
              <button type="button" className="btn ghost" onClick={() => setFolderEdit(dir)} disabled={busy || folder === null}>
                Change folder
              </button>
            </>
          ) : (
            <>
              <input
                className="input mono"
                aria-label={`Projects folder on ${machine.label}`}
                value={folderEdit}
                onChange={(e) => setFolderEdit(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void saveFolder();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setFolderEdit(null);
                  }
                }}
                autoFocus
                spellCheck={false}
              />
              <button type="button" className="btn" onClick={saveFolder}>
                Save folder
              </button>
              <button type="button" className="btn ghost" onClick={() => (setFolderEdit(null), setFolderError(null))}>
                Cancel
              </button>
            </>
          )}
        </div>
        {folderEdit !== null ? <p className="quiet">New clones on {machine.label} go here; also in Settings › Projects folder.</p> : null}
        {folderError ? (
          <p className="form-error" role="alert">
            {folderError}
          </p>
        ) : null}
      </div>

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
            <button type="submit" className="btn primary" disabled={!parsed || !name.trim() || folder === null || folderEdit !== null}>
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
