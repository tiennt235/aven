import { useContext, useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { IBufferRange, Terminal } from "@xterm/xterm";
import { AppWindow, Check, Copy, ExternalLink, Mail } from "lucide-react";
import { Icon, ICON } from "./icons.js";
import { MenuItem, MenuPanel, MenuSeparator } from "./primitives/Menu.js";
import { useSettings } from "./settings.js";
import { isLoopback } from "./store.js";
import { TerminalEnvContext } from "./terminalPaste.js";
import { urlLinkProvider } from "./terminalUrls.js";
import { isOpenable, isWebUrl } from "./urls.js";
import "./terminalLinks.css";

export type LinkTarget = "system" | "aven";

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
 * The menu a terminal link opens at the link: the URL (middle-truncated,
 * whole in its tooltip) with Copy, then Open in browser and Open in Aven.
 * The item Cmd/Ctrl+click picks (Settings › openUrlsIn) carries that hint.
 * A menu (MenuPanel): focus goes to that item, Up/Down move, Escape,
 * Tab or a click outside close it and focus goes back to the terminal.
 */
export function TerminalLinkMenu({
  url,
  x,
  y,
  rowTop,
  primary,
  forwardFrom,
  canOpenInAven = true,
  onOpen,
  onCopy,
  onClose,
}: {
  url: string;
  /** Viewport point under the link's first cell on the clicked row (its bottom edge). */
  x: number;
  y: number;
  /** The clicked row's top: near the window's bottom the menu opens upward from it. */
  rowTop: number;
  /** Where Cmd/Ctrl+click opens. */
  primary: LinkTarget;
  /** A localhost link on a remote machine: that machine's name (opening forwards its port). */
  forwardFrom?: string | undefined;
  /** False outside the app (no browser pane to open in). */
  canOpenInAven?: boolean;
  onOpen: (where: LinkTarget) => void;
  onCopy: () => Promise<void>;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  // Focus starts on the item Cmd/Ctrl+click picks, so Enter does the same
  // (MenuPanel's own effect, which focuses the first item, ran before this one).
  useEffect(() => document.querySelector<HTMLElement>(".link-menu [data-primary]")?.focus(), []);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  const web = isWebUrl(url);
  const vw = globalThis.innerWidth || 1024;
  const vh = globalThis.innerHeight || 768;
  const left = Math.max(4, Math.min(x, vw - WIDTH - 4));
  const style: CSSProperties = y > vh - 170 ? { left, top: "auto", bottom: Math.max(4, vh - rowTop + 2) } : { left, top: y + 2 };
  const port = forwardFrom ? portOf(url) : null;
  const hint = <span className="link-menu-hint">{linkClickHint}</span>;

  return createPortal(
    <MenuPanel label="Link" onClose={onClose} className="context-menu link-menu" style={style}>
      <div className="link-menu-head">
        <span className="link-menu-url" title={url}>
          {middleTruncate(url, 40)}
        </span>
        <MenuItem
          className="link-menu-copy"
          aria-label={copied === "yes" ? "Copied" : "Copy link"}
          title={copied ? undefined : "Copy link"}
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
        {copied === "yes" ? "Copied" : copied === "failed" ? "Could not copy the link" : ""}
      </span>
      {forwardFrom && port ? (
        <p className="link-menu-note">
          Opening forwards port {port} from {forwardFrom}
        </p>
      ) : null}
      <MenuSeparator />
      <MenuItem data-primary={primary === "system" || !web || !canOpenInAven ? "" : undefined} onClick={() => onOpen("system")}>
        <Icon icon={web ? ExternalLink : Mail} size={ICON.sm} />
        <span className="grow">{web ? "Open in browser" : "Open in mail app"}</span>
        {primary === "system" || !web ? hint : null}
      </MenuItem>
      {web && canOpenInAven ? (
        <MenuItem data-primary={primary === "aven" ? "" : undefined} onClick={() => onOpen("aven")}>
          <Icon icon={AppWindow} size={ICON.sm} />
          <span className="grow">Open in Aven</span>
          {primary === "aven" ? hint : null}
        </MenuItem>
      ) : null}
    </MenuPanel>,
    document.body,
  );
}

function portOf(url: string): number | null {
  try {
    const u = new URL(url);
    return Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  } catch {
    return null;
  }
}

/** A click on a link: where it is and what the user held. */
export interface LinkClick {
  url: string;
  event: MouseEvent;
  range: IBufferRange;
}

/**
 * Detected URLs and OSC 8 hyperlinks in t open onClick. OSC 8 links go
 * through xterm's linkHandler, which passes only http(s) ones; the URL
 * provider finds only http, https and mailto.
 */
export function attachLinks(t: Terminal, onClick: (c: LinkClick) => void): () => void {
  const provider = t.registerLinkProvider(urlLinkProvider(t, (url, event, range) => onClick({ url, event, range })));
  t.options.linkHandler = { activate: (event, url, range) => onClick({ url, event, range }), allowNonHttpProtocols: false };
  return () => provider.dispose();
}

/**
 * The link menu of one terminal: activate (for attachLinks) and the menu
 * to render. Cmd/Ctrl+click skips the menu and opens where Settings ›
 * openUrlsIn says.
 */
export function useLinkMenu(term: RefObject<Terminal | null>, sessionId: string, machineId: string) {
  const env = useContext(TerminalEnvContext);
  const settings = useSettings();
  const [at, setAt] = useState<{ url: string; x: number; y: number; rowTop: number } | null>(null);
  const from = { machineId, sessionId };
  const open = (url: string, where: LinkTarget | "default") => {
    if (env.openLink) return env.openLink(url, where, from);
    // No app around the terminal (tests, a bare page): only the browser.
    if (isOpenable(url)) window.open(url, "_blank", "noopener,noreferrer");
  };
  const copy = (url: string) => (env.copyText ? env.copyText(url) : navigator.clipboard.writeText(url));

  const activate = useRef<(c: LinkClick) => void>(() => {});
  activate.current = ({ url, event, range }) => {
    if (!isOpenable(url)) return;
    if (event.metaKey || event.ctrlKey) return open(url, "default");
    setAt({ url, ...linkPoint(term.current, event, range) });
  };
  const close = () => {
    setAt(null);
    term.current?.focus();
  };
  const remote = machineId !== "" && isLocalhostUrl(at?.url ?? "");
  const menu = at ? (
    <TerminalLinkMenu
      url={at.url}
      x={at.x}
      y={at.y}
      rowTop={at.rowTop}
      primary={settings.openUrlsIn === "aven" && !!env.openLink ? "aven" : "system"}
      forwardFrom={remote ? (env.machineLabel?.(machineId) ?? machineId) : undefined}
      canOpenInAven={!!env.openLink}
      onOpen={(where) => {
        close();
        open(at.url, where);
      }}
      onCopy={() => copy(at.url)}
      onClose={close}
    />
  ) : null;
  return { activate, menu };
}

/** Where the menu goes: under the link's first cell on the clicked row, else under the pointer. */
function linkPoint(t: Terminal | null, e: MouseEvent, range: IBufferRange): { x: number; y: number; rowTop: number } {
  const screen = t?.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
  if (!t || !screen || screen.height === 0 || t.rows === 0) return { x: e.clientX, y: e.clientY + 8, rowTop: e.clientY - 8 };
  const cw = screen.width / t.cols;
  const ch = screen.height / t.rows;
  const row = Math.max(0, Math.min(t.rows - 1, Math.floor((e.clientY - screen.top) / ch)));
  const bufferRow = row + t.buffer.active.viewportY + 1;
  const col = range.start.y === bufferRow ? range.start.x : 1;
  return { x: screen.left + (col - 1) * cw, y: screen.top + (row + 1) * ch, rowTop: screen.top + row * ch };
}

function isLocalhostUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "http:" || u.protocol === "https:") && isLoopback(u.hostname);
  } catch {
    return false;
  }
}
