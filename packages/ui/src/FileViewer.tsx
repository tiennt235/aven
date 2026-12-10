import { Download, Eye, Pencil, Save, X } from "lucide-react";
import { ICON } from "./icons.js";
import { isMac } from "./nav.js";
import { formatKeys } from "./shortcuts.js";
import { ErrorState, LoadingState } from "./primitives/States.js";
import { IconButton } from "./primitives/IconButton.js";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { FileEntry } from "@aven/protocol";
import { describeError } from "./errors.js";
import type { CodeEditorProps } from "./editor/types.js";
import { downloadEntry, type FileEnv } from "./fileEnv.js";
import { baseName, formatSize, imageMime, isConflict, isMarkdown, languageFor, looksBinary, MAX_VIEW_BYTES, readWhole, writeWhole } from "./files.js";

// Monaco and the markdown renderer load on first use, outside the main bundle.
const CodeEditor = lazy(() => import("./editor/CodeEditor.js"));

type Content =
  | { kind: "loading"; done: number; total: number }
  | { kind: "error"; message: string }
  | { kind: "text" }
  | { kind: "image"; url: string }
  | { kind: "binary" }
  | { kind: "large" };

/** What a file tab needs from its viewer: save before closing. */
export interface FileControl {
  /** Saves unsaved edits; false when the save failed or conflicted. */
  save(): Promise<boolean>;
}

/**
 * One file: text in Monaco with save and conflict handling, markdown
 * preview, image preview, or a notice with Download for binary and large
 * files. Mount with key={machine + path}.
 */
export function FileViewer({
  env,
  machine,
  path,
  onClose,
  onDirty,
  reveal,
  autoFocus,
  control,
}: {
  env: FileEnv;
  machine: string;
  path: string;
  /** The header's ×; a file tab closes from its tab instead. */
  onClose?: (() => void) | undefined;
  /** Unsaved edits appear or go. */
  onDirty?: ((dirty: boolean) => void) | undefined;
  reveal?: CodeEditorProps["reveal"];
  autoFocus?: boolean | undefined;
  control?: ((c: FileControl | null) => void) | undefined;
}) {
  const client = env.client(machine);
  const [entry, setEntry] = useState<FileEntry | null>(null);
  const [content, setContent] = useState<Content>({ kind: "loading", done: 0, total: 0 });
  const [text, setText] = useState("");
  const [saved, setSaved] = useState("");
  /** mtime of the version on disk the editor is based on; sent with saves. */
  const mtime = useRef(0n);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  // Markdown opens rendered; Edit switches to the editor.
  const [preview, setPreview] = useState(() => isMarkdown(path));
  const [html, setHtml] = useState<string | null>(null);
  const savingRef = useRef(false);
  const dirty = content.kind === "text" && text !== saved;

  const load = useCallback(async () => {
    if (!client) return setContent({ kind: "error", message: `${env.label(machine)} is not connected.` });
    setContent({ kind: "loading", done: 0, total: 0 });
    try {
      const e = await client.statPath(path);
      setEntry(e);
      if (Number(e.size) > MAX_VIEW_BYTES) return setContent({ kind: "large" });
      const data = await readWhole(client, path, (done, total) => setContent({ kind: "loading", done, total }));
      mtime.current = e.mtimeUnixMs;
      const mime = imageMime(path);
      if (mime && mime !== "image/svg+xml") {
        return setContent({ kind: "image", url: URL.createObjectURL(new Blob([data as BlobPart], { type: mime })) });
      }
      if (looksBinary(data)) return setContent({ kind: "binary" });
      const t = new TextDecoder().decode(data);
      setText(t);
      setSaved(t);
      setConflict(false);
      setContent({ kind: "text" });
    } catch (e) {
      setContent({ kind: "error", message: describeError(e) });
    }
    // env is only used for its label.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, path, machine]);

  useEffect(() => {
    void load();
  }, [load]);

  // Free image blobs.
  useEffect(() => () => void (content.kind === "image" && URL.revokeObjectURL(content.url)), [content]);

  const save = useCallback(
    async (overwrite = false): Promise<boolean> => {
      if (!client || savingRef.current) return false;
      if (!overwrite && text === saved) return true;
      savingRef.current = true;
      setSaving(true);
      setNote(null);
      try {
        const e = await writeWhole(client, path, new TextEncoder().encode(text), overwrite ? 0n : mtime.current);
        mtime.current = e.mtimeUnixMs;
        setEntry(e);
        setSaved(text);
        setConflict(false);
        setNote({ text: "Saved" });
        return true;
      } catch (e) {
        if (isConflict(e)) setConflict(true);
        else setNote({ text: describeError(e), bad: true });
        return false;
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [client, path, text, saved],
  );

  const dirtyCb = useRef(onDirty);
  dirtyCb.current = onDirty;
  useEffect(() => dirtyCb.current?.(dirty), [dirty]);
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!control) return;
    control({ save: () => saveRef.current() });
    return () => control(null);
  }, [control]);

  // Markdown preview renders lazily, from the current (maybe unsaved) text.
  useEffect(() => {
    if (!preview) return;
    let live = true;
    void import("./editor/markdown.js").then((m) => live && setHtml(m.renderMarkdown(text)));
    return () => {
      live = false;
    };
  }, [preview, text]);

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void save();
    }
  };

  const download = () => {
    if (!entry) return;
    setNote(null);
    downloadEntry(env, machine, entry).then(
      (t) => setNote({ text: t }),
      (e: unknown) => setNote({ text: describeError(e), bad: true }),
    );
  };

  return (
    <section className="file-viewer" aria-label={`File ${baseName(path)}`} onKeyDown={onKeyDown}>
      <header className="viewer-head">
        <span className="viewer-name mono">{baseName(path)}</span>
        {dirty ? <span className="dirty-dot" title="Unsaved changes" aria-label="unsaved changes" /> : null}
        <span className="viewer-path mono muted ellipsis" title={path}>
          {env.label(machine)}:{path}
        </span>
        <span className="grow" />
        {note ? <span className={note.bad ? "form-error" : "quiet"} role={note.bad ? "alert" : "status"}>{note.text}</span> : null}
        {content.kind === "text" && isMarkdown(path) ? (
          // Names what a click does: Edit from the rendered view, Preview from the editor.
          <IconButton icon={preview ? Pencil : Eye} iconSize={ICON.md} label={preview ? "Edit" : "Preview"} onClick={() => setPreview((v) => !v)} />
        ) : null}
        {content.kind === "text" ? (
          <IconButton
            icon={Save}
            label={saving ? "Saving…" : "Save"}
            busy={saving}
            disabled={!dirty}
            shortcut={formatKeys("Mod+S", isMac())}
            aria-keyshortcuts={isMac() ? "Meta+S" : "Control+S"}
            onClick={() => void save()}
          />
        ) : null}
        {entry && content.kind !== "loading" ? (
          <IconButton icon={Download} label="Download" onClick={download} />
        ) : null}
        {onClose ? <IconButton icon={X} label="Close file" onClick={onClose} /> : null}
      </header>

      {conflict ? (
        <div className="conflict-banner" role="alert">
          <span>This file changed on disk since you opened it.</span>
          <button type="button" className="btn small-btn" onClick={() => void load()}>
            Reload (discard my changes)
          </button>
          <button type="button" className="btn danger small-btn" onClick={() => void save(true)}>
            Overwrite
          </button>
        </div>
      ) : null}

      <div className="viewer-body">
        {content.kind === "loading" ? (
          <LoadingState className="pad" label={`Loading…${content.total > 0 ? ` ${formatSize(content.done)} / ${formatSize(content.total)}` : ""}`} />
        ) : null}
        {content.kind === "error" ? <ErrorState className="pad" message={content.message} onRetry={() => void load()} /> : null}
        {content.kind === "large" || content.kind === "binary" ? (
          <div className="viewer-notice">
            <p>
              {content.kind === "large"
                ? `Too large to open here (${formatSize(entry?.size ?? 0)}; the limit is ${formatSize(MAX_VIEW_BYTES)}).`
                : "Binary file: no preview."}
            </p>
            <button type="button" className="btn" onClick={download}>
              Download
            </button>
          </div>
        ) : null}
        {content.kind === "image" ? (
          <div className="image-preview">
            <img src={content.url} alt={baseName(path)} />
            <span className="quiet">{formatSize(entry?.size ?? 0)}</span>
          </div>
        ) : null}
        {content.kind === "text" && preview ? (
          // Sanitized by DOMPurify in renderMarkdown.
          <article className="markdown" dangerouslySetInnerHTML={{ __html: html ?? "" }} />
        ) : null}
        {content.kind === "text" && !preview ? (
          <Suspense fallback={<LoadingState className="pad" label="Loading editor…" />}>
            <CodeEditor key={path} path={path} value={text} language={languageFor(path)} onChange={setText} onSave={() => void save()} reveal={reveal} autoFocus={autoFocus} />
          </Suspense>
        ) : null}
      </div>
    </section>
  );
}
