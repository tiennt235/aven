import { useState } from "react";
import type { ChatMessage } from "@aven/protocol";
import { ReplyMarkdown } from "../assistant/Messages.js";
import { outputHead } from "./model.js";

/** Markdown output past its first two sections (/context's per-tool tables) waits behind "Show details". */
export function markdownHead(md: string): { head: string; more: boolean } {
  const parts = md.split(/\n(?=### )/);
  if (parts.length <= 2) return { head: md, more: false };
  return { head: parts.slice(0, 2).join("\n").trimEnd(), more: true };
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
  const outHead = !md && out ? outputHead(out, 10) : null;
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
      ) : outHead ? (
        <div className="chat-cmd-body">
          <pre className="chat-cmd-out" tabIndex={0} aria-label={`${c?.name ?? "Command"} output`}>
            {all ? out : outHead.head}
          </pre>
          {outHead.more && !all ? (
            <button type="button" className="link-btn chat-more" onClick={() => setAll(true)}>
              {outHead.more} more lines · Show all
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
