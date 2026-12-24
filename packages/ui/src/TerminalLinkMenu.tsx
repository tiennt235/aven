import { useContext, useRef, useState, type RefObject } from "react";
import type { IBufferRange, Terminal } from "@xterm/xterm";
import { AppWindow, ExternalLink, Mail } from "lucide-react";
import { Icon, ICON } from "./icons.js";
import { linkClickHint, LinkMenuPanel } from "./LinkMenuPanel.js";
import { MenuItem } from "./primitives/Menu.js";
import { useSettings } from "./settings.js";
import { isLoopback } from "./store.js";
import { TerminalEnvContext } from "./terminalPaste.js";
import { urlLinkProvider } from "./terminalUrls.js";
import { isOpenable, isWebUrl } from "./urls.js";

export { linkClickHint, middleTruncate } from "./LinkMenuPanel.js";

export type LinkTarget = "system" | "aven";

/**
 * The menu a terminal link opens at the link: the URL (middle-truncated,
 * whole in its tooltip) with Copy, then Open in browser and Open in Aven.
 * The item Cmd/Ctrl+click picks (Settings › openUrlsIn) carries that hint.
 * The panel, its focus and its keys are LinkMenuPanel's.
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
  const web = isWebUrl(url);
  const port = forwardFrom ? portOf(url) : null;
  const hint = <span className="link-menu-hint">{linkClickHint}</span>;

  return (
    <LinkMenuPanel
      label="Link"
      text={url}
      copyLabel="Copy link"
      copyFailed="Could not copy the link"
      note={forwardFrom && port ? `Opening forwards port ${port} from ${forwardFrom}` : null}
      x={x}
      y={y}
      rowTop={rowTop}
      onCopy={onCopy}
      onClose={onClose}
    >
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
    </LinkMenuPanel>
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
export function linkPoint(t: Terminal | null, e: MouseEvent, range: IBufferRange): { x: number; y: number; rowTop: number } {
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
