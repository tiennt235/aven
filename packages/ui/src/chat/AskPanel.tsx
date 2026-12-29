import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { type AgentChatState, type ChatOption } from "@aven/protocol";
import { Icon } from "../icons.js";
import { ReplyMarkdown } from "../assistant/Messages.js";
import { askParts, isFreeText, optionLabel } from "./model.js";

/** How long a pressed choice waits for the terminal to move on before the choices can be pressed again. */
const PRESSED_MS = 2000;

/** A home directory in a choice's words as "~", so "…for rm commands in ~/aven/fix-login" fits a phone's row. */
function homePath(label: string): string {
  return label.replace(/(^|[\s(])\/(?:home|Users)\/[^/\s]+(?=\/|\s|$)/g, "$1~");
}

/** An answer in the line of answers: without the agent's "(Recommended)". */
const short = (answer: string) => answer.replace(/\s*\(recommended\)/gi, "");

/** What was answered to a call's questions, as far as this client saw: the terminal shows it only at the end. */
interface Said {
  id: string;
  /** The question on the screen when last looked. */
  at: number;
  answers: Map<number, string>;
}
const saidBy = new Map<string, Said>();

function saidFor(agentId: string, id: string): Said {
  let s = saidBy.get(agentId);
  if (s?.id !== id) saidBy.set(agentId, (s = { id, at: -1, answers: new Map() }));
  return s;
}

/** Follows the state: a question opened again may get another answer in the terminal, so what was said to it goes. */
function follow(agentId: string, st: AgentChatState): ReadonlyMap<number, string> {
  const q = st.question;
  if (!q) return new Map();
  const said = saidFor(agentId, q.id);
  if (said.at !== q.index) {
    said.at = q.index;
    said.answers.delete(q.index);
  }
  if (q.multiSelect && q.index < q.items.length) {
    said.answers.set(
      q.index,
      st.options
        .filter((o) => o.checked && o.label)
        .map((o) => o.label)
        .join(", "),
    );
  }
  return said.answers;
}

/** Notes the answer given here to the question on the screen, for the line of answers. */
export function noteAnswer(agentId: string, st: AgentChatState | null, answer: string): void {
  const q = st?.question;
  if (q && !q.multiSelect && q.index < q.items.length) saidFor(agentId, q.id).answers.set(q.index, answer);
}

/**
 * What the agent waits for, docked above the composer. A permission prompt: "reviewer wants to run rm -rf build" over
 * the CLI's choices. A question (Claude Code's AskUserQuestion): a label line ("Claude Code asks · Question 2 of 3 ·
 * Agent"), the answers so far, the question the terminal is on and its options, then a review page.
 */
export function AskPanel({
  agentId,
  state: st,
  agentLabel,
  open,
  draft,
  onOption,
  onKeys,
  onTerminal,
}: {
  agentId: string;
  state: AgentChatState;
  agentLabel: string;
  open: boolean;
  /** Say that the terminal holds words not sent. */
  draft: boolean;
  onOption: (o: ChatOption) => void;
  /** Types a question's Next (or Submit). */
  onKeys: (keys: Uint8Array) => void;
  onTerminal: () => void;
}) {
  const q = st.question;
  const answers = follow(agentId, st);
  const item = q?.items[q.index];
  const review = Boolean(q && !item);
  const permission = q ? null : askParts(st.statusDetail);
  const text = item ? item.question : st.statusDetail;

  // A second tap before the terminal moves on would answer the next question.
  const page = [q?.id, q?.index, ...st.options.map((o) => `${o.number}${o.label}${o.checked}`)].join("\n");
  const [pressed, setPressed] = useState<string | null>(null);
  const waiting = pressed === page;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const press = (act: () => void) => {
    if (waiting) return;
    setPressed(page);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setPressed(null), PRESSED_MS);
    act();
  };

  const label = [`${agentLabel} asks`];
  if (review) label.push("Review your answers");
  else if (item) {
    if (q!.items.length > 1) label.push(`Question ${q!.index + 1} of ${q!.items.length}`);
    if (item.header) label.push(item.header);
    if (q!.multiSelect) label.push("Choose any");
  }
  const done = q && !review ? q.items.flatMap((it, i) => (it.answered && i !== q.index ? [{ header: it.header, answer: short(answers.get(i) ?? "") }] : [])) : [];
  const options = st.options.filter((o) => !isFreeText(o));
  const own = q ? (st.options.find((o) => o.freeText)?.label ?? "") : "";
  const described = options.some((o) => o.description);
  return (
    <div className="chat-ask" role="group" aria-label={`${agentLabel} needs your input`}>
      {permission ? (
        <p className="chat-ask-q">
          <span className="chat-ask-who">
            {agentLabel} {permission.action}
          </span>{" "}
          {permission.arg ? <span className="chat-ask-arg">{permission.arg}</span> : null}
        </p>
      ) : !text && !review ? (
        <p className="chat-ask-q">{agentLabel} is waiting for you.</p>
      ) : (
        <div className="chat-ask-head" aria-live="polite">
          <p className="chat-ask-label">{label.join(" · ")}</p>
          {done.length ? (
            <ul className="chat-ask-done" aria-label="Answered">
              {done.map((d) => (
                <li key={d.header}>
                  <Icon icon={Check} size={12} />
                  <span>{d.answer ? `${d.header}: ${d.answer}` : `${d.header}: answered`}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {review ? (
            <dl className="chat-ask-review">
              {q!.items.map((it, i) => (
                <div key={i}>
                  <dt>{it.header}</dt>
                  <dd className={it.answered ? "" : "none"}>{it.answered ? short(it.answer) || "Answered" : "Not answered"}</dd>
                </div>
              ))}
            </dl>
          ) : item ? (
            <div className="chat-ask-text">
              <ReplyMarkdown text={text} onOpenLink={() => {}} onOpenUrl={(u) => window.open(u, "_blank", "noopener,noreferrer")} />
            </div>
          ) : (
            <p className="chat-ask-text">{text}</p>
          )}
        </div>
      )}
      {st.options.length > 0 ? (
        <div className={`chat-options ${described || q?.multiSelect ? "stack" : ""}`}>
          {options.map((o, i) => (
            <button
              key={o.number}
              type="button"
              className={`btn chat-option ${i === 0 && !q?.multiSelect ? "primary" : ""}`}
              {...(q?.multiSelect ? { role: "checkbox", "aria-checked": o.checked } : {})}
              aria-label={`${o.number}. ${homePath(optionLabel(o.label))}`}
              aria-description={o.description || undefined}
              aria-disabled={waiting || undefined}
              disabled={!open}
              onClick={() =>
                press(() => {
                  noteAnswer(agentId, st, o.label);
                  onOption(o);
                })
              }
            >
              {q?.multiSelect ? (
                <span className={`chat-option-box ${o.checked ? "on" : ""}`} aria-hidden>
                  {o.checked ? <Icon icon={Check} size={12} /> : null}
                </span>
              ) : (
                <span className="chat-option-n" aria-hidden>
                  {o.number}
                </span>
              )}
              <span className="chat-option-label">
                {homePath(optionLabel(o.label))}
                {o.description ? <span className="chat-option-desc">{o.description}</span> : null}
              </span>
              {o.checked && !q?.multiSelect ? <Icon icon={Check} size={14} /> : null}
            </button>
          ))}
        </div>
      ) : (
        <p className="chat-note">Answer below, or open the terminal for the full prompt.</p>
      )}
      {draft ? (
        <p className="chat-note chat-note-row">
          <span>{own ? `Typed in the terminal, not entered: “${own}”` : "The terminal holds unsent text."}</span>
          <button type="button" className="link-btn" onClick={onTerminal}>
            Show terminal
          </button>
        </p>
      ) : own ? (
        <p className="chat-note">Your own answer: “{own}”</p>
      ) : null}
      {q && q.nextKeys.length > 0 ? (
        <button type="button" className="btn primary chat-ask-next" aria-disabled={waiting || undefined} disabled={!open} onClick={() => press(() => onKeys(q.nextKeys))}>
          {q.nextLabel || "Next"}
        </button>
      ) : null}
    </div>
  );
}
