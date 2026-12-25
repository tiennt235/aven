import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Bot, Check, ChevronDown, ChevronRight, Paperclip, Plus, X } from "lucide-react";
import { AgentStatus, ChatRole, type Agent, type AgentChatState, type ChatOption, type AvenClient, type ChatImage, type ChatMessage, TakenBackInput } from "@aven/protocol";
import { createPortal } from "react-dom";
import { Icon, ICON } from "../icons.js";
import { ReplyMarkdown } from "../assistant/Messages.js";
import { Dialog } from "../primitives/Dialog.js";
import { describeError } from "../errors.js";
import { useMedia } from "../nav.js";
import { LoadingState, ErrorState } from "../primitives/States.js";
import { useAgentChat } from "./useAgentChat.js";
import { CompactionDivider } from "./CompactionDivider.js";
import { ModelRows } from "./ModelRows.js";
import { SKIP_MODE, SkipPermissionsRow } from "./SkipPermissionsRow.js";
import {
  askParts,
  blocks,
  canSend,
  clock,
  duration,
  EFFORTS,
  encode,
  ESC,
  exitCode,
  imageMeta,
  isSubagent,
  isWorking,
  modeAria,
  modeText,
  optionLabel,
  outputHead,
  PERMISSION_MODES,
  runningText,
  settlePending,
  shownMessages,
  stepCounts,
  stepDiff,
  stepFiles,
  stepParts,
  stepsTook,
  targetParts,
  timer,
  typedOption,
  withoutImageMarks,
  withPanels,
  type Diff,
  type Pending,
  type StepFile,
} from "./model.js";
import { imageFiles, MAX_IMAGES, prepareImage, useChatImage, type Attachment } from "./chatImages.js";
import { setAgentView } from "./viewMode.js";
import { CommandRow, PanelRow, PanelRunRow, type PanelRun } from "./CommandRow.js";
import { useComposerMenus } from "./ComposerMenu.js";
import { ContextRing } from "./ContextRing.js";
import { commandAction } from "./composer.js";
import { LinkedText, NamedFile } from "../fileLinks/FileLinks.js";
import { useShownSession } from "../watching.js";
import "./chat.css";

/** Within this many pixels of the end counts as reading the latest. */
const BOTTOM_SLACK = 48;
/** The pause between picking a prompt's "tell it what to do" choice and typing the words. */
const ANSWER_DELAY_MS = 500;
/** A sent message the transcript has not recorded after this long, while the agent is not working, gets a hint. */
export const UNRECORDED_MS = 15_000;

/** A message taken back this soon after Stop was pressed here is this chat's to bring back. */
const STOPPED_HERE_MS = 10_000;

/** The phone layout (DESIGN.md breakpoints). */
const NARROW = "(max-width: 720px)";

/**
 * An agent's session as a conversation (docs/chat.md, DESIGN.md "Agent chat"): the CLI's transcript on its machine,
 * live. The user's words are bubbles on the right, the agent's prose runs full width, its tool calls are grouped in a
 * "Worked for 1m 12s · 6 steps" card whose rows open to a diff, a command's output or an image. A status line with a
 * timer says what it does now; a question or permission prompt docks above the composer. Input goes into the agent's
 * own terminal (write_session submit; images through attach_chat_image and send_agent_chat), so every client sees
 * the same session.
 */
export function ChatView({
  client,
  agent,
  visible,
  focusOnShow,
  agentLabel,
}: {
  client: AvenClient | null;
  agent: Agent;
  visible: boolean;
  focusOnShow?: boolean;
  /** The tab's name for the agent, for the empty state and accessible names. */
  agentLabel: string;
}) {
  const { data, error, ready, hasOlder, loadOlder, loadingOlder, addPanel } = useAgentChat(client, agent.id, visible);
  // The owner watching the chat sees the agent's changes: notices skip it, as for its terminal (watching.ts).
  useShownSession(agent.sessionId, visible);
  const [pending, setPending] = useState<Pending[]>([]);
  const st = data.state;
  const { messages, stopped } = useMemo(() => shownMessages(data.messages, st), [data.messages, st]);
  const shown = useMemo(() => blocks(messages), [messages]);
  const rows = useMemo(() => withPanels(shown, data.panels), [shown, data.panels]);
  const live = useMemo(() => settlePending(pending, messages), [pending, messages]);
  useEffect(() => {
    if (live.length !== pending.length) setPending(live);
  }, [live, pending.length]);
  const narrow = useMedia(NARROW);
  const working = isWorking(st);
  // A message still unrecorded after UNRECORDED_MS: re-render then, to show the hint.
  const [, setTick] = useState(0);
  const waiting = live.filter((p) => !p.failed);
  const nextHint = waiting.length ? Math.min(...waiting.map((p) => p.at + UNRECORDED_MS)) : 0;
  useEffect(() => {
    if (!nextHint) return;
    const t = setTimeout(() => setTick((n) => n + 1), Math.max(0, nextHint - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [nextHint]);

  // Scrolling: follow the end only while the reader is there.
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const [away, setAway] = useState(false);
  const lastCount = useRef(0);
  const [unread, setUnread] = useState(false);
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const end = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK;
    atEnd.current = end;
    setAway(!end);
    if (end) setUnread(false);
  };
  const toEnd = () => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
    atEnd.current = true;
    setAway(false);
    setUnread(false);
  };
  const [runs, setRuns] = useState<PanelRun[]>([]);
  const count = messages.length + live.length + data.panels.length + runs.length;
  useLayoutEffect(() => {
    if (atEnd.current) toEnd();
    else if (count > lastCount.current) setUnread(true);
    lastCount.current = count;
  }, [count, data.messages, st?.status, st?.step, st?.options.length]);
  useLayoutEffect(() => {
    if (visible && atEnd.current) toEnd();
  }, [visible]);

  // Older messages keep the reader's place.
  const older = async () => {
    const el = scroller.current;
    const from = el ? el.scrollHeight - el.scrollTop : 0;
    await loadOlder();
    requestAnimationFrame(() => {
      if (el) el.scrollTop = el.scrollHeight - from;
    });
  };

  const [actionError, setActionError] = useState<string | null>(null);
  const type = async (bytes: Uint8Array, submit = false) => {
    if (!client || !st?.sessionId) return false;
    setActionError(null);
    try {
      await client.writeSession(st.sessionId, bytes, { submit });
      return true;
    } catch (e) {
      setActionError(describeError(e));
      return false;
    }
  };

  /** Sends text (and images) into the terminal; `answer` first picks the prompt's choice that takes words. */
  const send = async (text: string, images: Attachment[], answer = 0): Promise<boolean> => {
    if (!client || !st?.sessionId) return false;
    const p: Pending = { id: Date.now() + Math.random(), text, at: Date.now(), images: images.map((i) => i.url) };
    // A slash command shows as its own row once the CLI records it, and a panel records nothing: no "Sent" bubble
    // for it, only "Not sent" when typing it failed.
    const command = images.length === 0 && /^\/[^\s/]+(\s|$)/.test(text) && !text.includes("\n");
    if (!command) setPending((ps) => [...ps, p]);
    atEnd.current = true;
    try {
      if (answer) {
        await client.writeSession(st.sessionId, encode(String(answer)));
        await new Promise((r) => setTimeout(r, ANSWER_DELAY_MS));
      }
      // Through the daemon, which closes a panel open in the terminal first (text typed into one is lost).
      const paths = [];
      for (const img of images) paths.push((await client.attachChatImage(agent.id, img.data)).path);
      await client.sendAgentChat(agent.id, text, paths);
      return true;
    } catch (e) {
      const failed = describeError(e);
      setPending((ps) => (command ? [...ps, { ...p, failed }] : ps.map((x) => (x.id === p.id ? { ...x, failed } : x))));
      return false;
    }
  };

  /** Copies a read-only panel (/usage) from the terminal into the chat: a row says it is being read, then the panel. */
  const runPanel = async (command: string) => {
    if (!client) return;
    const run: PanelRun = { id: Date.now() + Math.random(), command, failed: "" };
    setRuns((rs) => [...rs, run]);
    atEnd.current = true;
    try {
      addPanel(await client.runAgentChatPanel(agent.id, command));
      setRuns((rs) => rs.filter((r) => r.id !== run.id));
    } catch (e) {
      const failed = describeError(e);
      setRuns((rs) => rs.map((r) => (r.id === run.id ? { ...r, failed } : r)));
    }
  };
  const showTerminal = () => setAgentView(agent.sessionId, "terminal", agent.worktreeId);

  const [viewing, setViewing] = useState<{ index: number; part: number; name: string } | null>(null);
  const openImage = (index: number, part: number, name: string) => setViewing({ index, part, name });

  const empty = ready && messages.length === 0 && live.length === 0;
  // While it works or waits on a prompt, its unfinished step is the status line's or the prompt's, not a row.
  const busy = working || st?.status === AgentStatus.NEEDS_INPUT;
  const cards = shown.map((b, i) => (b.kind !== "steps" ? [] : busy && i === shown.length - 1 ? b.steps.filter((s) => s.tool?.done) : b.steps));
  const lastSteps = cards.findLastIndex((c) => c.length > 0);
  return (
    <section className="chat" data-pane-chat={agent.id} hidden={!visible} aria-label={`Chat with ${agentLabel}`}>
      <div className="chat-scroll" ref={scroller} onScroll={onScroll}>
        <div className="chat-log" role="log" aria-live="polite" aria-relevant="additions">
          {hasOlder ? (
            <button type="button" className="btn ghost chat-older" disabled={loadingOlder} onClick={() => void older()}>
              {loadingOlder ? "Loading…" : `Show earlier messages (${data.messages[0]!.index})`}
            </button>
          ) : null}
          {!ready ? <LoadingState label="Reading the conversation…" className="centered" /> : null}
          {empty ? (
            <p className="chat-empty">
              {st && !st.transcriptFound
                ? `${agentLabel} has not written its conversation yet. Messages show here once it starts.`
                : `No messages yet. Send ${agentLabel} a prompt below.`}
            </p>
          ) : null}
          {rows.map((r) => {
            if (r.kind === "panel") return <PanelRow key={`p${r.panel.command}${r.panel.atUnixMs}`} p={r.panel} onTerminal={showTerminal} />;
            const { block: b, i } = r;
            const steps = cards[i]!;
            return b.kind === "message" ? (
              <MessageRow key={b.message.index} m={b.message} client={client} agentId={agent.id} onOpen={openImage} />
            ) : (
              steps.length ? <StepCard
                key={`s${b.key}`}
                steps={steps}
                next={shown[i + 1]?.kind === "message" ? (shown[i + 1] as { message: ChatMessage }).message : undefined}
                running={working && i === shown.length - 1}
                latest={i === lastSteps && !narrow}
                client={client}
                agentId={agent.id}
                onOpen={openImage}
              /> : null
            );
          })}
          {stopped ? <Notice text="You stopped Claude Code" /> : null}
          {runs.map((r) => (
            <PanelRunRow key={r.id} run={r} onTerminal={showTerminal} onDismiss={() => setRuns((rs) => rs.filter((x) => x.id !== r.id))} />
          ))}
          {live.map((p) => (
            <div key={p.id} className="chat-msg user pending">
              {p.images?.length ? (
                <div className="chat-user-images">
                  {p.images.map((u) => (
                    <img key={u} className="chat-thumb" src={u} alt="Image you sent" />
                  ))}
                </div>
              ) : null}
              {p.text ? <div className="chat-bubble">{p.text}</div> : null}
              {!p.failed && !working && Date.now() - p.at >= UNRECORDED_MS ? (
                // Typed, but not in the transcript: it may sit in the terminal's input line, or a prompt took it.
                <span className="chat-meta chat-meta-row">
                  <span>Not recorded yet · it may be waiting in the terminal</span>
                  <button type="button" className="link-btn" onClick={showTerminal}>
                    Show terminal
                  </button>
                </span>
              ) : (
                <span className={`chat-meta ${p.failed ? "bad" : ""}`}>{p.failed ? `Not sent: ${p.failed}` : "Sent · waiting for the agent to record it"}</span>
              )}
            </div>
          ))}
          {working && st ? <StatusLine state={st} messages={data.messages} /> : null}
        </div>
        {away && count > 0 ? (
          <button type="button" className="chat-jump" onClick={toEnd}>
            <Icon icon={ArrowDown} size={ICON.sm} />
            {unread ? "New messages" : "Jump to latest"}
          </button>
        ) : null}
      </div>
      <Dock
        client={client}
        agentId={agent.id}
        root={agent.cwd}
        state={st}
        agentLabel={agentLabel}
        narrow={narrow}
        error={error && ready && data.messages.length > 0 ? error : null}
        fatal={error && ready && data.messages.length === 0 ? error : null}
        actionError={actionError}
        focusOnShow={Boolean(focusOnShow && visible)}
        onSend={send}
        onStop={() => type(ESC)}
        onTakeBack={async () => (client ? client.takeBackAgentChat(agent.id) : "")}
        onOption={(o) => void type(o.keys.length > 0 ? o.keys : encode(String(o.number)))}
        onTerminal={showTerminal}
        onPanel={(c) => void runPanel(c)}
      />
      {viewing && client ? <ImageViewer client={client} agentId={agent.id} {...viewing} onClose={() => setViewing(null)} /> : null}
    </section>
  );
}

/** One quiet centred line: something the CLI or a stop did, not anyone's words. */
function Notice({ text }: { text: string }) {
  return (
    <p className="chat-system">
      <span className="visually-hidden">Notice: </span>
      {text}
    </p>
  );
}

type OpenImage = (index: number, part: number, name: string) => void;

function MessageRow({ m, client, agentId, onOpen }: { m: ChatMessage; client: AvenClient | null; agentId: string; onOpen: OpenImage }) {
  if (m.compaction) return <CompactionDivider c={m.compaction} />;
  if (m.role === ChatRole.COMMAND) return <CommandRow m={m} />;
  if (m.role === ChatRole.SYSTEM) return <Notice text={m.text} />;
  if (m.role === ChatRole.USER) {
    const text = m.images.length ? withoutImageMarks(m.text) : m.text;
    return (
      <div className="chat-msg user">
        <span className="visually-hidden">You said:</span>
        {m.images.length ? (
          <div className="chat-user-images">
            {m.images.map((img) => (
              <Thumb key={img.part} client={client} agentId={agentId} index={m.index} img={img} name={m.images.length > 1 ? `Your image ${img.part + 1}` : "Your image"} onOpen={onOpen} />
            ))}
          </div>
        ) : null}
        {text ? (
          <div className="chat-bubble">
            <LinkedText text={text} />
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div className="chat-msg agent" title={m.atUnixMs ? clock(m.atUnixMs) : undefined}>
      <ReplyMarkdown text={m.text} onOpenLink={() => undefined} onOpenUrl={(u) => window.open(u, "_blank", "noopener,noreferrer")} />
    </div>
  );
}

/** An image of a message: fetched when it shows, a button that opens it full size. */
function Thumb({ client, agentId, index, img, name, onOpen, size = "user" }: { client: AvenClient | null; agentId: string; index: number; img: ChatImage; name: string; onOpen: OpenImage; size?: "user" | "step" }) {
  const { url, error } = useChatImage(client, agentId, index, img.part);
  return (
    <button type="button" className={`chat-thumb-btn ${size}`} aria-label={`Open ${name} full size`} title={error ?? undefined} onClick={() => onOpen(index, img.part, name)}>
      {url ? <img className="chat-thumb" src={url} alt="" /> : <span className="chat-thumb-wait">{error ? "Image unavailable" : "Loading image…"}</span>}
    </button>
  );
}

/**
 * A run of tool calls: one card, "Worked for 1m 12s · 6 steps" with counts per kind, its rows open to the detail.
 * The newest card shows its rows; older ones (and every card on phones) fold to the header, keeping failed steps
 * in view.
 */
function StepCard({
  steps,
  next,
  running,
  latest,
  client,
  agentId,
  onOpen,
}: {
  steps: ChatMessage[];
  next: ChatMessage | undefined;
  running: boolean;
  latest: boolean;
  client: AvenClient | null;
  agentId: string;
  onOpen: OpenImage;
}) {
  const [open, setOpen] = useState<boolean | null>(null);
  const expanded = open ?? latest;
  const took = stepsTook(steps, next);
  const n = `${steps.length} step${steps.length === 1 ? "" : "s"}`;
  const head = running ? "Working" : took ? `Worked for ${duration(took)}` : "Worked";
  const rows = expanded ? steps : steps.filter((s) => s.tool?.failed);
  return (
    <section className={`chat-card ${expanded ? "open" : ""}`} aria-label={`${head}, ${n}`}>
      <button type="button" className="chat-card-head" aria-expanded={expanded} onClick={() => setOpen(!expanded)}>
        <span className="chat-card-title">{head}</span> <span className="chat-card-n">· {n}</span>{" "}
        <span className="chat-card-counts">{stepCounts(steps)}</span>
        <span className="chat-caret" aria-hidden>
          <Icon icon={ChevronRight} size={ICON.sm} />
        </span>
      </button>
      {rows.length ? (
        <ul className="chat-rows">
          {rows.map((s) => (
            <StepRow key={s.index} m={s} client={client} agentId={agentId} onOpen={onOpen} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function StepRow({ m, client, agentId, onOpen }: { m: ChatMessage; client: AvenClient | null; agentId: string; onOpen: OpenImage }) {
  const t = m.tool!;
  const diff = useMemo(() => (t.input ? stepDiff(t.name, t.input) : null), [t.name, t.input]);
  // Errors stay in view: a failed step opens with its output.
  const [open, setOpen] = useState(t.failed);
  const running = !t.done;
  const p = stepParts(running ? runningText(t.summary) : t.summary, t.name);
  const sub = isSubagent(t.name);
  const shellCmd = SHELL_TOOLS.test(t.name);
  const detail = Boolean(t.input || t.output || m.images.length);
  const img = m.images[0];
  const rowId = useId();
  const files = useMemo(() => stepFiles(t.name, t.input), [t.name, t.input]);
  let meta: ReactNode = null;
  if (t.failed) {
    const code = exitCode(t.output);
    meta = <span className="chat-row-bad">{code ? `failed, ${code}` : "failed"}</span>;
  } else if (t.stopped) {
    // The user cut it off: their doing, not an error.
    meta = <span className="chat-row-meta">stopped</span>;
  } else if (running) {
    meta = <span className="chat-row-meta">running</span>;
  } else if (diff && (diff.added || diff.removed)) {
    meta = (
      <span className="chat-row-meta chat-row-counts">
        <span className="diff-add-n">+{diff.added}</span> <span className="diff-del-n">−{diff.removed}</span>
      </span>
    );
  } else if (sub && t.steps) {
    meta = <span className="chat-row-meta">{`${t.steps} step${t.steps === 1 ? "" : "s"}${t.durationMs ? ` · ${duration(Number(t.durationMs))}` : ""}`}</span>;
  } else if (img) {
    meta = <span className="chat-row-meta">{imageMeta(img.width, img.height)}</span>;
  }
  const toggle = { type: "button", "aria-expanded": detail ? open : undefined, disabled: !detail, onClick: () => setOpen((o) => !o) } as const;
  return (
    <li className={`chat-row ${sub ? "sub" : ""} ${t.failed ? "bad" : ""}`}>
      {files.length ? (
        // The file's name is a link of its own, so the row's button lies under it instead of around it.
        <div className="chat-row-line has-file">
          <button {...toggle} className="chat-row-open" aria-labelledby={rowId} />
          <span className="chat-row-text" id={rowId}>
            <span className="chat-row-verb">{p.verb}</span>{" "}
            <span className={`chat-row-target ${p.code ? "code" : ""}`}>
              {targetParts(p.target, files).map((x, i) => (x.file ? <NamedFile key={i} path={x.file.path} find={x.file.find}>{x.text}</NamedFile> : x.text))}
            </span>
            {meta ? <> {meta}</> : null}
          </span>
        </div>
      ) : (
        <button {...toggle} className="chat-row-line">
          {sub ? (
            <span className="chat-row-mark" aria-hidden>
              <Icon icon={Bot} size={ICON.sm} />
            </span>
          ) : null}
          <span className="chat-row-verb">{p.verb}</span> <span className={`chat-row-target ${p.code ? "code" : ""}`}>{p.target}</span>
          {meta ? <> {meta}</> : null}
        </button>
      )}
      {open && detail ? (
        <div className="chat-row-detail">
          {m.images.length ? (
            <div className="chat-row-images">
              {m.images.map((im) => (
                <Thumb key={im.part} size="step" client={client} agentId={agentId} index={m.index} img={im} name={`${p.target || "the image"}`} onOpen={onOpen} />
              ))}
            </div>
          ) : null}
          {diff ? (
            <DiffBlock diff={diff} files={files} label={`${t.summary}: changes`} />
          ) : (shellCmd || pathOnly(t.input)) && !t.input.includes("\n") ? null : (
            <Call name={t.name} input={t.input} sub={sub} />
          )}
          {t.output && !(diff && !t.failed) ? (
            <Output name={t.name} text={t.output} failed={t.failed} shell={shellCmd} sub={sub} />
          ) : running ? (
            <span className="chat-row-hint">Running…</span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

const SHELL_TOOLS = /^(Bash|BashOutput|shell|exec_command|local_shell|container\.exec)$/;

/** A call that is only the file path the row already names (Read, a view_image): nothing more to show. */
function pathOnly(input: string): boolean {
  return /^(\/|~\/|[A-Za-z]:\\)\S*$/.test(input.trim());
}

/** The call in full for tools that are not an edit: the command, the pattern, a sub-agent's prompt. */
function Call({ name, input, sub }: { name: string; input: string; sub: boolean }) {
  const [all, setAll] = useState(false);
  if (!input) return null;
  const { head, more } = outputHead(input, sub ? 4 : 10);
  return (
    <div className="chat-code-wrap">
      {sub ? (
        <p className="chat-prose" aria-label={`${name} call`}>
          {all ? input : head}
        </p>
      ) : (
        <pre className="chat-code" tabIndex={0} aria-label={`${name} call`}>
          {all ? input : head}
        </pre>
      )}
      {more && !all ? (
        <button type="button" className="link-btn chat-more" onClick={() => setAll(true)}>
          {more} more lines · Show all
        </button>
      ) : null}
    </div>
  );
}

/** A result: a command's output cut to 10 lines with "Show all". The row's "failed" note is the one red mark. */
function Output({ name, text, failed, shell, sub = false }: { name: string; text: string; failed: boolean; shell: boolean; sub?: boolean }) {
  const [all, setAll] = useState(false);
  const { head, more } = outputHead(text, 10);
  const label = `${name} ${failed ? "error" : "result"}`;
  return (
    <div className="chat-code-wrap">
      {sub ? (
        <p className="chat-prose" aria-label={label}>
          {all ? text : head}
        </p>
      ) : (
        <pre className={`chat-code out ${shell ? "cmd" : ""}`} tabIndex={0} aria-label={label}>
          {all ? text : head}
        </pre>
      )}
      {more && !all ? (
        <button type="button" className="link-btn chat-more" onClick={() => setAll(true)}>
          {more} more lines · Show all
        </button>
      ) : null}
    </div>
  );
}

/** An edit as removed and added lines, tinted from the state colors (the diff tab's tints). */
function DiffBlock({ diff, files, label }: { diff: Diff; files: readonly StepFile[]; label: string }) {
  const [all, setAll] = useState(false);
  const max = 40;
  const lines = all ? diff.lines : diff.lines.slice(0, max);
  return (
    <div className="chat-code-wrap">
      <div className="chat-diff" role="group" aria-label={label} tabIndex={0}>
        {lines.map((l, i) => (
          <div key={i} className={`chat-diff-line ${l.kind}`}>
            <span className="chat-diff-sign" aria-hidden>
              {l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}
            </span>
            <span className="visually-hidden">{l.kind === "add" ? "added: " : l.kind === "del" ? "removed: " : ""}</span>
            {l.kind === "file" ? <NamedFile path={l.text.trim()} find={files.find((f) => f.path === l.text.trim())?.find}>{l.text}</NamedFile> : l.text || " "}
          </div>
        ))}
      </div>
      {diff.lines.length > max && !all ? (
        <button type="button" className="link-btn chat-more" onClick={() => setAll(true)}>
          {diff.lines.length - max} more lines · Show all
        </button>
      ) : null}
    </div>
  );
}

/** What the agent does now, with a timer from when that step (else the turn) started. */
function StatusLine({ state: st, messages }: { state: AgentChatState; messages: readonly ChatMessage[] }) {
  const since = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.role === ChatRole.TOOL && !m.tool?.done && m.atUnixMs) return Number(m.atUnixMs);
      if (m.role === ChatRole.USER && m.atUnixMs) return Number(m.atUnixMs);
    }
    return Date.now();
  }, [messages]);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const starting = st.status === AgentStatus.STARTING;
  const p = st.step ? stepParts(runningText(st.step)) : null;
  return (
    <div className="chat-status" role="status">
      <span className="spinner" aria-hidden />
      {starting ? (
        <span>Starting…</span>
      ) : p ? (
        <>
          <span>{p.verb}</span> <span className={`chat-status-target ${p.code ? "code" : ""}`}>{p.target}</span>
        </>
      ) : (
        <span>Working</span>
      )}
      {st.runningSubagents > 0 ? " " : null}
      {st.runningSubagents > 0 ? <span className="chat-status-time">· {st.runningSubagents} sub-agent{st.runningSubagents === 1 ? "" : "s"}</span> : null}
      {!starting ? " " : null}
      {!starting ? <span className="chat-status-time">· {timer(now - since)}</span> : null}
    </div>
  );
}

/** A message's image full size: Esc closes; Save and Open original. */
function ImageViewer({ client, agentId, index, part, name, onClose }: { client: AvenClient; agentId: string; index: number; part: number; name: string; onClose: () => void }) {
  const { url, error } = useChatImage(client, agentId, index, part);
  const file = /\.\w{3,4}$/.test(name) ? name : `image-${index}-${part + 1}.png`;
  return createPortal(
    <Dialog title={name} onClose={onClose} wide className="chat-viewer">
      <div className="chat-viewer-body">{url ? <img src={url} alt={name} /> : error ? <ErrorState message={error} /> : <LoadingState label="Loading image…" />}</div>
      <div className="row chat-viewer-actions">
        {url ? (
          <>
            <a className="btn" href={url} target="_blank" rel="noreferrer">
              Open original
            </a>
            <a className="btn" href={url} download={file}>
              Save
            </a>
          </>
        ) : null}
        <button type="button" className="btn primary" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>,
    document.body,
  );
}

/**
 * The dock: a question or permission prompt (its choices in the CLI's own words, a tap types the number), then the
 * composer. A terminal that already holds unsent text makes Send ask once, so two devices do not mix their input.
 */
function Dock({
  client,
  agentId,
  root,
  state: st,
  agentLabel,
  narrow,
  error,
  fatal,
  actionError,
  focusOnShow,
  onSend,
  onStop,
  onTakeBack,
  onOption,
  onTerminal,
  onPanel,
}: {
  client: AvenClient | null;
  agentId: string;
  /** The agent's working folder: the "@" picker lists its files. */
  root: string;
  state: AgentChatState | null;
  agentLabel: string;
  narrow: boolean;
  error: string | null;
  fatal: string | null;
  actionError: string | null;
  focusOnShow: boolean;
  onSend: (text: string, images: Attachment[], answer?: number) => Promise<boolean>;
  /** Presses Esc in the terminal; false when that failed. */
  onStop: () => Promise<boolean>;
  /** Clears the message taken back from the terminal's input line and gives its text. */
  onTakeBack: () => Promise<string>;
  /** Picks a prompt's choice: types its keys (arrows and Enter for a menu), or its number. */
  onOption: (o: ChatOption) => void;
  onTerminal: () => void;
  /** Shows a read-only panel ("/usage") in the chat, copied from the terminal. */
  onPanel: (command: string) => void;
}) {
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [images, setImages] = useState<Attachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [confirmDraft, setConfirmDraft] = useState(false);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  // Touch keyboards: Return is a new line and Send sends (dictation adds line breaks); with a keyboard Enter sends.
  const touch = useMedia("(pointer: coarse)");
  const open = canSend(st);
  const working = isWorking(st);
  const asking = st?.status === AgentStatus.NEEDS_INPUT;
  const options = st?.options ?? [];
  // A menu in the terminal: Enter there confirms the highlighted choice, so typed words go only through a choice
  // that takes them ("No, and tell Claude what to do differently"), picked first.
  const choosing = asking && options.length > 0;
  const answer = choosing ? typedOption(options) : 0;
  const blocked = choosing && !answer;
  // Shown, the composer takes focus; a chat not shown before gets its state a moment later, enabling it.
  const loaded = Boolean(st);
  useEffect(() => {
    if (focusOnShow && !touch) input.current?.focus();
  }, [focusOnShow, touch, loaded]);
  useEffect(() => {
    if (!st?.draft) setConfirmDraft(false);
  }, [st?.draft]);
  // The textarea grows with its text up to a third of the view, then scrolls.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    // Hidden (display: none) it has no height to measure: it keeps its rows until shown and typed into.
    if (el.scrollHeight) el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  // A message stopped here before any reply comes back into an empty composer by itself. Stopped in the terminal or on
  // another device, or with text here already, it waits in the terminal's input line for "Move it here".
  const stoppedAt = useRef(0);
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [moved, setMoved] = useState(false);
  const backIn = st?.takenBackInput ?? TakenBackInput.UNSPECIFIED;
  const stop = () => {
    stoppedAt.current = Date.now();
    void onStop();
  };
  const takeBack = async () => {
    setMoving(true);
    setMoveError(null);
    try {
      const back = await onTakeBack();
      setText((cur) => (cur.trim() ? `${back}\n\n${cur}` : back));
      setMoved(true);
      if (!touch) {
        requestAnimationFrame(() => {
          input.current?.focus();
          input.current?.setSelectionRange(back.length, back.length);
        });
      }
    } catch (e) {
      setMoving(false);
      setMoveError(describeError(e));
    }
  };
  useLayoutEffect(() => {
    if (backIn === TakenBackInput.UNSPECIFIED) {
      // Moved (or sent, or cleared in the terminal): nothing left to offer.
      setMoving(false);
      setMoveError(null);
      return;
    }
    const mine = Date.now() - stoppedAt.current < STOPPED_HERE_MS;
    stoppedAt.current = 0;
    if (mine && backIn === TakenBackInput.TEXT && !text.trim() && images.length === 0) void takeBack();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- decided once, when the message shows up in the terminal
  }, [backIn]);
  useEffect(() => {
    if (working) setMoved(false);
  }, [working]);

  const add = async (files: File[]) => {
    setAttachError(null);
    for (const f of files) {
      if (images.length >= MAX_IMAGES) {
        setAttachError(`At most ${MAX_IMAGES} images per message.`);
        return;
      }
      try {
        const a = await prepareImage(f, f.name || "Pasted image");
        setImages((cur) => (cur.length >= MAX_IMAGES ? cur : [...cur, a]));
      } catch (e) {
        setAttachError(describeError(e));
      }
    }
  };
  const remove = (id: number) =>
    setImages((cur) => {
      const gone = cur.find((i) => i.id === id);
      if (gone) URL.revokeObjectURL(gone.url);
      return cur.filter((i) => i.id !== id);
    });

  const submit = async () => {
    const t = text.trim();
    if ((!t && images.length === 0) || !open || blocked) return;
    const sent = images;
    // A slash command alone: /model opens Aven's popover, read-only panels are copied into the chat, other panels
    // show in the terminal (composer.ts commandAction).
    const cmd = sent.length === 0 && !answer && t.startsWith("/") ? commandAction(t, await menus.loadCommands(), st?.kind ?? "") : null;
    if (cmd?.action === "mode" || cmd?.action === "snapshot") {
      setText("");
      setConfirmDraft(false);
      if (cmd.action === "mode") setModeKey((k) => k + 1);
      else onPanel(`/${cmd.name}`);
      return;
    }
    if (st?.draft && !confirmDraft) {
      setConfirmDraft(true);
      return;
    }
    setText("");
    setImages([]);
    setConfirmDraft(false);
    setPanel(null);
    if (!(await onSend(t, sent, answer))) {
      setText((cur) => cur || t);
      setImages((cur) => (cur.length ? cur : sent));
    } else if (cmd?.action === "terminal") {
      setPanel(`/${cmd.name}`);
      onTerminal();
    }
  };
  const [modeKey, setModeKey] = useState(0);
  // A panel command sent from here: the terminal shows it; the chat says where it went.
  const [panel, setPanel] = useState<string | null>(null);
  const menus = useComposerMenus({
    client,
    agentId,
    root,
    text,
    caret,
    enabled: Boolean(st) && !blocked && images.length === 0,
    setText: (t, c) => {
      setText(t);
      setCaret(c);
      requestAnimationFrame(() => input.current?.setSelectionRange(c, c));
    },
  });
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menus.onKey(e)) return;
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !touch) {
      e.preventDefault();
      void submit();
    } else if (e.key === "Escape" && working && open && !touch) {
      e.preventDefault();
      stop();
    }
  };
  const paste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = imageFiles(e.clipboardData);
    if (files.length === 0) return;
    e.preventDefault();
    void add(files);
  };
  const drop = (e: DragEvent) => {
    setDragging(false);
    const files = imageFiles(e.dataTransfer);
    if (files.length === 0) return;
    e.preventDefault();
    void add(files);
  };

  const ended = st && !open;
  const hasInput = Boolean(text.trim()) || images.length > 0;
  const showStop = working && !hasInput;
  const placeholder = blocked
    ? "Pick a choice above first"
    : choosing
      ? "Or type another answer…"
      : asking
        ? "Answer…"
        : narrow || touch
          ? `Message ${agentLabel}`
          : `Message ${agentLabel} — Enter to send, Shift+Enter for a new line, / for commands, @ for files`;
  return (
    <div className="chat-dock">
      {fatal ? <ErrorState message={fatal} /> : null}
      {error ? <p className="chat-note bad" role="status">Updates paused: {error}. Retrying…</p> : null}
      {asking && st ? <AskPanel state={st} agentLabel={agentLabel} open={open} onOption={onOption} /> : null}
      {actionError ? (
        <p className="chat-note bad" role="alert">
          Could not type into the terminal: {actionError}
        </p>
      ) : null}
      {confirmDraft ? (
        <p className="chat-note warn" role="alert">
          The terminal already holds text no one has sent. Sending adds yours after it. Send anyway, or clear it in the terminal first.
        </p>
      ) : moving ? null : backIn !== TakenBackInput.UNSPECIFIED ? (
        <p className="chat-note chat-note-row">
          <span>Your stopped message is in the terminal's input.</span>
          <span className="chat-note-actions">
            {backIn === TakenBackInput.TEXT ? (
              <button type="button" className="link-btn" onClick={() => void takeBack()}>
                Move it here
              </button>
            ) : null}
            <button type="button" className="link-btn" onClick={onTerminal}>
              Show terminal
            </button>
          </span>
        </p>
      ) : st?.draft ? (
        <p className="chat-note chat-note-row">
          <span>The terminal holds unsent text.</span>
          <button type="button" className="link-btn" onClick={onTerminal}>
            Show terminal
          </button>
        </p>
      ) : null}
      {moveError ? (
        <p className="chat-note bad" role="alert">
          Could not move it: {moveError}
        </p>
      ) : null}
      <span className="visually-hidden" aria-live="polite">
        {moved ? "Your stopped message is back in the message box." : ""}
      </span>
      {attachError ? (
        <p className="chat-note bad" role="alert">
          {attachError}
        </p>
      ) : null}
      {panel ? (
        <p className="chat-note chat-note-row" role="status">
          <span>
            <code>{panel}</code> opened in the terminal · Esc there closes it.
          </span>
          <span className="chat-note-actions">
            <button type="button" className="link-btn" onClick={onTerminal}>
              Show terminal
            </button>
            <button type="button" className="link-btn" onClick={() => setPanel(null)}>
              Dismiss
            </button>
          </span>
        </p>
      ) : null}
      {ended ? (
        <p className="chat-note">{agentLabel} has ended. Restart it from the banner above to continue.</p>
      ) : (
        <form
          className={`chat-compose ${dragging ? "dragging" : ""}`}
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          onDragOver={(e) => {
            if ([...e.dataTransfer.types].includes("Files")) {
              e.preventDefault();
              setDragging(true);
            }
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={drop}
        >
          {menus.menu}
          {images.length ? (
            <ul className="chat-attachments" aria-label="Images to send">
              {images.map((a) => (
                <li key={a.id} className="chat-attachment">
                  <img src={a.url} alt={a.name} />
                  <button type="button" className="chat-attachment-x" aria-label={`Remove ${a.name}`} title="Remove" onClick={() => remove(a.id)}>
                    <Icon icon={X} size={12} />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <textarea
            ref={input}
            className="chat-input"
            rows={narrow ? 1 : 2}
            value={text}
            placeholder={placeholder}
            aria-label={`Message ${agentLabel}`}
            disabled={!st || blocked}
            enterKeyHint={touch ? "enter" : "send"}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
              setConfirmDraft(false);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onBlur={() => setCaret(-1)}
            {...menus.inputProps}
            onKeyDown={keys}
            onPaste={paste}
          />
          <button
            type="button"
            className="chat-attach"
            aria-label={touch ? "Attach photo" : "Attach image"}
            title={touch ? "Attach photo" : "Attach image (or paste or drop one)"}
            disabled={!st || blocked}
            onClick={() => picker.current?.click()}
          >
            <Icon icon={narrow ? Plus : Paperclip} size={narrow ? ICON.md : ICON.sm} />
          </button>
          <input
            ref={picker}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            hidden
            onChange={(e) => {
              void add([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
          <ModeButton client={client} agentId={agentId} state={st} openKey={modeKey} />
          <ContextRing
            client={client}
            state={st}
            canCompact={!open ? `${agentLabel} has ended.` : working ? "Wait until the agent stops working." : asking ? "Answer the agent first." : st?.draft ? "The terminal holds unsent text." : ""}
            onCompact={() => void onSend("/compact", [])}
            onUsage={st?.kind === "claude-code" ? () => onPanel("/usage") : null}
          />
          {showStop ? (
            <button type="button" className="chat-send stop" aria-label="Stop" title="Stop (Esc)" aria-keyshortcuts="Escape" disabled={!open} onClick={stop}>
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden className="icon">
                <rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor" />
              </svg>
            </button>
          ) : (
            <button type="submit" className={`chat-send ${confirmDraft ? "chat-send-anyway" : ""}`} disabled={!open || blocked || !hasInput} aria-label={confirmDraft ? "Send anyway" : "Send"} title={confirmDraft ? undefined : "Send"}>
              {confirmDraft ? "Send anyway" : <Icon icon={ArrowUp} size={ICON.md} />}
            </button>
          )}
        </form>
      )}
    </div>
  );
}

/**
 * A question or permission prompt, docked above the composer: "reviewer wants to run rm -rf node_modules/.cache"
 * or "reviewer asks" over the question, then the choices in the CLI's own words, the first one primary.
 */
/** The menu's bare free-text choice ("Type something."): the composer is that path, so it gets no button. */
const FREE_TEXT = /^(type something|something else)\.?$/i;

/** A home directory in a choice's words as "~", so "…for rm commands in ~/aven/fix-login" fits a phone's row. */
function homePath(label: string): string {
  return label.replace(/(^|[\s(])\/(?:home|Users)\/[^/\s]+(?=\/|\s|$)/g, "$1~");
}

function AskPanel({ state: st, agentLabel, open, onOption }: { state: AgentChatState; agentLabel: string; open: boolean; onOption: (o: ChatOption) => void }) {
  const ask = askParts(st.statusDetail);
  return (
    <div className="chat-ask" role="group" aria-label={`${agentLabel} needs your input`}>
      {ask ? (
        <p className="chat-ask-q">
          <span className="chat-ask-who">
            {agentLabel} {ask.action}
          </span>{" "}
          {ask.arg ? <span className="chat-ask-arg">{ask.arg}</span> : null}
        </p>
      ) : (
        <p className="chat-ask-q">
          {st.statusDetail ? (
            <>
              <span className="chat-ask-asks">{agentLabel} asks:</span> <strong>{st.statusDetail}</strong>
            </>
          ) : (
            `${agentLabel} is waiting for you.`
          )}
        </p>
      )}
      {st.options.length > 0 ? (
        <div className="chat-options">
          {st.options.filter((o) => !FREE_TEXT.test(o.label)).map((o, i) => (
            <button
              key={o.number}
              type="button"
              className={`btn chat-option ${i === 0 ? "primary" : ""}`}
              aria-label={`${o.number}. ${homePath(optionLabel(o.label))}`}
              disabled={!open}
              onClick={() => onOption(o)}
            >
              <span className="chat-option-n" aria-hidden>
                {o.number}
              </span>
              <span className="chat-option-label">{homePath(optionLabel(o.label))}</span>
            </button>
          ))}
        </div>
      ) : (
        <p className="chat-note">Answer below, or open the terminal for the full prompt.</p>
      )}
    </div>
  );
}

/**
 * "Opus 5.5 · Medium" under the composer, and its popover: Model, Effort and Permissions. A change types /model or
 * /effort into the agent's terminal, or presses Shift+Tab until its permission mode shows (set_agent_chat_mode);
 * it applies from the next message. Disabled while the agent works or a prompt is open; Codex shows it read-only.
 */
function ModeButton({ client, agentId, state: st, openKey = 0 }: { client: AvenClient | null; agentId: string; state: AgentChatState | null; openKey?: number }) {
  const [open, setOpen] = useState(false);
  // The composer's /model and /effort open it.
  useEffect(() => {
    if (openKey) setOpen(true);
  }, [openKey]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => root.current?.contains(e.target as Node) || setOpen(false);
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Escape closes the popover first (not the agent: Stop's Esc waits for the next press).
      e.preventDefault();
      e.stopPropagation();
      const inside = root.current?.contains(document.activeElement) || document.activeElement === document.body;
      setOpen(false);
      if (inside) button.current?.focus();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);
  const label = modeText(st);
  if (!st || !label) return <span className="chat-mode-slot" />;
  const claude = st.kind === "claude-code";
  const why =
    !claude
      ? "Codex's model and effort change in its terminal (/model)."
      : !st.sessionId
        ? "The agent has ended."
        : isWorking(st)
          ? "Change it once the agent stops working."
          : st.status === AgentStatus.NEEDS_INPUT
            ? "Answer the agent first."
            : "";
  const disabled = Boolean(why) || busy !== null;
  const set = async (field: "model" | "effort" | "permissionMode", value: string) => {
    if (!client || disabled) return;
    setBusy(field);
    setError(null);
    try {
      await client.setAgentChatMode(agentId, { [field]: value });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="chat-mode" ref={root}>
      <button ref={button} type="button" className="chat-mode-btn" aria-label={modeAria(st, claude)} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((o) => !o)}>
        {label}
        <Icon icon={ChevronDown} size={12} />
      </button>
      {open ? (
        <div className="chat-mode-pop" role="dialog" aria-label="Model and effort">
          <div className="chat-mode-sec" role="group" aria-label="Model">
            <span className="chat-mode-h" aria-hidden>
              Model
            </span>
            {claude ? (
              <ModelRows st={st} disabled={disabled} onPick={(alias) => void set("model", alias)} />
            ) : (
              <span className="chat-mode-value">{label}</span>
            )}
          </div>
          {claude ? (
            <>
              <Segment
                title="Effort"
                options={EFFORTS.map((e) => ({ id: e.id, label: e.short, full: e.label }))}
                value={st.effort}
                disabled={disabled}
                onPick={(v) => void set("effort", v)}
              />
              <Segment
                title="Permissions"
                options={PERMISSION_MODES.map((p) => ({ id: p.id, label: p.label, full: p.label }))}
                value={st.permissionMode}
                disabled={disabled}
                onPick={(v) => void set("permissionMode", v)}
                extra={<SkipPermissionsRow st={st} disabled={disabled} onPick={() => void set("permissionMode", SKIP_MODE)} />}
              />
            </>
          ) : null}
          {error ? (
            <p className="chat-mode-foot bad" role="alert">
              {error}
            </p>
          ) : null}
          <p className="chat-mode-foot">
            {why ||
              (busy ? "Typing it into the terminal…" : "Applies from the next message. Sent to the agent as /model and /effort; Claude Code also keeps them for new sessions.")}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function Segment({
  title,
  options,
  value,
  disabled,
  onPick,
  extra,
}: {
  title: string;
  options: { id: string; label: string; full: string }[];
  value: string;
  disabled: boolean;
  onPick: (id: string) => void;
  extra?: ReactNode;
}) {
  return (
    <div className="chat-mode-sec">
      <span className="chat-mode-h" aria-hidden>
        {title}
      </span>
      <div className="chat-seg" role="group" aria-label={title} style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
        {options.map((o) => (
          <button key={o.id} type="button" className={value === o.id ? "on" : ""} aria-pressed={value === o.id} aria-label={o.full} disabled={disabled} onClick={() => value !== o.id && onPick(o.id)}>
            {o.label}
          </button>
        ))}
      </div>
      {extra}
    </div>
  );
}
