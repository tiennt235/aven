import { ChevronRight, Folder, FolderGit2, FolderPlus } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AvenClient } from "@aven/protocol";
import { describeError } from "../errors.js";
import { crumbs, isDir, joinPath, parentPath } from "../files.js";
import { Icon, ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { SearchInput } from "../primitives/SearchInput.js";
import { folderNameProblem } from "./folderName.js";

/** At most this many folders of one directory are checked for .git. */
const GIT_CHECK_LIMIT = 300;
const GIT_CHECK_WORKERS = 8;

interface Row {
  name: string;
  path: string;
}

/**
 * Folders of one machine, through its daemon's list_dir, so it works the
 * same for the host and for remotes. Folders that hold a .git are marked
 * and picked with one click; other folders open. The filter field keeps
 * focus: Up/Down move, Enter picks a repository or opens a folder, Right
 * opens, Left or Backspace (empty filter) goes up, Escape clears the
 * filter and then closes the browser. New folder (FolderPlus) makes a
 * folder in the current one (make_dir) and opens it.
 */
export function FolderBrowser({
  client,
  start,
  machineLabel,
  pickRepos = true,
  onPick,
  onClose,
}: {
  client: AvenClient;
  /** Absolute directory to start in (the machine's home). */
  start: string;
  machineLabel: string;
  /** A click on a repository picks it (Add project). false: every folder opens, and Use this folder picks (a parent folder setting). */
  pickRepos?: boolean;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [dir, setDir] = useState(start);
  const [hidden, setHidden] = useState(false);
  const [filter, setFilter] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Paths known to hold .git. */
  const [repos, setRepos] = useState<ReadonlySet<string>>(new Set());
  const [hereIsRepo, setHereIsRepo] = useState(false);
  const [active, setActive] = useState(0);
  /** The New folder field's text; null when it is closed. */
  const [newName, setNewName] = useState<string | null>(null);
  const [newError, setNewError] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const newButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let live = true;
    setRows(null);
    setError(null);
    setRepos(new Set());
    setHereIsRepo(false);
    setActive(0);
    const isRepo = (p: string) =>
      client.statPath(joinPath(p, ".git")).then(
        () => true,
        () => false,
      );
    void isRepo(dir).then((r) => live && setHereIsRepo(r));
    client
      .listDir({ path: dir, showHidden: hidden })
      .then(async (l) => {
        if (!live) return;
        if (l.path && l.path !== dir) setDir(l.path);
        const folders = l.entries
          .filter((e) => isDir(e) && e.name !== ".git")
          .map((e) => ({ name: e.name, path: e.path || joinPath(l.path || dir, e.name) }))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
        setRows(folders);
        // Mark repositories as the checks come back.
        const queue = folders.slice(0, GIT_CHECK_LIMIT);
        const worker = async () => {
          for (let r = queue.shift(); r && live; r = queue.shift()) {
            const path = r.path;
            if (await isRepo(path)) {
              if (live) setRepos((s) => new Set(s).add(path));
            }
          }
        };
        await Promise.all(Array.from({ length: GIT_CHECK_WORKERS }, worker));
      })
      .catch((e) => live && setError(describeError(e)));
    return () => {
      live = false;
    };
  }, [client, dir, hidden]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (rows ?? []).filter((r) => !q || r.name.toLowerCase().includes(q));
  }, [rows, filter]);
  const cur = Math.min(active, Math.max(0, shown.length - 1));
  const activeRow = shown[cur];

  const open = (path: string) => {
    setFilter("");
    setDir(path);
    input.current?.focus();
  };
  const newProblem = newName === null ? null : folderNameProblem(newName, (rows ?? []).map((r) => r.name));
  const closeNew = (focus: HTMLElement | null) => {
    setNewName(null);
    setNewError(null);
    focus?.focus();
  };
  const makeFolder = async () => {
    if (!newName || newProblem || making) return;
    const path = joinPath(dir, newName);
    setMaking(true);
    setNewError(null);
    try {
      await client.makeDir(path, false);
      setNewName(null);
      open(path);
    } catch (e) {
      setNewError(describeError(e));
    } finally {
      setMaking(false);
    }
  };
  const choose = (r: Row) => (pickRepos && repos.has(r.path) ? onPick(r.path) : open(r.path));

  useEffect(() => {
    document.getElementById(`${listId}-${cur}`)?.scrollIntoView?.({ block: "nearest" });
  }, [cur, listId]);

  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    const atEnd = e.currentTarget.selectionStart === e.currentTarget.value.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (shown.length) setActive((cur + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length);
    } else if (e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      setActive(Math.max(0, Math.min(shown.length - 1, cur + (e.key === "PageDown" ? 10 : -10))));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (activeRow) choose(activeRow);
    } else if (e.key === "ArrowRight" && atEnd && activeRow) {
      e.preventDefault();
      open(activeRow.path);
    } else if ((e.key === "ArrowLeft" || e.key === "Backspace") && !filter && dir !== "/") {
      e.preventDefault();
      open(parentPath(dir));
    } else if (e.key === "Escape") {
      // SearchInput clears a filter first; with none, close the browser,
      // not the dialog around it.
      e.preventDefault();
      e.stopPropagation();
      if (!filter) onClose();
    }
  };

  return (
    <div className="folder-browser" role="group" aria-label={`Folders on ${machineLabel}`}>
      <nav className="crumbs folder-crumbs" aria-label="Folder path">
        {crumbs(dir).map(([name, p], i, all) => (
          <span key={p} className="crumb">
            {i > 1 ? <span className="sep">/</span> : null}
            <button type="button" className="crumb-btn" aria-current={i === all.length - 1 ? "location" : undefined} onClick={() => open(p)}>
              {name}
            </button>
          </span>
        ))}
      </nav>
      <div className="folder-tools">
        <SearchInput
          ref={input}
          className="grow"
          label="Filter folders"
          placeholder="Type to filter"
          value={filter}
          onChange={(v) => (setFilter(v), setActive(0))}
          onKeyDown={keys}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeRow ? `${listId}-${cur}` : undefined}
          autoFocus
        />
        <label className="check">
          <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} /> Show hidden
        </label>
        <IconButton
          ref={newButton}
          icon={FolderPlus}
          label="New folder"
          aria-expanded={newName !== null}
          onClick={() => (newName === null ? (setNewName(""), setNewError(null)) : closeNew(input.current))}
        />
      </div>
      {newName !== null ? (
        <div className="folder-new" role="group" aria-label={`New folder in ${dir}`}>
          <div className="row">
            <Icon icon={Folder} size={ICON.md} />
            <input
              className="input mono grow"
              aria-label="New folder name"
              aria-describedby={`${listId}-new-hint`}
              aria-invalid={newProblem || newError ? true : undefined}
              placeholder="new-folder"
              value={newName}
              onChange={(e) => (setNewName(e.target.value), setNewError(null))}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void makeFolder();
                } else if (e.key === "Escape") {
                  // Close the field, not the browser or the dialog.
                  e.preventDefault();
                  e.stopPropagation();
                  closeNew(newButton.current);
                }
              }}
              autoFocus
              spellCheck={false}
              autoComplete="off"
              disabled={making}
            />
            <button type="button" className="btn" onClick={makeFolder} disabled={!newName || !!newProblem || making}>
              {making ? "Creating…" : "Create"}
            </button>
            <button type="button" className="btn ghost" onClick={() => closeNew(newButton.current)}>
              Cancel
            </button>
          </div>
          <p id={`${listId}-new-hint`} className={newProblem || newError ? "form-error" : "quiet"} role={newError ? "alert" : undefined}>
            {newError ?? newProblem ?? <>Creates it in {dir === "/" ? "/" : dir.split("/").pop()} on {machineLabel}, then opens it.</>}
          </p>
        </div>
      ) : null}
      <div className="folder-list-wrap">
        {error ? (
          <p className="form-error folder-note" role="alert">
            {error}
          </p>
        ) : rows === null ? (
          <p className="quiet folder-note" role="status">
            Loading folders…
          </p>
        ) : shown.length === 0 ? (
          <p className="quiet folder-note">{filter ? `No folder matches “${filter}”.` : "No folders here."}</p>
        ) : null}
        <ul className="folder-list" id={listId} role="listbox" aria-label="Folders" hidden={!rows || shown.length === 0}>
          {shown.map((r, i) => {
            const repo = repos.has(r.path);
            return (
              <li
                key={r.path}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === cur}
                className={`folder-row ${i === cur ? "active" : ""} ${repo ? "repo" : ""}`.trim()}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(r)}
              >
                <Icon icon={repo ? FolderGit2 : Folder} size={ICON.md} />
                <span className="grow ellipsis mono">{r.name}</span>
                {repo ? <span className="tag ok">git</span> : null}
                {repo && pickRepos ? (
                  <IconButton
                    icon={ChevronRight}
                    label={`Open ${r.name}`}
                    tabIndex={-1}
                    onClick={(e) => {
                      e.stopPropagation();
                      open(r.path);
                    }}
                  />
                ) : (
                  <span className="folder-caret" aria-hidden="true">
                    <Icon icon={ChevronRight} size={ICON.sm} />
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      <div className="folder-foot">
        <span className="grow quiet ellipsis">
          {hereIsRepo ? (
            <>
              <span className="tag ok">git</span> This folder is a git repository
            </>
          ) : pickRepos ? (
            "Repositories are marked git; click one to choose it."
          ) : (
            "Open a folder, then use it."
          )}
        </span>
        <button type="button" className="btn" onClick={() => onPick(dir)}>
          Use this folder
        </button>
      </div>
    </div>
  );
}
