import { useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { ChatCompaction } from "@aven/protocol";
import { Icon, ICON } from "../icons.js";
import { ReplyMarkdown } from "../assistant/Messages.js";

/** "369k", "23k", "850": a token count for the divider. */
export function tokenCount(n: bigint | number): string {
  const v = Number(n);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (v >= 1000) return `${Math.round(v / 1000)}k`;
  return String(v);
}

/** "Conversation compacted · 369k → 23k tokens", "Conversation compacted (manual)". */
export function compactionLabel(c: ChatCompaction): string {
  let s = "Conversation compacted";
  if (c.trigger === "manual") s += " with /compact";
  const pre = Number(c.preTokens), post = Number(c.postTokens);
  if (pre > 0 && post > 0) s += ` · ${tokenCount(pre)} → ${tokenCount(post)} tokens`;
  else if (pre > 0) s += ` · ${tokenCount(pre)} tokens`;
  return s;
}

/**
 * Where the CLI compacted the conversation: a centred divider with the sizes, and the
 * summary it wrote behind "Show summary" in quiet text. Never a user bubble: no one typed it.
 */
export function CompactionDivider({ c }: { c: ChatCompaction }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const label = compactionLabel(c);
  return (
    <div className="chat-compact" role="group" aria-label={label}>
      <div className="chat-compact-rule">
        <span className="chat-compact-label" title={c.trigger === "auto" ? "The CLI compacted it on its own when the context filled up" : undefined}>
          {label}
        </span>
        {c.summary ? (
          <button type="button" className="link-btn chat-compact-toggle" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((o) => !o)}>
            <span className="chat-caret" aria-hidden="true">
              <Icon icon={ChevronRight} size={ICON.sm} />
            </span>
            {open ? "Hide summary" : "Show summary"}
          </button>
        ) : null}
      </div>
      {c.summary && open ? (
        <div className="chat-compact-summary" id={id}>
          <ReplyMarkdown text={c.summary} onOpenLink={() => undefined} onOpenUrl={(u) => window.open(u, "_blank", "noopener,noreferrer")} />
        </div>
      ) : null}
    </div>
  );
}
