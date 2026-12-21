import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  ChevronRight,
  CircleAlert,
  FilePen,
  FileText,
  Globe,
  ListChecks,
  Search,
  Square,
  SquareTerminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { AgentStatus, ChatRole, type Agent, type AvenClient, type ChatMessage } from "@aven/protocol";
import { Icon, ICON } from "../icons.js";
import { ReplyMarkdown } from "../assistant/Messages.js";
import { describeError } from "../errors.js";
import { useMedia } from "../nav.js";
import { LoadingState, ErrorState } from "../primitives/States.js";
import { useAgentChat } from "./useAgentChat.js";
import {
  blocks,
  canSend,
  clock,
  encode,
  ESC,
  isWorking,
  optionLabel,
  runningText,
  settlePending,
  VISIBLE_STEPS,
  workingLine,
  type Pending,
} from "./model.js";
import { setAgentView } from "./viewMode.js";
import { useShownSession } from "../watching.js";
import "./chat.css";

/** Within this many pixels of the end counts as reading the latest. */
const BOTTOM_SLACK = 48;

/**
 * An agent's session as a conversation (docs/chat.md): the CLI's transcript on its machine, live, with the dock for
 * what the agent needs now (the working step and Stop, or its question's choices) above the composer. Input goes
 * into the agent's own terminal (write_session submit), so every client sees the same session.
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
  const { data, error, ready, hasOlder, loadOlder, loadingOlder } = useAgentChat(client, agent.id, visible);
  // The owner watching the chat sees the agent's changes: notices skip it, as for its terminal (watching.ts).
  useShownSession(agent.sessionId, visible);
  const [pending, setPending] = useState<Pending[]>([]);
  const st = data.state;
  const shown = useMemo(() => blocks(data.messages), [data.messages]);
  const live = useMemo(() => settlePending(pending, data.messages), [pending, data.messages]);
  useEffect(() => {
    if (live.length !== pending.length) setPending(live);
  }, [live, pending.length]);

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
  const count = data.messages.length + live.length;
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

  const send = async (text: string): Promise<boolean> => {
    if (!client || !st?.sessionId) return false;
    const p: Pending = { id: Date.now() + Math.random(), text, at: Date.now() };
    setPending((ps) => [...ps, p]);
    atEnd.current = true;
    try {
      await client.writeSession(st.sessionId, encode(text + "\r"), { submit: true });
      return true;
    } catch (e) {
      setPending((ps) => ps.map((x) => (x.id === p.id ? { ...x, failed: describeError(e) } : x)));
      return false;
    }
  };
  const [actionError, setActionError] = useState<string | null>(null);
  const type = async (bytes: Uint8Array) => {
    if (!client || !st?.sessionId) return;
    setActionError(null);
    try {
      await client.writeSession(st.sessionId, bytes);
    } catch (e) {
      setActionError(describeError(e));
    }
  };

  const empty = ready && data.messages.length === 0 && live.length === 0;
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
          {shown.map((b) =>
            b.kind === "message" ? <MessageRow key={b.message.index} m={b.message} /> : <Steps key={`s${b.key}`} steps={b.steps} />,
          )}
          {live.map((p) => (
            <div key={p.id} className="chat-msg user pending">
              <div className="chat-bubble">{p.text}</div>
              <span className={`chat-meta ${p.failed ? "bad" : ""}`}>{p.failed ? `Not sent: ${p.failed}` : "Sent · waiting for the agent to record it"}</span>
            </div>
          ))}
        </div>
        {away && count > 0 ? (
          <button type="button" className="chat-jump" onClick={toEnd}>
            <Icon icon={ArrowDown} size={ICON.sm} />
            {unread ? "New messages" : "Latest"}
          </button>
        ) : null}
      </div>
      <Dock
        state={st}
        agentLabel={agentLabel}
        error={error && ready && data.messages.length > 0 ? error : null}
        fatal={error && ready && data.messages.length === 0 ? error : null}
        actionError={actionError}
        focusOnShow={Boolean(focusOnShow && visible)}
        onSend={send}
        onStop={() => void type(ESC)}
        onOption={(n) => void type(encode(String(n)))}
        onTerminal={() => setAgentView(agent.sessionId, "terminal", agent.worktreeId)}
      />
    </section>
  );
}

function MessageRow({ m }: { m: ChatMessage }) {
  if (m.role === ChatRole.USER) {
    return (
      <div className="chat-msg user">
        <span className="visually-hidden">You said:</span>
        <div className="chat-bubble">{m.text}</div>
      </div>
    );
  }
  return (
    <div className="chat-msg agent">
      <ReplyMarkdown text={m.text} onOpenLink={() => undefined} onOpenUrl={(u) => window.open(u, "_blank", "noopener,noreferrer")} />
      {m.atUnixMs ? <span className="chat-meta">{clock(m.atUnixMs)}</span> : null}
    </div>
  );
}

/** The mark for a tool: what kind of step it was. */
function toolIcon(name: string): LucideIcon {
  if (/^(Bash|BashOutput|shell|exec_command|local_shell|container\.exec|write_stdin|KillShell|KillBash)$/.test(name)) return SquareTerminal;
  if (/^(Edit|MultiEdit|Write|NotebookEdit|apply_patch)$/.test(name)) return FilePen;
  if (/^(Read|view_image)$/.test(name)) return FileText;
  if (/^(Grep|Glob|LS)$/.test(name)) return Search;
  if (/^(WebFetch|WebSearch)$/.test(name)) return Globe;
  if (/^(Task|Agent)$/.test(name)) return Bot;
  if (/^(TodoWrite|update_plan|ExitPlanMode)$/.test(name)) return ListChecks;
  return Wrench;
}

/** Consecutive tool calls: one line each, the older ones folded when there are many. */
function Steps({ steps }: { steps: ChatMessage[] }) {
  const [all, setAll] = useState(false);
  const folded = !all && steps.length > VISIBLE_STEPS + 1 ? steps.length - VISIBLE_STEPS : 0;
  return (
    <ul className="chat-steps" aria-label={`${steps.length} step${steps.length === 1 ? "" : "s"}`}>
      {folded ? (
        <li>
          <button type="button" className="chat-step-more" onClick={() => setAll(true)}>
            {folded} earlier step{folded === 1 ? "" : "s"}
          </button>
        </li>
      ) : null}
      {steps.slice(folded).map((s) => (
        <Step key={s.index} m={s} />
      ))}
    </ul>
  );
}

function Step({ m }: { m: ChatMessage }) {
  const [open, setOpen] = useState(false);
  const t = m.tool!;
  const running = !t.done;
  const detail = Boolean(t.input || t.output);
  return (
    <li className={`chat-step ${t.failed ? "bad" : ""}`}>
      <button type="button" className="chat-step-line" aria-expanded={detail ? open : undefined} disabled={!detail} onClick={() => setOpen((o) => !o)}>
        <span className="chat-step-mark" aria-hidden>
          <Icon icon={t.failed ? CircleAlert : toolIcon(t.name)} size={ICON.sm} />
        </span>
        <span className="chat-step-text">{running ? runningText(t.summary) : t.summary}</span>
        {t.failed ? <span className="chat-step-state">failed</span> : running ? <span className="visually-hidden">running</span> : null}
        {detail ? (
          <span className="chat-caret" aria-hidden>
            <Icon icon={ChevronRight} size={ICON.sm} />
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="chat-step-detail">
          {t.input ? <pre className="chat-code" tabIndex={0} aria-label={`${t.name} call`}>{t.input}</pre> : null}
          {t.output ? (
            <>
              <span className="chat-code-label">{t.failed ? "Error" : "Result"}</span>
              <pre className="chat-code" tabIndex={0} aria-label={`${t.name} result`}>{t.output}</pre>
            </>
          ) : running ? (
            <span className="chat-code-label">Running…</span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/**
 * The dock: what the agent needs now, then the composer. Working: the current step and Stop. Needs input: the
 * question and its choices as buttons (a choice types its number into the terminal). A terminal that already holds
 * unsent text makes Send ask once, so two devices do not mix their input.
 */
function Dock({
  state: st,
  agentLabel,
  error,
  fatal,
  actionError,
  focusOnShow,
  onSend,
  onStop,
  onOption,
  onTerminal,
}: {
  state: ReturnType<typeof useAgentChat>["data"]["state"];
  agentLabel: string;
  error: string | null;
  fatal: string | null;
  actionError: string | null;
  focusOnShow: boolean;
  onSend: (text: string) => Promise<boolean>;
  onStop: () => void;
  onOption: (n: number) => void;
  onTerminal: () => void;
}) {
  const [text, setText] = useState("");
  const [confirmDraft, setConfirmDraft] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  // Touch keyboards: Return is a new line and Send sends (dictation adds line breaks); with a keyboard Enter sends.
  const touch = useMedia("(pointer: coarse)");
  const open = canSend(st);
  const working = isWorking(st);
  const asking = st?.status === AgentStatus.NEEDS_INPUT;
  // A menu in the terminal: Enter there confirms the highlighted choice, so typed text waits until it is answered.
  const choosing = asking && (st?.options.length ?? 0) > 0;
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
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const submit = async () => {
    const t = text.trim();
    if (!t || !open || choosing) return;
    if (st?.draft && !confirmDraft) {
      setConfirmDraft(true);
      return;
    }
    setText("");
    setConfirmDraft(false);
    if (!(await onSend(t))) setText((cur) => cur || t);
  };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !touch) {
      e.preventDefault();
      void submit();
    }
  };

  const ended = st && !open;
  return (
    <div className="chat-dock">
      {fatal ? <ErrorState message={fatal} /> : null}
      {error ? <p className="chat-note bad" role="status">Updates paused: {error}. Retrying…</p> : null}
      {working && st ? (
        <div className="chat-now" role="status">
          <span className="spinner" aria-hidden />
          <span className="chat-now-text">{workingLine(st)}</span>
          <button type="button" className="btn chat-stop" onClick={onStop} disabled={!open} title="Stop (sends Esc to the terminal)">
            <Square className="icon chat-stop-mark" size={12} fill="currentColor" aria-hidden />
            Stop
          </button>
        </div>
      ) : null}
      {asking && st ? (
        <div className="chat-ask" role="group" aria-label={`${agentLabel} needs your input`}>
          <p className="chat-ask-q">{st.statusDetail || `${agentLabel} is waiting for you.`}</p>
          {st.options.length > 0 ? (
            <div className="chat-options">
              {st.options.map((o) => (
                <button key={o.number} type="button" className="btn chat-option" aria-label={`${o.number}. ${optionLabel(o.label)}`} disabled={!open} onClick={() => onOption(o.number)}>
                  <span className="chat-option-n" aria-hidden>
                    {o.number}
                  </span>
                  <span className="chat-option-label">{optionLabel(o.label)}</span>
                </button>
              ))}
            </div>
          ) : (
            <p className="chat-note">Answer below, or open the terminal for the full prompt.</p>
          )}
        </div>
      ) : null}
      {actionError ? (
        <p className="chat-note bad" role="alert">
          Could not type into the terminal: {actionError}
        </p>
      ) : null}
      {confirmDraft ? (
        <p className="chat-note warn" role="alert">
          The terminal already holds text no one has sent. Sending adds yours after it. Send anyway, or clear it in the terminal first.
        </p>
      ) : st?.draft ? (
        <p className="chat-note chat-note-row">
          <span>The terminal holds unsent text.</span>
          <button type="button" className="link-btn" onClick={onTerminal}>
            Show terminal
          </button>
        </p>
      ) : null}
      {ended ? (
        <p className="chat-note">{agentLabel} has ended. Restart it from the banner above to continue.</p>
      ) : (
        <form
          className="chat-compose"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <textarea
            ref={input}
            className="chat-input"
            rows={1}
            value={text}
            placeholder={choosing ? "Pick a choice above first" : asking ? "Answer…" : `Message ${agentLabel}`}
            aria-label={`Message ${agentLabel}`}
            disabled={!st || choosing}
            enterKeyHint={touch ? "enter" : "send"}
            onChange={(e) => {
              setText(e.target.value);
              setConfirmDraft(false);
            }}
            onKeyDown={keys}
          />
          <button type="submit" className={`btn primary chat-send ${confirmDraft ? "confirm" : ""}`} disabled={!open || choosing || !text.trim()} aria-label={confirmDraft ? "Send anyway" : "Send"}>
            {confirmDraft ? "Send anyway" : <Icon icon={ArrowUp} size={ICON.md} />}
          </button>
        </form>
      )}
    </div>
  );
}
