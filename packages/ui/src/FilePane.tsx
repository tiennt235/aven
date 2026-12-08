import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent, type MouseEvent } from "react";
import { ArrowUpIcon, ChevronIcon, FileIcon, FolderIcon, PencilIcon } from "./icons.js";
import { TransferState, type DirListing, type FileEntry } from "@aven/protocol";
import { describeError, isUnimplemented } from "./errors.js";
import { acceptsDrag, downloadEntry, dropOsFiles, getDragPayload, setDragPayload, transferInto, type FileEnv } from "./fileEnv.js";
import { useStore } from "./useStore.js";
import { baseName, crumbs, formatSize, formatTime, isDir, joinPath, parentPath, sortEntries } from "./files.js";

type Expanded = Record<string, FileEntry[] | "loading" | { error: string }>;

/**
 * One directory browser on one machine: path bar, a tree of entries
 * (folders first), live refresh of the open directory, file actions, and
 * drop target for transfers and OS files.
 */
export function FilePane({
  env,
  machine,
  path,
  openPath,
  onNavigate,
  onMachine,
  onOpen,
  onSplit,
  onClosePane,
}: {
  env: FileEnv;
  machine: string;
  path: string;
  /** The file open in the viewer, highlighted when listed. */
  openPath: string | null;
  onNavigate: (path: string) => void;
  onMachine: (machineId: string) => void;
  onOpen: (e: FileEntry) => void;
  onSplit?: (() => void) | undefined;
  onClosePane?: (() => void) | undefined;
}) {
  const client = env.client(machine);
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [expanded, setExpanded] = useState<Expanded>({});
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(path);
  const [creating, setCreating] = useState<{ kind: "file" | "dir"; dir: string } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<FileEntry | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; entry: FileEntry } | null>(null);
  /** transfer: the note follows that transfer until it ends. */
  const [note, setNote] = useState<{ text: string; bad?: boolean; transfer?: { id: string; name: string } } | null>(null);
  const [uploads, setUploads] = useState<Record<string, { done: number; total: number }>>({});
  const [dropDir, setDropDir] = useState<string | null>(null);
  const [watchNote, setWatchNote] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  // The parent recreates these each render; the load effects must not re-run for that.
  const latest = useRef({ env, onNavigate });
  latest.current = { env, onNavigate };

  const report = (e: unknown) => setNote({ text: describeError(e), bad: true });

  const list = useCallback(
    async (dir: string) => {
      if (!client) throw new Error(`${latest.current.env.label(machine)} is not connected`);
      const l = await client.listDir({ path: dir, showHidden: hidden });
      return { ...l, entries: sortEntries(l.entries) };
    },
    [client, hidden, machine],
  );

  /** Lists the open directory and every expanded folder again. */
  const reload = useCallback(async () => {
    try {
      const l = await list(path);
      setListing(l);
      setError(null);
      if (l.path !== path) latest.current.onNavigate(l.path); // "~" and relative bits resolved by the daemon
      const open = Object.keys(expandedRef.current).filter((d) => d.startsWith(l.path + "/"));
      const fresh: Expanded = {};
      await Promise.all(
        open.map(async (d) => {
          try {
            fresh[d] = (await list(d)).entries;
          } catch {
            // Gone since: collapse it.
          }
        }),
      );
      setExpanded(fresh);
    } catch (e) {
      setListing(null);
      setError(describeError(e));
    }
  }, [list, path]);

  useEffect(() => {
    setDraft(path);
    setEditing(false);
    void reload();
  }, [reload, path]);

  // Live refresh: watch the open directory; bursts of changes cause one re-list.
  const dir = listing?.path;
  useEffect(() => {
    if (!client || !dir) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sub = client.watchPath({ path: dir, recursive: false }, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void reload(), 120);
    });
    sub.done.then(
      () => setWatchNote(null),
      (e: unknown) => setWatchNote(isUnimplemented(e) ? "Live refresh not available on this daemon." : null),
    );
    return () => {
      if (timer) clearTimeout(timer);
      sub.cancel();
    };
  }, [client, dir, reload]);

  // Context menu closes on outside click or Escape.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("click", close);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", key);
    };
  }, [menu]);

  const toggle = async (e: FileEntry) => {
    if (expanded[e.path]) {
      setExpanded(({ [e.path]: _, ...rest }) => rest);
      return;
    }
    setExpanded((x) => ({ ...x, [e.path]: "loading" }));
    try {
      const l = await list(e.path);
      setExpanded((x) => ({ ...x, [e.path]: l.entries }));
    } catch (err) {
      setExpanded((x) => ({ ...x, [e.path]: { error: describeError(err) } }));
    }
  };

  // A copy into this pane: replace "Copying…" when it ends, and show the new entry.
  const hostState = useStore(env.host);
  const watched = note?.transfer ? hostState.transfers.get(note.transfer.id) : undefined;
  useEffect(() => {
    if (!note?.transfer || !watched) return;
    const { name } = note.transfer;
    const to = env.label(machine);
    if (watched.state === TransferState.DONE) {
      setNote({ text: `Copied ${name} to ${to}` });
      void reload();
    } else if (watched.state === TransferState.FAILED) {
      setNote({ text: `Copying ${name} to ${to} failed${watched.error ? `: ${watched.error}` : ""}`, bad: true });
    } else if (watched.state === TransferState.CANCELLED) {
      setNote({ text: `Copying ${name} to ${to} was cancelled` });
    }
  }, [note, watched, env, machine, reload]);

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setNote(null);
    try {
      await fn();
      if (done) setNote({ text: done });
      await reload();
    } catch (e) {
      report(e);
    }
  };

  const create = (name: string) =>
    act(async () => {
      if (!client || !creating) return;
      const target = joinPath(creating.dir, name);
      if (creating.kind === "dir") {
        await client.makeDir(target, false);
      } else {
        // writeFile would overwrite: refuse an existing name first.
        const exists = await client.statPath(target).then(
          () => true,
          () => false,
        );
        if (exists) throw new Error(`${name} already exists`);
        await client.writeFile({ path: target, data: new Uint8Array(), truncate: true });
      }
      setCreating(null);
    });

  /** New file or folder inside a listed folder: expand it to show the name input. */
  const createIn = (kind: "file" | "dir", e: FileEntry) => {
    setCreating({ kind, dir: e.path });
    if (!expanded[e.path]) void toggle(e);
  };

  const rename = (e: FileEntry, name: string) =>
    act(async () => {
      setRenaming(null);
      if (!client || !name || name === e.name) return;
      await client.renamePath({ from: e.path, to: joinPath(parentPath(e.path), name) });
    });

  const remove = (e: FileEntry) =>
    act(async () => {
      setConfirmDelete(null);
      await client?.deletePath(e.path, isDir(e));
    }, `Deleted ${e.name}`);

  const copyPath = async (e: FileEntry) => {
    try {
      await navigator.clipboard.writeText(e.path);
      setNote({ text: "Path copied" });
    } catch {
      setNote({ text: e.path });
    }
  };

  // --- drag and drop ---

  const onDragOver = (ev: DragEvent, target: string) => {
    if (!acceptsDrag(ev.dataTransfer)) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer.dropEffect = "copy";
    setDropDir(target);
  };
  const onDrop = async (ev: DragEvent, target: string) => {
    if (!acceptsDrag(ev.dataTransfer)) return;
    ev.preventDefault();
    ev.stopPropagation();
    setDropDir(null);
    const p = getDragPayload(ev.dataTransfer);
    const files = [...ev.dataTransfer.files];
    setNote(null);
    try {
      if (p) {
        const t = await transferInto(env, p, machine, target);
        if (t) setNote({ text: `Copying ${p.name} to ${env.label(machine)}`, transfer: { id: t.id, name: p.name } });
      } else if (files.length > 0) {
        await dropOsFiles(env, files, machine, target, (name, done, total) =>
          setUploads((u) => {
            const { [name]: _, ...rest } = u;
            return done >= total && total > 0 ? rest : { ...rest, [name]: { done, total } };
          }),
        );
        if (!env.hostPathForFile) await reload();
      }
    } catch (e) {
      setUploads({});
      report(e);
    }
  };

  const row = (e: FileEntry, depth: number) => {
    const folder = isDir(e);
    const ex = expanded[e.path];
    return (
      <li key={e.path}>
        <div
          className={`file-row ${openPath === e.path ? "open" : ""} ${dropDir === e.path ? "drop" : ""}`}
          role="row"
          aria-label={e.name}
          draggable
          onDragStart={(ev) => setDragPayload(ev.dataTransfer, { machine, path: e.path, name: e.name, dir: folder })}
          onDragOver={folder ? (ev) => onDragOver(ev, e.path) : undefined}
          onDragLeave={folder ? () => setDropDir(null) : undefined}
          onDrop={folder ? (ev) => void onDrop(ev, e.path) : undefined}
          onContextMenu={(ev: MouseEvent) => {
            ev.preventDefault();
            const box = root.current!.getBoundingClientRect();
            setMenu({ x: ev.clientX - box.left, y: ev.clientY - box.top, entry: e });
          }}
        >
          <span className="file-name" style={{ paddingLeft: depth * 14 }}>
            {folder ? (
              <button type="button" className="caret-btn" aria-label={`${ex ? "Collapse" : "Expand"} ${e.name}`} onClick={() => void toggle(e)}>
                <span className={`caret ${ex ? "open" : ""}`}>
                  <ChevronIcon />
                </span>
              </button>
            ) : (
              <span className="caret-btn" aria-hidden />
            )}
            <span className={`file-icon ${folder ? "dir" : ""}`} aria-hidden>
              {folder ? <FolderIcon /> : <FileIcon />}
            </span>
            {renaming === e.path ? (
              <InlineName initial={e.name} label={`New name for ${e.name}`} onDone={(n) => void rename(e, n)} onCancel={() => setRenaming(null)} />
            ) : (
              <button type="button" className="file-link ellipsis" onClick={() => (folder ? onNavigate(e.path) : onOpen(e))} title={e.linkTarget ? `→ ${e.linkTarget}` : e.path}>
                {e.name}
                {e.linkTarget ? <span className="muted"> → {e.linkTarget}</span> : null}
              </button>
            )}
          </span>
          <span className="file-size">{folder ? "" : formatSize(e.size)}</span>
          <span className="file-time">{e.mtimeUnixMs ? formatTime(e.mtimeUnixMs) : ""}</span>
        </div>
        {folder && ex ? (
          ex === "loading" ? (
            <p className="quiet indent-row" style={{ paddingLeft: (depth + 1) * 14 + 28 }}>Loading…</p>
          ) : Array.isArray(ex) ? (
            <ul className="file-list">
              {creating?.dir === e.path ? <CreateRow kind={creating.kind} depth={depth + 1} onDone={create} onCancel={() => setCreating(null)} /> : null}
              {ex.map((c) => row(c, depth + 1))}
              {ex.length === 0 && creating?.dir !== e.path ? (
                <li className="quiet indent-row" style={{ paddingLeft: (depth + 1) * 14 + 28 }}>Empty</li>
              ) : null}
            </ul>
          ) : (
            <p className="form-error indent-row" style={{ paddingLeft: (depth + 1) * 14 + 28 }}>{ex.error}</p>
          )
        ) : null}
      </li>
    );
  };

  const here = listing?.path ?? path;
  const others = env.machines;

  return (
    <section className="file-pane" ref={root} aria-label={`Files on ${env.label(machine)}`}>
      <div className="file-toolbar">
        <select className="machine-select" aria-label="Machine" value={machine} onChange={(e) => onMachine(e.target.value)}>
          {others.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <button type="button" className="icon-btn" title="Up" aria-label="Up" onClick={() => onNavigate(parentPath(here))} disabled={here === "/"}>
          <ArrowUpIcon />
        </button>
        <button type="button" className="icon-btn" title="Refresh" aria-label="Refresh" onClick={() => void reload()}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" strokeLinecap="round" />
            <path d="M12.5 1.5v3h-3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <span className="grow" />
        <button type="button" className="btn ghost small-btn" disabled={!listing} onClick={() => setCreating({ kind: "file", dir: here })}>
          New file
        </button>
        <button type="button" className="btn ghost small-btn" disabled={!listing} onClick={() => setCreating({ kind: "dir", dir: here })}>
          New folder
        </button>
        <label className="check small" title="Show hidden files">
          <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} />
          Hidden
        </label>
        {onSplit ? (
          <button type="button" className="icon-btn" title="Split" aria-label="Open a second pane" onClick={onSplit}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
              <path d="M8 2.5v11" />
            </svg>
          </button>
        ) : null}
        {onClosePane ? (
          <button type="button" className="icon-btn" title="Close pane" aria-label="Close pane" onClick={onClosePane}>
            ×
          </button>
        ) : null}
      </div>

      {editing ? (
        <form
          className="path-bar"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            setEditing(false);
            if (draft.trim()) onNavigate(draft.trim());
          }}
        >
          <input
            className="input mono"
            aria-label="Path"
            value={draft}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && (setEditing(false), setDraft(here))}
            onBlur={() => setEditing(false)}
          />
        </form>
      ) : (
        <nav className="path-bar crumbs" aria-label="Path" onDoubleClick={() => setEditing(true)}>
          {crumbs(here).map(([name, p], i) => (
            <span key={p} className="crumb">
              {i > 1 ? <span className="sep">/</span> : null}
              <button
                type="button"
                className={`crumb-btn ${dropDir === p ? "drop" : ""}`}
                onClick={() => onNavigate(p)}
                onDragOver={(ev) => onDragOver(ev, p)}
                onDragLeave={() => setDropDir(null)}
                onDrop={(ev) => void onDrop(ev, p)}
              >
                {name}
              </button>
            </span>
          ))}
          <button type="button" className="icon-btn edit-path" title="Edit path" aria-label="Edit path" onClick={() => setEditing(true)}>
            <PencilIcon />
          </button>
        </nav>
      )}

      {confirmDelete ? (
        <div className="confirm slim" role="alertdialog" aria-label="Confirm delete">
          <span>
            Delete <code>{confirmDelete.name}</code>
            {isDir(confirmDelete) ? " and everything in it" : ""}?
          </span>
          <button type="button" className="btn danger small-btn" onClick={() => void remove(confirmDelete)}>
            Delete
          </button>
          <button type="button" className="btn ghost small-btn" onClick={() => setConfirmDelete(null)}>
            Cancel
          </button>
        </div>
      ) : null}

      <div
        className={`file-body ${dropDir === here ? "drop" : ""}`}
        onDragOver={(ev) => onDragOver(ev, here)}
        onDragLeave={(ev) => ev.currentTarget === ev.target && setDropDir(null)}
        onDrop={(ev) => void onDrop(ev, here)}
      >
        {!client ? <p className="quiet pad">{env.label(machine)} is not connected.</p> : null}
        {error ? <p className="quiet pad">{error}</p> : null}
        {listing ? (
          <>
            <div className="file-head" aria-hidden>
              <span>Name</span>
              <span className="file-size">Size</span>
              <span className="file-time">Modified</span>
            </div>
            <ul className="file-list" role="list" aria-label={`Entries of ${baseName(here)}`}>
              {creating?.dir === here ? <CreateRow kind={creating.kind} depth={0} onDone={create} onCancel={() => setCreating(null)} /> : null}
              {listing.entries.map((e) => row(e, 0))}
            </ul>
            {listing.entries.length === 0 && !creating ? <p className="quiet pad">Empty folder. Drop files here to copy them in.</p> : null}
            {listing.truncated ? <p className="quiet pad">Showing the first {listing.entries.length} entries.</p> : null}
          </>
        ) : null}
      </div>

      <footer className="file-status">
        {Object.entries(uploads).map(([name, u]) => (
          <span key={name} className="upload">
            Uploading {name} <progress max={u.total || 1} value={u.done} /> {formatSize(u.done)} / {formatSize(u.total)}
          </span>
        ))}
        {note ? <span className={note.bad ? "form-error" : "quiet"} role={note.bad ? "alert" : undefined}>{note.text}</span> : null}
        {watchNote ? <span className="quiet">{watchNote}</span> : null}
      </footer>

      {menu ? (
        <div className="menu context-menu" role="menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
          {(() => {
            const e = menu.entry;
            const folder = isDir(e);
            const item = (label: string, fn: () => void, danger = false) => (
              <button
                type="button"
                role="menuitem"
                className={`menu-item ${danger ? "danger" : ""}`}
                onClick={() => {
                  setMenu(null);
                  fn();
                }}
              >
                {label}
              </button>
            );
            return (
              <>
                {item(folder ? "Open folder" : "Open", () => (folder ? onNavigate(e.path) : onOpen(e)))}
                {folder ? item("New file here", () => createIn("file", e)) : null}
                {folder ? item("New folder here", () => createIn("dir", e)) : null}
                {item("Rename", () => setRenaming(e.path))}
                {item("Copy path", () => void copyPath(e))}
                {!folder ? item("Download", () => void downloadEntry(env, machine, e).then((t) => setNote({ text: t }), report)) : null}
                {item("Delete…", () => setConfirmDelete(e), true)}
              </>
            );
          })()}
        </div>
      ) : null}
    </section>
  );
}

function CreateRow({ kind, depth, onDone, onCancel }: { kind: "file" | "dir"; depth: number; onDone: (name: string) => void; onCancel: () => void }) {
  return (
    <li className="file-row creating" style={{ paddingLeft: depth * 14 + 28 }}>
      <span className={`file-icon ${kind === "dir" ? "dir" : ""}`} aria-hidden>
        {kind === "dir" ? <FolderIcon /> : <FileIcon />}
      </span>
      <InlineName initial="" label={kind === "dir" ? "New folder name" : "New file name"} onDone={onDone} onCancel={onCancel} />
    </li>
  );
}

function InlineName({ initial, label, onDone, onCancel }: { initial: string; label: string; onDone: (name: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(initial);
  return (
    <form
      className="inline-name"
      onSubmit={(e) => {
        e.preventDefault();
        const name = v.trim();
        if (name && !name.includes("/")) onDone(name);
      }}
    >
      <input
        className="input mono"
        aria-label={label}
        value={v}
        autoFocus
        onFocus={(e) => {
          // Select the name without its extension, like file managers do.
          const dot = initial.lastIndexOf(".");
          e.target.setSelectionRange(0, dot > 0 ? dot : initial.length);
        }}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && onCancel()}
      />
    </form>
  );
}
