import { useState, type ReactNode } from "react";
import type { ChatMessage, ChatPanel } from "@aven/protocol";
import { ReplyMarkdown } from "../assistant/Messages.js";
import { clock, outputHead } from "./model.js";

/** Markdown output past its first two sections (/context's per-tool tables) waits behind "Show details". */
export function markdownHead(md: string): { head: string; more: boolean } {
  const parts = md.split(/\n(?=### )/);
  if (parts.length <= 2) return { head: md, more: false };
  return { head: parts.slice(0, 2).join("\n").trimEnd(), more: true };
}

/** Text output in the code font, cut to 10 lines with "Show all"; `after` follows it in the block. */
function OutputBlock({ out, name, after }: { out: string; name: string; after?: ReactNode }) {
  const [all, setAll] = useState(false);
  const head = outputHead(out, 10);
  return (
    <div className="chat-cmd-body">
      <pre className="chat-cmd-out" tabIndex={0} aria-label={`${name} output`}>
        {all ? out : head.head}
      </pre>
      {head.more && !all ? (
        <button type="button" className="link-btn chat-more" onClick={() => setAll(true)}>
          {head.more} more lines · Show all
        </button>
      ) : null}
      {after}
    </div>
  );
}

/**
 * A slash command the CLI ran itself (CHAT_ROLE_COMMAND): the command line in the code font, then what it printed
 * in a quiet block: the markdown version when the CLI wrote one (/context's tables), else its text output cut to
 * 10 lines with "Show all". Never the user's bubble: no one sent it to the model.
 */
export function CommandRow({ m }: { m: ChatMessage }) {
  const c = m.command;
  const [all, setAll] = useState(false);
  const line = c ? `${c.name}${c.args ? ` ${c.args}` : ""}` : m.text;
  const md = c?.markdown ?? "";
  const out = c?.output ?? "";
  const mdHead = md ? markdownHead(md) : null;
  return (
    <div className="chat-cmd" role="group" aria-label={`Command ${line}`}>
      <div className="chat-cmd-line">
        <code>{line}</code>
      </div>
      {mdHead ? (
        <div className="chat-cmd-body chat-cmd-md">
          <ReplyMarkdown text={all ? md : mdHead.head} onOpenLink={() => undefined} onOpenUrl={(u) => window.open(u, "_blank", "noopener,noreferrer")} />
          {mdHead.more && !all ? (
            <button type="button" className="link-btn chat-more" onClick={() => setAll(true)}>
              Show details
            </button>
          ) : null}
        </div>
      ) : out ? (
        <OutputBlock out={out} name={c?.name ?? "Command"} />
      ) : null}
    </div>
  );
}

/** A panel being copied from the terminal, or one that could not be: the row it becomes, with its state. */
export interface PanelRun {
  id: number;
  command: string;
  /** Why it was not copied; "" while it runs. */
  failed: string;
}

/**
 * A read-only panel the CLI drew on its terminal (/usage, /status), copied into the chat (run_agent_chat_panel): a
 * command row like the others, its text in the code font so bars and columns line up, the time it was read beside
 * the command. A panel taller than the terminal that paging could not finish says it was cut, with Show terminal.
 */
export function PanelRow({ p, onTerminal }: { p: ChatPanel; onTerminal: () => void }) {
  return (
    <div className="chat-cmd" role="group" aria-label={`Command ${p.command}`}>
      <div className="chat-cmd-line">
        <code>{p.command}</code>
        <span className="chat-cmd-meta">From the terminal · {clock(p.atUnixMs)}</span>
      </div>
      <OutputBlock
        out={p.text}
        name={p.command}
        after={
          p.cut ? (
            <p className="chat-cmd-cut">
              <span>Cut: taller than the terminal.</span>
              <button type="button" className="link-btn" onClick={onTerminal}>
                Show terminal
              </button>
            </p>
          ) : null
        }
      />
    </div>
  );
}

/** A panel being read ("Reading it from the terminal…"), or the reason it was not, with Show terminal. */
export function PanelRunRow({ run, onTerminal, onDismiss }: { run: PanelRun; onTerminal: () => void; onDismiss: () => void }) {
  return (
    <div className="chat-cmd" role="group" aria-label={`Command ${run.command}`}>
      <div className="chat-cmd-line">
        <code>{run.command}</code>
      </div>
      {run.failed ? (
        <p className="chat-meta bad chat-cmd-status" role="alert">
          <span>Not shown: {run.failed}</span>
          <span className="chat-note-actions">
            <button type="button" className="link-btn" onClick={onTerminal}>
              Show terminal
            </button>
            <button type="button" className="link-btn" onClick={onDismiss}>
              Dismiss
            </button>
          </span>
        </p>
      ) : (
        <p className="chat-meta chat-cmd-status" role="status">
          Reading it from the terminal…
        </p>
      )}
    </div>
  );
}
