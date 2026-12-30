import { Code, Download, Eye, FolderOpen, Pencil, Save, SquareArrowOutUpRight, X } from "lucide-react";
import { ICON } from "./icons.js";
import { isMac } from "./nav.js";
import { formatKeys } from "./shortcuts.js";
import { ErrorState, LoadingState } from "./primitives/States.js";
import { IconButton } from "./primitives/IconButton.js";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { FileEntry } from "@aven/protocol";
import { describeError } from "./errors.js";
import type { CodeEditorProps } from "./editor/types.js";
import { downloadEntry, type FileEnv } from "./fileEnv.js";
import { baseName, formatSize, isConflict, languageFor, looksBinary, MAX_VIEW_BYTES, readHead, readWhole, writeWhole } from "./files.js";
import { fileType, isProgram, previewOf, sizeLimit, typeByName, type FileType } from "./preview/kind.js";
import { FileNotice } from "./preview/FileNotice.js";
import { ImageView, useBlobUrl } from "./preview/ImageView.js";
import { MediaPlayer } from "./preview/MediaPlayer.js";
import { TableView } from "./preview/TableView.js";
import { locate } from "./fileLinks/paths.js";
import type { Reveal } from "./fileTabs.js";
import { onDocLinkClick } from "./preview/links.js";

// Monaco, the markdown renderer, pdf.js, mammoth, SheetJS and the pptx
// reader load on first use, each outside the main bundle.
const CodeEditor = lazy(() => import("./editor/CodeEditor.js"));
const PdfView = lazy(() => import("./preview/PdfView.js"));
const DocxView = lazy(() => import("./preview/DocxView.js"));
const SheetView = lazy(() => import("./preview/SheetView.js"));
const SlidesView = lazy(() => import("./preview/SlidesView.js"));

/** Why a file shows a notice instead of its content. */
type NoticeReason = "binary" | "large" | "broken" | "locked";

type Content =
  | { kind: "loading"; done: number; total: number }
  | { kind: "error"; message: string }
  | { kind: "text"; type: FileType }
  /** Drawn from its bytes: image, pdf, audio, video, docx, sheet, slides. */
  | { kind: "bytes"; type: FileType; data: Uint8Array }
  | { kind: "notice"; type: FileType | null; reason: NoticeReason; message?: string; limit?: number };

/** Encrypted OOXML files are OLE compound files, not zips. */
const isCompound = (d: Uint8Array) => d[0] === 0xd0 && d[1] === 0xcf && d[2] === 0x11 && d[3] === 0xe0;

/** What a file tab needs from its viewer: save before closing. */
export interface FileControl {
  /** Saves unsaved edits; false when the save failed or conflicted. */
  save(): Promise<boolean>;
}

/**
 * One file, shown by its type (preview/kind.ts: the extension, then the
 * first bytes): text in Monaco with save and conflict handling, with a
 * rendered preview for markdown, SVG (as an image) and CSV/TSV (as a
 * table), and Preview for HTML, whose page shows in the browser; images, PDF, audio and video; Word, spreadsheets and a slide
 * outline; otherwise a notice with the type, size and Download (and, on
 * the desktop for a host file, Open with the system app and Show in
 * folder). Mount with key={machine + path}.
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
  onPreview,
  onSaved,
}: {
  env: FileEnv;
  machine: string;
  path: string;
  /** The header's ×; a file tab closes from its tab instead. */
  onClose?: (() => void) | undefined;
  /** Unsaved edits appear or go. */
  onDirty?: ((dirty: boolean) => void) | undefined;
  reveal?: Reveal | undefined;
  autoFocus?: boolean | undefined;
  control?: ((c: FileControl | null) => void) | undefined;
  /** An HTML file: shows the page in the browser (Preview). */
  onPreview?: (() => void) | undefined;
  /** The file was written. */
  onSaved?: (() => void) | undefined;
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
  // Markdown, SVG and CSV/TSV open rendered; Edit (Source) switches to the editor.
  const previewKind = previewOf(path);
  // A link to a line opens the editor: the rendered view has no lines.
  const atLine = Boolean(reveal?.link && (reveal.line || reveal.link.find));
  const [preview, setPreview] = useState(() => previewKind !== null && !atLine);
  const [html, setHtml] = useState<string | null>(null);
  const savingRef = useRef(false);
  const dirty = content.kind === "text" && text !== saved;

  const load = useCallback(async () => {
    if (!client) return setContent({ kind: "error", message: `${env.label(machine)} is not connected.` });
    setContent({ kind: "loading", done: 0, total: 0 });
    try {
      const e = await client.statPath(path);
      setEntry(e);
      const size = Number(e.size);
      const progress = (done: number, total: number) => setContent({ kind: "loading", done, total });
      // A name that says text (or nothing) is checked against its first bytes; others are trusted.
      const named = typeByName(path);
      let type = named;
      if (!type || type.view === "text") {
        const head = size > 0 ? await readHead(client, path) : new Uint8Array();
        type = named ?? fileType(path, head);
        if (type.view === "text" && looksBinary(head, head.length < size)) type = fileType("", head);
      }
      if (type.view === "binary") return setContent({ kind: "notice", type, reason: "binary" });
      const limit = sizeLimit(type);
      if (size > limit) return setContent({ kind: "notice", type, reason: "large", limit });
      const data = await readWhole(client, path, progress, limit);
      mtime.current = e.mtimeUnixMs;
      if (type.view !== "text") {
        if ((type.view === "docx" || type.view === "slides") && isCompound(data)) {
          return setContent({ kind: "notice", type, reason: "locked", message: `This ${type.view === "docx" ? "document" : "presentation"} is password-protected; it does not open here.` });
        }
        return setContent({ kind: "bytes", type, data });
      }
      if (looksBinary(data)) return setContent({ kind: "notice", type: fileType("", data), reason: "binary" });
      const t = new TextDecoder().decode(data);
      setText(t);
      setSaved(t);
      setConflict(false);
      setContent({ kind: "text", type });
    } catch (e) {
      setContent({ kind: "error", message: describeError(e) });
    }
    // env is only used for its label.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, path, machine]);

  useEffect(() => {
    void load();
  }, [load]);

  // A file link clicked again while the file is open: at a line, the editor; changed on disk since (the agent
  // edited it), read again, unless there are edits here.
  const shownSeq = useRef(reveal?.seq);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!reveal?.link || shownSeq.current === reveal.seq) return;
    shownSeq.current = reveal.seq;
    if (atLine) setPreview(false);
    if (!client || dirtyRef.current) return;
    client.statPath(path).then(
      (e) => e.mtimeUnixMs !== mtime.current && !dirtyRef.current && void load(),
      () => undefined, // Gone or not connected: what is open stays.
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.seq]);
  const editorReveal = useMemo((): CodeEditorProps["reveal"] => {
    if (!reveal?.link) return reveal;
    const at = reveal.line ? { line: reveal.line, endLine: reveal.link.endLine } : content.kind === "text" && reveal.link.find ? locate(text, reveal.link.find) : null;
    return at ? { line: at.line, column: reveal.column, length: 0, seq: reveal.seq, markTo: at.endLine || at.line } : undefined;
    // Placed once per request, in the text as loaded: typing does not move it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.seq, content]);

  /** The file's bytes drawn in the browser failed (an image that does not decode, a codec it lacks). */
  const broken = useCallback((message: string, locked = false) => {
    setContent((c) => (c.kind === "bytes" ? { kind: "notice", type: c.type, reason: locked ? "locked" : "broken", message } : c));
  }, []);

  const savedCb = useRef(onSaved);
  savedCb.current = onSaved;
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
        savedCb.current?.();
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
    if (!preview || previewKind !== "markdown") return;
    let live = true;
    void import("./editor/markdown.js").then((m) => live && setHtml(m.renderMarkdown(text)));
    return () => {
      live = false;
    };
  }, [preview, previewKind, text]);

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

  // The desktop opens and shows host files with the system; never a program (opening it would run it).
  const type = content.kind === "text" || content.kind === "bytes" ? content.type : content.kind === "notice" ? content.type : null;
  const hostFiles = machine === "" ? env.hostFiles : undefined;
  const canOpen = Boolean(hostFiles && entry && !(type && isProgram(path, type)));
  const openSystem = () => {
    if (!hostFiles) return;
    setNote(null);
    hostFiles.open(path).then(
      (err) => setNote(err ? { text: err, bad: true } : { text: `Opened ${baseName(path)}` }),
      (e: unknown) => setNote({ text: describeError(e), bad: true }),
    );
  };
  const openLink = env.openLink ?? ((u: string) => void window.open(u, "_blank", "noopener,noreferrer"));
  const svgUrl = useBlobUrl(content.kind === "text" && previewKind === "svg" && preview ? text : null, "image/svg+xml");
  const blobUrl = useBlobUrl(content.kind === "bytes" && ["image", "audio", "video"].includes(content.type.view) ? content.data : null, content.kind === "bytes" ? content.type.mime : "");
  const name = baseName(path);
  const size = entry?.size;

  const systemButtons = (labels: boolean) =>
    hostFiles && entry ? (
      labels ? (
        <>
          {canOpen ? (
            <button type="button" className="btn" onClick={openSystem}>
              Open with system app
            </button>
          ) : null}
          <button type="button" className="btn" onClick={() => hostFiles.reveal(path)}>
            {revealLabel()}
          </button>
        </>
      ) : (
        <>
          {canOpen ? <IconButton icon={SquareArrowOutUpRight} label="Open with system app" onClick={openSystem} /> : null}
          <IconButton icon={FolderOpen} label={revealLabel()} onClick={() => hostFiles.reveal(path)} />
        </>
      )
    ) : null;

  return (
    <section className="file-viewer" aria-label={`File ${name}`} onKeyDown={onKeyDown}>
      <header className="viewer-head">
        <span className="viewer-name mono">{name}</span>
        {dirty ? <span className="dirty-dot" title="Unsaved changes" aria-label="unsaved changes" /> : null}
        <span className="viewer-path mono muted ellipsis" title={path}>
          {env.label(machine)}:{path}
        </span>
        <span className="grow" />
        {note ? <span className={note.bad ? "form-error" : "quiet"} role={note.bad ? "alert" : "status"}>{note.text}</span> : null}
        {content.kind === "text" && previewKind === "markdown" ? (
          // Names what a click does: Edit from the rendered view, Preview from the editor.
          <IconButton icon={preview ? Pencil : Eye} iconSize={ICON.md} label={preview ? "Edit" : "Preview"} onClick={() => setPreview((v) => !v)} />
        ) : null}
        {content.kind === "text" && onPreview ? (
          <IconButton
            icon={Eye}
            iconSize={ICON.md}
            label="Preview"
            description="Shows the saved page in the browser"
            onClick={() => {
              if (dirty) setNote({ text: "Preview shows the saved file" });
              onPreview();
            }}
          />
        ) : null}
        {content.kind === "text" && (previewKind === "svg" || previewKind === "table") ? (
          <IconButton icon={preview ? Code : Eye} iconSize={ICON.md} label={preview ? "Source" : "Preview"} onClick={() => setPreview((v) => !v)} />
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
        {content.kind === "bytes" ? systemButtons(false) : null}
        {entry && content.kind !== "loading" ? <IconButton icon={Download} label="Download" onClick={download} /> : null}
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

      {content.kind === "bytes" && (content.type.macros || content.type.view === "slides") ? (
        <p className="viewer-note">
          {[content.type.view === "slides" ? "Outline only: slide layout, themes and animations are not drawn." : "", content.type.macros ? "Contains macros; they don't run here." : ""].filter(Boolean).join(" ")}
        </p>
      ) : null}

      <div className="viewer-body">
        {content.kind === "loading" ? (
          <LoadingState className="pad" label={`Loading…${content.total > 0 ? ` ${formatSize(content.done)} / ${formatSize(content.total)}` : ""}`} />
        ) : null}
        {content.kind === "error" ? <ErrorState className="pad" message={content.message} onRetry={() => void load()} /> : null}
        {content.kind === "notice" ? (
          <FileNotice name={name} type={content.type} size={size ?? null} locked={content.reason === "locked"} message={noticeText(content)}>
            <button type="button" className="btn" onClick={download}>
              Download
            </button>
            {systemButtons(true)}
          </FileNotice>
        ) : null}
        {content.kind === "bytes" ? (
          <Suspense fallback={<LoadingState className="pad" label="Loading viewer…" />}>
            {content.type.view === "image" && blobUrl ? (
              <ImageView url={blobUrl} name={name} size={size} onError={() => broken("This image could not be decoded here.")} />
            ) : null}
            {(content.type.view === "audio" || content.type.view === "video") && blobUrl ? (
              <MediaPlayer
                url={blobUrl}
                kind={content.type.view}
                name={name}
                label={content.type.label}
                size={size}
                onError={() => broken(`This ${content.type.view} cannot be played here (its format or codec is not supported).`)}
              />
            ) : null}
            {content.type.view === "pdf" ? <PdfView data={content.data} name={name} size={size} onError={broken} /> : null}
            {content.type.view === "docx" ? <DocxView data={content.data} name={name} openLink={openLink} onError={broken} /> : null}
            {content.type.view === "sheet" ? <SheetView data={content.data} name={name} onError={broken} /> : null}
            {content.type.view === "slides" ? <SlidesView data={content.data} name={name} onError={broken} /> : null}
          </Suspense>
        ) : null}
        {content.kind === "text" && preview && previewKind === "markdown" ? (
          // Sanitized by DOMPurify in renderMarkdown.
          <article className="markdown" onClick={(e) => onDocLinkClick(e, openLink)} dangerouslySetInnerHTML={{ __html: html ?? "" }} />
        ) : null}
        {content.kind === "text" && preview && previewKind === "svg" && svgUrl ? <ImageView url={svgUrl} name={name} size={size} /> : null}
        {content.kind === "text" && preview && previewKind === "table" ? <TableView text={text} tsv={path.toLowerCase().endsWith(".tsv")} name={name} /> : null}
        {content.kind === "text" && !preview ? (
          <Suspense fallback={<LoadingState className="pad" label="Loading editor…" />}>
            <CodeEditor key={path} path={path} value={text} language={languageFor(path)} onChange={setText} onSave={() => void save()} reveal={editorReveal} autoFocus={autoFocus} />
          </Suspense>
        ) : null}
      </div>
    </section>
  );
}

/** Finder, Explorer or the file manager, by platform. */
export function revealLabel(): string {
  if (isMac()) return "Show in Finder";
  if (typeof navigator !== "undefined" && /Win/i.test(navigator.platform)) return "Show in Explorer";
  return "Show in folder";
}

function noticeText(c: { reason: NoticeReason; message?: string | undefined; limit?: number | undefined }): string | undefined {
  if (c.message) return c.message;
  if (c.reason === "large") return `Too large to open here (the limit for this type is ${formatSize(c.limit ?? MAX_VIEW_BYTES)}).`;
  if (c.reason === "binary") return "No preview for this type.";
  return undefined;
}
