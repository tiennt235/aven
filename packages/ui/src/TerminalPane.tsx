import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { AvenClient, Session } from "@aven/protocol";
import { onFontsLoaded, terminalFontFamily } from "./fonts.js";
import { markOpen } from "./attached.js";
import { isExited } from "./model.js";
import { ContextMenu, MenuItem, MenuSeparator, menuPoint } from "./primitives/Menu.js";
import { TerminalLink } from "./terminalLink.js";

/**
 * One daemon session in an xterm.js terminal. Mount it with key={session.id}:
 * the terminal and its link live as long as the component.
 */
export function TerminalPane({
  client,
  session,
  visible,
  onClose,
  onDistill,
}: {
  client: AvenClient | null;
  session: Session;
  visible: boolean;
  onClose: () => void;
  /** "Distill selection": the selected terminal text, for the knowledge flow. */
  onDistill?: ((text: string) => void) | undefined;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number; selection: string } | null>(null);
  // "open here" in the Sessions table: this client has a terminal for it.
  useEffect(() => (client ? markOpen(session.id) : undefined), [client, session.id]);
  const distill = useRef(onDistill);
  distill.current = onDistill;
  const host = useRef<HTMLDivElement>(null);
  const link = useRef<TerminalLink | null>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<() => void>(() => {});
  const [message, setMessage] = useState<string | null>(null);
  const [streamExit, setStreamExit] = useState<number | null>(null);

  useEffect(() => {
    const el = host.current!;
    let t: Terminal;
    try {
      t = new Terminal({
        fontFamily: terminalFontFamily,
        fontSize: 13,
        lineHeight: 1.15,
        cursorBlink: true,
        scrollback: 10_000,
        allowProposedApi: false,
        // Draw box-drawing and powerline glyphs itself so they line up even without a font for them.
        customGlyphs: true,
        theme: readTheme(),
      });
      t.open(el);
    } catch (e) {
      setMessage(`Terminal could not start: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    term.current = t;
    const fitAddon = new FitAddon();
    t.loadAddon(fitAddon);
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => gl.dispose());
      t.loadAddon(gl);
    } catch {
      // No WebGL here: xterm keeps its DOM renderer.
    }

    const l = new TerminalLink(session.id, {
      output: (d) => t.write(d),
      exited: (code) => setStreamExit(code),
      status: setMessage,
    });
    link.current = l;
    // Ctrl/Cmd+Shift+D: distill the selection (the shell never sees the key).
    t.attachCustomKeyEventHandler((e) => {
      if (e.type === "keydown" && (e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "KeyD") {
        const text = t.getSelection();
        if (text.trim() && distill.current) {
          e.preventDefault();
          distill.current(text);
        }
        return false;
      }
      return true;
    });
    const enc = new TextEncoder();
    t.onData((d) => l.write(enc.encode(d)));
    t.onBinary((d) => l.write(Uint8Array.from(d, (c) => c.charCodeAt(0) & 0xff)));
    t.onResize(({ cols, rows }) => l.resize(cols, rows));

    fit.current = () => {
      // A hidden tab has no size; fitting it would shrink the PTY to nothing.
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      try {
        fitAddon.fit();
      } catch {
        // Not measurable yet (renderer still starting); the next resize fits it.
      }
    };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => fit.current());
    ro?.observe(el);
    fit.current();
    l.resize(t.cols, t.rows);

    // xterm measures the cell size once, with whatever font was ready then.
    // When fonts finish loading, make it measure again (setting the same
    // fontFamily is a no-op, so toggle it), drop cached glyphs, and refit.
    const unfonts = onFontsLoaded(() => {
      t.options.fontFamily = `${terminalFontFamily}, monospace`;
      t.options.fontFamily = terminalFontFamily;
      t.clearTextureAtlas();
      fit.current();
    });

    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const retheme = () => (t.options.theme = readTheme());
    media?.addEventListener?.("change", retheme);

    return () => {
      media?.removeEventListener?.("change", retheme);
      unfonts();
      ro?.disconnect();
      l.dispose();
      t.dispose();
      link.current = null;
      term.current = null;
    };
    // Keyed by session id by the parent, so this runs once per terminal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    link.current?.setClient(client);
  }, [client]);

  useEffect(() => {
    if (!visible) return;
    fit.current();
    term.current?.focus();
  }, [visible]);

  const act = (fn: () => void) => () => {
    setMenu(null);
    fn();
    term.current?.focus();
  };
  const paste = () =>
    void navigator.clipboard
      ?.readText()
      .then((t) => t && term.current?.paste(t))
      .catch(() => {});

  const exitCode = streamExit ?? (isExited(session) ? session.exitCode : null);

  return (
    <div className="terminal-pane" hidden={!visible} data-session={session.id}>
      <div
        className="terminal-host"
        ref={host}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ ...menuPoint(e), selection: term.current?.getSelection() ?? "" });
        }}
      />
      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} label="Terminal" className="term-menu" onClose={() => (setMenu(null), term.current?.focus())}>
          <MenuItem disabled={!menu.selection} onClick={act(() => void navigator.clipboard?.writeText(menu.selection).catch(() => {}))}>
            <span className="grow">Copy</span>
          </MenuItem>
          <MenuItem onClick={act(paste)}>
            <span className="grow">Paste</span>
          </MenuItem>
          <MenuItem onClick={act(() => term.current?.selectAll())}>
            <span className="grow">Select all</span>
          </MenuItem>
          {onDistill ? (
            <>
              <MenuSeparator />
              <MenuItem disabled={!menu.selection.trim()} title={menu.selection.trim() ? undefined : "Select terminal text first"} onClick={act(() => onDistill(menu.selection))}>
                <span className="grow">Distill selection</span>
                <span className="muted small">{shortcut}</span>
              </MenuItem>
            </>
          ) : null}
        </ContextMenu>
      ) : null}
      {message ? <p className="terminal-message quiet">{message}</p> : null}
      {exitCode !== null ? (
        <div className="exit-bar">
          <span className="mono">[exited {exitCode}]</span>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      ) : null}
    </div>
  );
}

const shortcut = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform) ? "⇧⌘D" : "Ctrl+Shift+D";

/** xterm colors from the page's CSS variables, so light and dark follow the app. */
function readTheme(): ITheme {
  if (typeof getComputedStyle === "undefined") return {};
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim() || undefined;
  return {
    background: v("--term-bg"),
    foreground: v("--term-fg"),
    cursor: v("--term-cursor"),
    cursorAccent: v("--term-bg"),
    selectionBackground: v("--term-selection"),
  };
}
