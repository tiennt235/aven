import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, Copy } from "lucide-react";
import { Icon, ICON } from "./icons.js";
import { MenuItem, MenuPanel, MenuSeparator } from "./primitives/Menu.js";
import "./terminalLinks.css";

/** "https://example.com/a/very/long/path" → "https://example.c…/long/path": the start and the end stay. */
export function middleTruncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) * 0.6);
  const tail = max - 1 - head;
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`;
}

const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
/** The modifier that skips the menu, as the platform writes it. */
export const linkClickHint = isMac ? "⌘-click" : "Ctrl+click";

const WIDTH = 300;

/**
 * The menu of a link in a terminal or the chat, a web address or a file:
 * its text (middle-truncated, whole in its tooltip) with Copy, then the
 * items given. Focus goes to the item marked data-primary (what a direct
 * click does); Up/Down move, Escape, Tab or a click outside close it and
 * focus goes back to where it was.
 */
export function LinkMenuPanel({
  label,
  text,
  title = text,
  copyLabel,
  copyFailed,
  note,
  x,
  y,
  rowTop,
  onCopy,
  onClose,
  children,
}: {
  /** The menu's accessible name. */
  label: string;
  text: string;
  title?: string;
  copyLabel: string;
  /** Said when the clipboard refuses. */
  copyFailed: string;
  /** A muted line under the text. */
  note?: ReactNode;
  /** Viewport point under the link's first cell on the clicked row (its bottom edge). */
  x: number;
  y: number;
  /** The clicked row's top: near the window's bottom the menu opens upward from it. */
  rowTop: number;
  onCopy: () => Promise<void>;
  onClose: () => void;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  // Focus starts on the item a direct click picks, so Enter does the same
  // (MenuPanel's own effect, which focuses the first item, ran before this one).
  useEffect(() => document.querySelector<HTMLElement>(".link-menu [data-primary]")?.focus(), []);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  const vw = globalThis.innerWidth || 1024;
  const vh = globalThis.innerHeight || 768;
  const left = Math.max(4, Math.min(x, vw - WIDTH - 4));
  // Room for the head and four items, which are taller on phones.
  const tall = vw <= 720 ? 264 : 200;
  const style: CSSProperties = y > vh - tall ? { left, top: "auto", bottom: Math.max(4, vh - rowTop + 2) } : { left, top: y + 2 };
  return createPortal(
    <MenuPanel label={label} onClose={onClose} className="context-menu link-menu" style={style}>
      <div className="link-menu-head">
        <span className="link-menu-url" title={title}>
          {middleTruncate(text, 40)}
        </span>
        <MenuItem
          className="link-menu-copy"
          aria-label={copied === "yes" ? "Copied" : copyLabel}
          title={copied ? undefined : copyLabel}
          data-copied={copied ?? undefined}
          onClick={() =>
            // A clipboard that is missing (an insecure origin) throws at once: still a failure to show.
            void Promise.resolve()
              .then(onCopy)
              .then(
                () => setCopied("yes"),
                () => setCopied("failed"),
              )
          }
        >
          <Icon icon={copied === "yes" ? Check : Copy} size={ICON.sm} />
          {copied ? <span>{copied === "yes" ? "Copied" : "Not copied"}</span> : null}
        </MenuItem>
      </div>
      <span className="sr-only" role="status">
        {copied === "yes" ? "Copied" : copied === "failed" ? copyFailed : ""}
      </span>
      {note ? <p className="link-menu-note">{note}</p> : null}
      <MenuSeparator />
      {children}
    </MenuPanel>,
    document.body,
  );
}
