import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { AppWindow, ArrowUp, BookOpen, Bot, FileText, Folder, GitBranch, Image as ImageIcon, Monitor, Quote, Square, SquareTerminal, TriangleAlert, X } from "lucide-react";
import { CheckIcon, GitPullRequestIcon } from "@primer/octicons-react";
import { Icon, Octicon } from "../icons.js";
import { KindIcon } from "../kinds/kindIcons.js";
import { IconButton } from "../primitives/IconButton.js";
import {
  SECTION_NAMES,
  deleteMention,
  fileAttachment,
  filterMentions,
  insertMention,
  mentionQuery,
  messageRefs,
  reconcile,
  type Attachment,
  type Mention,
  type MentionItem,
  type RefInit,
} from "./mentions.js";
import type { RouteContext } from "./model.js";
import type { SendExtras } from "./store.js";

/** Where the picker's rows come from: the fleet's items now, and the current worktree's files as typed. */
export interface MentionSource {
  items: () => MentionItem[];
  /** The current worktree's files matching query (find_files); absent when there is no current worktree. */
  files?: (query: string, signal: AbortSignal) => Promise<MentionItem[]>;
}

/** A reference's mark: the agent's product mark, else what kind of thing it is. Decorative: the text names it. */
export function RefMark({ kind, agentKind, size = 12 }: { kind: string; agentKind?: string | undefined; size?: number }) {
  if (kind === "agent") return agentKind ? <KindIcon kind={agentKind} size={size} /> : <Icon icon={Bot} size={size} />;
  if (kind === "pr") return <Octicon icon={GitPullRequestIcon} size={size} />;
  if (kind === "check") return <Octicon icon={CheckIcon} size={size} />;
  const icon = { terminal: SquareTerminal, worktree: GitBranch, project: Folder, file: FileText, machine: Monitor, selection: Quote, image: ImageIcon }[kind] ?? AppWindow;
  return <Icon icon={icon} size={size} />;
}

/** A chip for an attached item: mark, label, an optional note (trimmed, failed) and a remove button. */
export function RefChip({ kind, label, note, thumb, title, onRemove }: { kind: string; label: string; note?: string | undefined; thumb?: string | undefined; title?: string | undefined; onRemove?: () => void }) {
  const failed = Boolean(note && /^(could not|not attached)/.test(note));
  return (
    <span className={`asst-chip ${failed ? "bad" : note ? "warn" : ""} ${onRemove ? "" : "static"}`} title={title ?? (note ? `${label}: ${note}` : label)}>
      {thumb ? <img className="asst-chip-thumb" src={thumb} alt="" /> : failed ? <Icon icon={TriangleAlert} size={12} /> : <RefMark kind={kind} />}
      <span className="ellipsis">{label}</span>
      {note ? <span className="asst-chip-note">{failed ? "not attached" : "trimmed"}</span> : null}
      {onRemove ? (
        <button type="button" className="asst-chip-x" aria-label={`Remove ${label}`} onClick={onRemove}>
          <Icon icon={X} size={12} />
        </button>
      ) : null}
    </span>
  );
}

/** The automatic context chip's mark. */
function ContextMark({ mark }: { mark: RouteContext["mark"] }) {
  if (mark.type === "agent") return <KindIcon kind={mark.kind} size={12} />;
  return <Icon icon={mark.type === "worktree" ? GitBranch : mark.type === "knowledge" ? BookOpen : AppWindow} size={12} />;
}

interface Picker {
  start: number;
  query: string;
}

/**
 * The composer: a textarea where "@" opens the mention picker, a picked
 * item becomes "@label" drawn as a chip (Backspace removes it whole), and
 * a row of chips above it for the place (automatic context) and what is
 * attached: a quoted selection, dropped text files, pasted images.
 */
export function Composer({
  inputRef,
  draft,
  running,
  canStop,
  disabled,
  chip,
  onRemoveChip,
  mentions: source,
  onSend,
  onStop,
}: {
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  draft: { text?: string; seq: number; attachments?: Attachment[] };
  running: boolean;
  canStop: boolean;
  disabled: boolean;
  /** The place sent with the message, or null when the user removed it. */
  chip: Pick<RouteContext, "label" | "mark"> | null;
  onRemoveChip: () => void;
  mentions?: MentionSource | undefined;
  onSend: (text: string, extras: SendExtras) => boolean;
  onStop: () => void;
}) {
  const [text, setText] = useState(draft.text ?? "");
  const [marks, setMarks] = useState<Mention[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>(draft.attachments ?? []);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [active, setActive] = useState(0);
  /** The "@" whose picker Escape closed: it stays closed until another "@". */
  const dismissed = useRef<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  const backdrop = useRef<HTMLDivElement>(null);
  const caretTo = useRef<number | null>(null);
  const listId = useId();

  const seen = useRef(draft.seq);
  useEffect(() => {
    if (draft.seq === seen.current) return;
    seen.current = draft.seq;
    if (draft.text !== undefined) {
      setText(draft.text);
      setMarks([]);
    }
    if (draft.attachments?.length) setAttachments((a) => [...a, ...draft.attachments!.filter((x) => !a.some((y) => y.key === x.key))]);
    inputRef.current?.focus({ preventScroll: true });
  }, [draft, inputRef]);

  // Image previews are object URLs: let them go with their chip.
  const urls = useRef(new Set<string>());
  useEffect(() => {
    const now = new Set(attachments.flatMap((a) => (a.image ? [a.image.url] : [])));
    for (const u of urls.current) if (!now.has(u)) URL.revokeObjectURL(u);
    urls.current = now;
  }, [attachments]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  // Put the caret where the last edit wants it, after React wrote the value.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (el && caretTo.current !== null) {
      el.setSelectionRange(caretTo.current, caretTo.current);
      caretTo.current = null;
    }
  });

  const refreshPicker = (value: string, caret: number, ms: readonly Mention[]) => {
    const q = mentionQuery(value, caret, ms);
    if (!q || !source || q.start === dismissed.current) {
      if (!q) dismissed.current = null;
      return setPicker(null);
    }
    // The first row again only when the query changed: a caret event alone keeps the active row.
    if (picker && picker.start === q.start && picker.query === q.query) return;
    setPicker(q);
    setActive(0);
  };

  // Rows: the fleet's items filtered at once; files as they come.
  const all = useMemo(() => (picker && source ? source.items() : []), [picker !== null, source]); // eslint-disable-line react-hooks/exhaustive-deps
  const [files, setFiles] = useState<{ query: string; items: MentionItem[]; busy: boolean }>({ query: "", items: [], busy: false });
  const query = picker?.query ?? null;
  useEffect(() => {
    if (query === null || !source?.files) return;
    const ctl = new AbortController();
    setFiles((f) => ({ ...f, busy: true }));
    const t = setTimeout(() => {
      source.files!(query, ctl.signal).then(
        (items) => !ctl.signal.aborted && setFiles({ query, items, busy: false }),
        () => !ctl.signal.aborted && setFiles({ query, items: [], busy: false }),
      );
    }, 60);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [query, source]);
  const rows = useMemo(() => (picker ? filterMentions([...all, ...(files.query === picker.query ? files.items : [])], picker.query) : []), [all, files, picker]);
  const open = picker !== null && (rows.length > 0 || files.busy);
  const current = rows[Math.min(active, rows.length - 1)];

  const pick = (it: MentionItem) => {
    if (!picker) return;
    const r = insertMention(text, marks, picker, it.ref);
    setText(r.text);
    setMarks(r.mentions);
    setPicker(null);
    caretTo.current = r.caret;
    inputRef.current?.focus({ preventScroll: true });
  };

  const submit = () => {
    const refs = messageRefs(marks, attachments);
    const images = attachments.flatMap((a) => (a.image ? [{ name: a.ref.label, mediaType: a.image.mediaType, data: a.image.data }] : []));
    if (running || disabled || (!text.trim() && refs.length === 0 && images.length === 0)) return;
    if (onSend(text, { references: refs, images })) {
      setText("");
      setMarks([]);
      setAttachments([]);
      setPicker(null);
      setNotice(null);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (open) {
      const n = rows.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (n) setActive((i) => (Math.min(i, n - 1) + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && current) {
        e.preventDefault();
        pick(current);
        return;
      }
      if (e.key === "Escape") {
        // Closes the picker only, not the panel.
        e.preventDefault();
        e.stopPropagation();
        dismissed.current = picker!.start;
        setPicker(null);
        return;
      }
    }
    if ((e.key === "Backspace" || e.key === "Delete") && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const el = e.currentTarget;
      if (el.selectionStart === el.selectionEnd) {
        const r = deleteMention(text, marks, el.selectionStart, e.key);
        if (r) {
          e.preventDefault();
          setText(r.text);
          setMarks(r.mentions);
          caretTo.current = r.caret;
          refreshPicker(r.text, r.caret, r.mentions);
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      submit();
    }
  };

  const addFiles = async (files: File[]) => {
    let images = attachments.filter((a) => a.image).length;
    const added: Attachment[] = [];
    const problems: string[] = [];
    for (const f of files) {
      const r = await fileAttachment(f, images);
      if ("error" in r) problems.push(r.error);
      else {
        if (r.image) images++;
        added.push(r);
      }
    }
    if (added.length) setAttachments((a) => [...a, ...added]);
    setNotice(problems.length ? problems.join(" ") : null);
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files];
    if (files.length === 0) return;
    e.preventDefault();
    void addFiles(files);
  };
  const isFileDrag = (e: DragEvent) => [...e.dataTransfer.types].includes("Files");

  const empty = !text.trim() && attachments.length === 0;
  return (
    <form
      className={`asst-composer ${dropping ? "dropping" : ""}`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onDragOver={(e) => {
        if (!isFileDrag(e) || disabled) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!isFileDrag(e) || disabled) return;
        e.preventDefault();
        setDropping(false);
        void addFiles([...e.dataTransfer.files]);
      }}
    >
      {chip || attachments.length ? (
        <div className="asst-chip-row" aria-label="Sent with your message" role="group">
          {chip ? (
            <span className="asst-chip" title="Where you are: sent with your message">
              <ContextMark mark={chip.mark} />
              <span className="ellipsis">{chip.label}</span>
              <button type="button" className="asst-chip-x" aria-label={`Remove context: ${chip.label}`} onClick={onRemoveChip}>
                <Icon icon={X} size={12} />
              </button>
            </span>
          ) : null}
          {attachments.map((a) => (
            <RefChip
              key={a.key}
              kind={a.ref.kind}
              label={a.ref.label}
              thumb={a.image?.url}
              title={a.ref.kind === "selection" ? a.ref.text : undefined}
              onRemove={() => {
                setAttachments((x) => x.filter((y) => y !== a));
                inputRef.current?.focus({ preventScroll: true });
              }}
            />
          ))}
        </div>
      ) : null}
      {notice ? (
        <p className="asst-attach-note" role="status">
          {notice}
        </p>
      ) : null}
      <div className="asst-input-row">
        <div className="asst-input-wrap">
          {open ? (
            <MentionList
              id={listId}
              rows={rows}
              active={current}
              busy={files.busy}
              onPick={pick}
              onHover={(it) => setActive(rows.indexOf(it))}
            />
          ) : null}
          <div ref={backdrop} className="asst-backdrop" aria-hidden="true">
            {highlight(text, marks)}
          </div>
          <textarea
            ref={inputRef}
            className="input asst-input"
            aria-label="Message Aven"
            aria-description="Type @ to mention an agent, worktree, file, pull request or machine"
            aria-autocomplete="list"
            aria-controls={open ? listId : undefined}
            aria-activedescendant={open && current ? `${listId}-${rows.indexOf(current)}` : undefined}
            placeholder={disabled ? "Not connected" : "Ask, or type @ to mention"}
            rows={1}
            value={text}
            disabled={disabled}
            onChange={(e) => {
              const el = e.currentTarget;
              const r = reconcile(text, el.value, marks, el.selectionStart);
              setText(r.text);
              setMarks(r.mentions);
              if (r.text !== el.value) caretTo.current = r.caret;
              refreshPicker(r.text, r.caret, r.mentions);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              if (el.selectionStart === el.selectionEnd) refreshPicker(text, el.selectionStart, marks);
              else setPicker(null);
            }}
            onBlur={() => setPicker(null)}
            onScroll={(e) => {
              if (backdrop.current) backdrop.current.scrollTop = e.currentTarget.scrollTop;
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
        </div>
        {canStop ? (
          <IconButton icon={Square} label="Stop" className="asst-send stop" onClick={onStop} />
        ) : (
          <IconButton icon={ArrowUp} label={running ? "A reply is running" : "Send"} type="submit" className="asst-send" disabled={running || disabled || empty} />
        )}
      </div>
      <p className="asst-hint">Enter sends · Shift+Enter new line · @ mentions · drop files</p>
    </form>
  );
}

/** The textarea's text with mentions drawn as chips behind it (the textarea itself is transparent). */
function highlight(text: string, marks: readonly Mention[]): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of marks) {
    if (m.start > at) out.push(text.slice(at, m.start));
    out.push(
      <mark key={m.start} className="asst-mention">
        {text.slice(m.start, m.end)}
      </mark>,
    );
    at = m.end;
  }
  // A trailing newline needs a character after it to take its line.
  out.push(`${text.slice(at)}​`);
  return out;
}

/** The picker: rows by section, the active one marked; a pointer press keeps focus in the input. */
function MentionList({ id, rows, active, busy, onPick, onHover }: { id: string; rows: MentionItem[]; active: MentionItem | undefined; busy: boolean; onPick: (it: MentionItem) => void; onHover: (it: MentionItem) => void }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>("[aria-selected='true']")?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  let last = "";
  return (
    <div ref={list} id={id} className="asst-mentions" role="listbox" aria-label="Mention">
      {rows.map((it, i) => {
        const head = it.section !== last ? SECTION_NAMES[it.section] : null;
        last = it.section;
        return (
          <div key={it.key} role="presentation">
            {head ? (
              <div className="asst-mentions-head" role="presentation">
                {head}
              </div>
            ) : null}
            <div
              id={`${id}-${i}`}
              role="option"
              aria-selected={it === active}
              className="asst-mention-row"
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => it !== active && onHover(it)}
              onClick={() => onPick(it)}
            >
              <RefMark kind={it.ref.kind} agentKind={it.agentKind} size={14} />
              <span className="asst-mention-label ellipsis">{it.ref.label}</span>
              {it.detail ? <span className="asst-mention-detail ellipsis">{it.detail}</span> : null}
            </div>
          </div>
        );
      })}
      {busy && !rows.some((r) => r.section === "files") ? (
        <div className="asst-mentions-head" role="presentation">
          Finding files…
        </div>
      ) : null}
    </div>
  );
}

export type { RefInit };
