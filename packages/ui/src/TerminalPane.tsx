/// <reference path="./ligatures.d.ts" />
import { useContext, useEffect, useRef, useState } from "react";
import { useShownSession } from "./watching.js";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type ITerminalAddon, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { AvenClient, Session } from "@aven/protocol";
import { fontState, onFontsLoaded, resolvedFont, terminalFontStack } from "./fonts.js";
import { X } from "lucide-react";
import { markOpen } from "./attached.js";
import { IconButton } from "./primitives/IconButton.js";
import { describeError } from "./errors.js";
import { DRAG_TYPE } from "./fileEnv.js";
import { isExited } from "./model.js";
import { ContextMenu, MenuItem, MenuSeparator, menuPoint } from "./primitives/Menu.js";
import { defaultSettings, getSettings, useSettings, type Settings } from "./settings.js";
import { osc52Text, writeClipboard } from "./terminalClipboard.js";
import { clampFontSize, clampLineHeight, crispGrid, fitGrid, SCROLLBAR_WIDTH } from "./terminalGrid.js";
import { TerminalKeyBar, useCoarsePointer, useKeyboardViewport } from "./TerminalKeyBar.js";
import { ctrlChar, keyBytes, type BarKey } from "./terminalKeys.js";
import { TerminalLink } from "./terminalLink.js";
import { attachLinks, linkPoint, useLinkMenu } from "./TerminalLinkMenu.js";
import { useFileLinks } from "./fileLinks/FileLinks.js";
import { fileLinkProvider } from "./fileLinks/terminal.js";
import { atlasChanged, redrawTerminals, registerTerminal } from "./terminalRedraw.js";
import { plainGlyphs } from "./terminalGlyphs.js";
import {
  browserClipboardHasImage,
  formatBytes,
  isPastableImage,
  PASTE_MAX_BYTES,
  pasteText,
  readBrowserClipboardImage,
  TerminalEnvContext,
  uploadPaste,
  type PasteItem,
} from "./terminalPaste.js";
import { webglGpu, webglUnavailable } from "./webgl.js";

/** The xterm options that come from Settings › Terminal. */
export function terminalFontOptions(s: Settings) {
  return {
    fontFamily: terminalFontStack(s.terminalFontFamily),
    fontSize: clampFontSize(s.terminalFontSize, defaultSettings().terminalFontSize),
    fontWeight: s.terminalFontWeight,
    fontWeightBold: s.terminalFontWeightBold,
    lineHeight: clampLineHeight(s.terminalLineHeight),
    // Claude Code and other TUIs draw hints in dim grey; this lifts them to a readable ratio
    // against the background (xterm leaves powerline and box glyphs alone).
    minimumContrastRatio: s.terminalMinimumContrast,
  };
}
import { onThemeChange } from "./theme/engine.js";

/**
 * One daemon session in an xterm.js terminal. Mount it with key={session.id}:
 * the terminal and its link live as long as the component.
 *
 * The pane carries what it measured as data attributes (data-renderer
 * webgl|dom, data-dpr, data-cell = device px per cell, data-grid, data-font =
 * the face the stack resolved to), and in development logs them on change.
 */
export function TerminalPane({
  client,
  session,
  visible,
  focusOnShow = true,
  onClose,
  onDistill,
  onAskAven,
}: {
  client: AvenClient | null;
  session: Session;
  visible: boolean;
  /** Take keyboard focus when shown (false for a tab coming to front in a tab group without focus). */
  focusOnShow?: boolean;
  onClose: () => void;
  /** "Distill selection": the selected terminal text, for the knowledge flow. */
  onDistill?: ((text: string) => void) | undefined;
  /** "Ask Aven about this": opens Ask Aven with the selected text quoted. */
  onAskAven?: ((text: string) => void) | undefined;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number; selection: string; image: boolean } | null>(null);
  const env = useContext(TerminalEnvContext);
  const envRef = useRef(env);
  envRef.current = env;
  const clientRef = useRef(client);
  clientRef.current = client;
  const [upload, setUpload] = useState<{ label: string; where: string; done: number; total: number; cancel: () => void } | null>(null);
  const uploading = useRef(false);
  const [dropping, setDropping] = useState(false);
  // "open here" in the Sessions table: this client has a terminal for it.
  useEffect(() => (client ? markOpen(session.id) : undefined), [client, session.id]);
  const distill = useRef(onDistill);
  distill.current = onDistill;
  const focusOnShowRef = useRef(focusOnShow);
  focusOnShowRef.current = focusOnShow;
  const pane = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const link = useRef<TerminalLink | null>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<() => void>(() => {});
  /**
   * Sends this pane's size to the session: only while it is shown, so a hidden tab, a terminal under the
   * chat view or another device's background tab never shrinks the PTY to xterm's 80x24. Several devices
   * share one PTY; the one in use claims it again when shown, focused, or its window comes back.
   */
  const claim = useRef<() => void>(() => {});
  const renderers = useRef<(s: Settings) => void>(() => {});
  /** Shown or hidden: a pane hidden for GL_PARK_MS gives back its WebGL context and takes a new one when shown. */
  const glShown = useRef<(shown: boolean) => void>(() => {});
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const remeasure = useRef<() => void>(() => {});
  const [message, setMessage] = useState<string | null>(null);
  // The key bar (TerminalKeyBar.tsx): on a touch screen while the terminal has focus. Ctrl is one-shot.
  const coarse = useCoarsePointer();
  const [typing, setTyping] = useState(false);
  const [ctrl, setCtrlState] = useState(false);
  const ctrlRef = useRef(false);
  const setCtrl = (on: boolean) => {
    ctrlRef.current = on;
    setCtrlState(on);
  };
  const [streamExit, setStreamExit] = useState<number | null>(null);
  const settings = useSettings();
  // Links in the output: a click opens the link menu (TerminalLinkMenu.tsx).
  const links = useLinkMenu(term, session.id, client?.machine ?? "");
  // File paths in it: a click opens their menu, Cmd/Ctrl+click the file (fileLinks/).
  const fileLinks = useFileLinks();
  const fileLinksRef = useRef(fileLinks);
  fileLinksRef.current = fileLinks;

  /**
   * Uploads images or dropped files to the session's machine and pastes
   * their paths (bracketed when the program asked for it, then a space, no
   * Enter). A host session on the desktop gets dropped files' own paths.
   */
  const pasteItems = async (items: PasteItem[], dropped?: File[]) => {
    const e = envRef.current;
    const c = clientRef.current;
    const notify = (text: string, bad = false) => (e.toast ? e.toast({ text, bad }) : setMessage(text));
    if (!term.current || items.length === 0) return;
    if (!c) return notify("Not connected: nothing was uploaded", true);
    const where = e.machineLabel?.(c.machine) ?? (c.machine || "this computer");
    if (!c.machine && dropped && e.hostPathForFile) {
      const own = dropped.map((f) => e.hostPathForFile!(f));
      if (own.every((p): p is string => !!p)) {
        term.current.paste(pasteText(own));
        term.current.focus();
        return;
      }
    }
    const name = (i: PasteItem) => i.name ?? "The image";
    const big = items.filter((i) => i.blob.size > PASTE_MAX_BYTES);
    for (const i of big) notify(`${name(i)} is ${formatBytes(i.blob.size)}, over the 20 MB limit for pasting: not uploaded`, true);
    const ok = items.filter((i) => i.blob.size <= PASTE_MAX_BYTES);
    if (ok.length === 0) return;
    if (uploading.current) return notify("This terminal is still uploading: wait for it or cancel it first", true);
    uploading.current = true;
    const label = ok.length > 1 ? `${ok.length} files` : (ok[0]!.name ?? "image");
    const ac = new AbortController();
    setUpload({ label, where, done: 0, total: ok.reduce((n, i) => n + i.blob.size, 0), cancel: () => ac.abort() });
    try {
      const paths = await uploadPaste(c, ok, { signal: ac.signal, onProgress: (done) => setUpload((u) => u && { ...u, done }) });
      if (!term.current) return;
      term.current.paste(pasteText(paths));
      term.current.focus();
    } catch (err) {
      if (ac.signal.aborted) notify("Upload cancelled");
      else notify(`Could not upload ${label === "image" ? "the image" : label} to ${where}: ${describeError(err)}`, true);
    } finally {
      uploading.current = false;
      setUpload(null);
    }
  };
  const pasteRef = useRef(pasteItems);
  pasteRef.current = pasteItems;

  /** The clipboard's image: the desktop reads it in main; a browser asks the async clipboard API. */
  const readImage = async (): Promise<Blob | null> => {
    const read = envRef.current.readClipboardImage;
    if (!read) return readBrowserClipboardImage();
    const bytes = await read().catch(() => null);
    return bytes && bytes.length > 0 ? new Blob([bytes as BlobPart], { type: "image/png" }) : null;
  };
  const readImageRef = useRef(readImage);
  readImageRef.current = readImage;

  useEffect(() => {
    const el = host.current!;
    const paneEl = pane.current!;
    const start = getSettings();
    let t: Terminal;
    try {
      t = new Terminal({
        ...terminalFontOptions(start),
        // The size the session's output is drawn for: a pane that opens hidden (an agent tab on its chat) replays
        // it before it can be measured, and at xterm's own 80x24 the program's cursor moves land in wrong cells.
        ...ptySize(session),
        cursorBlink: true,
        scrollback: 10_000,
        // terminal.unicode (wide emoji and symbols) and character joiners (ligatures) are proposed APIs.
        allowProposedApi: true,
        // Glyphs wider than their cell (some symbols in the fallback fonts) are scaled into it instead of overlapping the next one.
        rescaleOverlappingGlyphs: true,
        // A notch more than one line per wheel step, like Orca and VS Code's terminal.
        scrollSensitivity: 1.15,
        // A program that takes the mouse (Claude Code, vim, tmux) gets plain drags; Option+drag on a Mac
        // (Shift+drag elsewhere) still selects the terminal's text, as in Terminal.app and iTerm.
        macOptionClickForcesSelection: true,
        theme: readTheme(),
      });
      t.open(el);
    } catch (e) {
      setMessage(`Terminal could not start: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    term.current = t;
    // Unicode 11 widths: emoji and wide symbols take two cells, the way the
    // CLIs (which measure with wcwidth tables of that age or newer) expect,
    // so their redraws do not drift by a column.
    t.loadAddon(new Unicode11Addon());
    t.unicode.activeVersion = "11";
    // OSC 52 (terminalClipboard.ts): a program copies to the clipboard, only while this terminal has
    // the user's focus, so a program in a background tab cannot replace what the user copied.
    t.parser.registerOscHandler(52, (data) => {
      if (!getSettings().terminalProgramCopy) return true;
      if (!document.hasFocus() || !el.contains(document.activeElement)) return true;
      const text = osc52Text(data);
      if (text !== null) void writeClipboard(text);
      return true;
    });

    // Renderer: WebGL when allowed (GPU setting auto or on), else the
    // DOM renderer. Ligatures go first: the WebGL atlas picks up their
    // font-feature-settings only when it is (re)activated after them.
    let gl: WebglAddon | null = null;
    let lig: ITerminalAddon | null = null;
    let ligWanted = false;
    let renderer: "webgl" | "dom" = "dom";
    /**
     * Chromium keeps about 16 WebGL contexts per page and drops the oldest past that, and with kept worktree
     * views (keptViews.ts) there can be many more terminals than that. So a hidden terminal parks: after
     * GL_PARK_MS hidden it disposes its WebGL addon (which frees the context) and loads a new one when shown;
     * xterm keeps the buffer, so nothing is replayed. parked holds the loadGl argument to use then.
     */
    let parked: boolean | null = null;
    let parkTimer: ReturnType<typeof setTimeout> | undefined;
    /** The loadGl argument of the WebGL addon in use. */
    let glAllow = false;
    const loadGl = (allowSoftware: boolean) => {
      if (!visibleRef.current) {
        // Hidden from the start (a background tab, a kept view): the context waits until it is shown.
        parked = allowSoftware;
        return;
      }
      const reason = webglUnavailable(allowSoftware);
      if (reason) {
        logOnce(`WebGL renderer unavailable, using the DOM renderer: ${reason}`);
        return;
      }
      try {
        // Draw box-drawing, block and powerline glyphs itself so they line up even without a font for them.
        const a = new WebglAddon({ customGlyphs: true });
        a.onContextLoss(() => {
          logOnce("WebGL context lost, using the DOM renderer");
          a.dispose();
          if (gl === a) gl = null;
          renderer = "dom";
          // Lost while hidden (most likely Chromium's context limit dropping the oldest): try again when shown.
          if (!visibleRef.current) parked = allowSoftware;
          measure();
        });
        t.loadAddon(a);
        // The shared atlas reorganized (pages merged when full, or replaced): cells of every terminal may point at moved glyphs.
        a.onRemoveTextureAtlasCanvas(() => atlasChanged());
        a.onChangeTextureAtlas(() => atlasChanged());
        gl = a;
        glAllow = allowSoftware;
        renderer = "webgl";
        logOnce(`WebGL renderer on ${webglGpu() || "an unknown GPU"}`);
      } catch (e) {
        logOnce(`WebGL renderer failed to start, using the DOM renderer: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    let applied = "";
    renderers.current = (s) => {
      const key = `${s.terminalGpu}/${s.terminalLigatures}`;
      if (key === applied) return;
      const first = applied === "";
      applied = key;
      gl?.dispose();
      gl = null;
      parked = null;
      renderer = "dom";
      lig?.dispose();
      lig = null;
      ligWanted = s.terminalLigatures;
      const withGl = () => {
        if (s.terminalGpu !== "off") loadGl(s.terminalGpu === "on");
        fit.current();
        // A fresh renderer has no cells to go stale. Clearing the shared
        // atlas from a terminal that just opened would garble the others.
        if (!first) redrawTerminals();
      };
      if (!ligWanted) return withGl();
      // Loaded on demand: it carries a font parser (~200 KB). Character
      // joiners only take effect in the WebGL renderer.
      // The package names a CommonJS main it does not ship; import its ES module.
      void import("@xterm/addon-ligatures/lib/addon-ligatures.mjs")
        .then(({ LigaturesAddon }) => {
          if (!term.current || !ligWanted || applied !== key) return;
          const a: ITerminalAddon = new LigaturesAddon();
          lig = a;
          t.loadAddon(a);
        })
        .catch((e: unknown) => logOnce(`Ligatures unavailable: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => {
          if (term.current && applied === key) withGl();
        });
    };
    renderers.current(start);
    glShown.current = (shown) => {
      clearTimeout(parkTimer);
      parkTimer = undefined;
      if (shown) {
        if (parked === null || gl) return;
        const allow = parked;
        parked = null;
        loadGl(allow);
        measure();
        // The visible effect fits and redraws next.
        return;
      }
      if (!gl) return;
      parkTimer = setTimeout(() => {
        parkTimer = undefined;
        if (!gl || visibleRef.current) return;
        parked = glAllow;
        gl.dispose();
        gl = null;
        renderer = "dom";
        measure();
      }, GL_PARK_MS);
    };

    const glyphs = plainGlyphs();
    const l = new TerminalLink(session.id, {
      // Chunks go straight to xterm: it parses them as they come (UTF-8 and
      // escape sequences may span chunks, synchronized output DEC 2026
      // included) and paints at most once per animation frame.
      // Claude Code's ⏺ would draw as the color emoji: a plain ● instead (terminalGlyphs.ts).
      output: (d) => t.write(glyphs(d)),
      exited: (code) => setStreamExit(code),
      status: setMessage,
    });
    link.current = l;
    const unlinks = attachLinks(t, (c) => links.activate.current(c));
    const fileLinking = t.registerLinkProvider(
      fileLinkProvider(t, () => fileLinksRef.current?.resolver, (f, e, range) => {
        if (e.metaKey || e.ctrlKey) fileLinksRef.current?.follow(f);
        else fileLinksRef.current?.menu(f, { ...linkPoint(t, e, range), hint: true });
      }),
    );
    // Ctrl/Cmd+Shift+D: distill the selection (the shell never sees the key).
    t.attachCustomKeyEventHandler((e) => {
      // F6 and Shift+F6 leave the terminal for the next region (nav.ts focusRegion); the terminal never gets them.
      if (e.key === "F6" && !e.ctrlKey && !e.altKey && !e.metaKey) return false;
      // Ctrl+V (not macOS, where Cmd+V is the paste event below): an image on
      // the desktop's clipboard is pasted as its path; otherwise the
      // program gets ^V as before.
      if (e.type === "keydown" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.code === "KeyV" && !isMac && envRef.current.readClipboardImage && getSettings().terminalPasteImages) {
        e.preventDefault();
        void readImageRef.current().then((img) => (img ? pasteRef.current([{ blob: img }]) : l.write(new Uint8Array([0x16]))));
        return false;
      }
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
    t.onData((d) => {
      // The key bar's Ctrl applies to the next key typed on the on-screen keyboard.
      if (ctrlRef.current) {
        ctrlRef.current = false;
        setCtrlState(false);
        d = ctrlChar(d) ?? d;
      }
      l.write(enc.encode(d));
    });
    t.onBinary((d) => l.write(Uint8Array.from(d, (c) => c.charCodeAt(0) & 0xff)));
    // A hidden pane takes the session's size (below); only a shown one sends its own.
    t.onResize(({ cols, rows }) => visibleRef.current && l.resize(cols, rows));

    // A paste with no text but an image (Cmd+V, Ctrl+Shift+V, a browser's
    // paste): upload it and paste its path. Text pastes go on to xterm.
    const onPaste = (e: ClipboardEvent) => {
      const dt = e.clipboardData;
      if (!dt || !getSettings().terminalPasteImages || dt.getData("text/plain")) return;
      const files = [...dt.files].filter((f) => isPastableImage(f.type));
      if (files.length === 0 && !envRef.current.readClipboardImage) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (files.length > 0) return void pasteRef.current(files.map((blob) => ({ blob })));
      void readImageRef.current().then((img) => img && pasteRef.current([{ blob: img }]));
    };
    el.addEventListener("paste", onPaste, true);

    // No transform to pixel-snap the grid: Chromium already puts the composited WebGL canvas on
    // a device pixel when its layout position is fractional, and a fractional translate() turns
    // that off and resamples every glyph (measured blur at DPR 1 and 2, no gain at 1.25 or 1.5).
    let last = "";
    const measure = () => {
      const dpr = window.devicePixelRatio || 1;
      const cell = deviceCell(t);
      const info = {
        renderer,
        dpr: String(dpr),
        cell: cell ? `${round2(cell.width)}x${round2(cell.height)}` : "",
        grid: `${t.cols}x${t.rows}`,
        font: resolvedFont(String(t.options.fontFamily)) ?? "",
      };
      Object.assign(paneEl.dataset, info);
      const line = JSON.stringify(info);
      if (line !== last && debugTerminal()) console.debug(`[terminal ${session.id}] ${line}`);
      last = line;
    };

    fit.current = () => {
      // A hidden tab has no size; fitting it would shrink the PTY to nothing.
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      try {
        const css = cssCell(t);
        const pad = getComputedStyle(el);
        const px = (v: string) => parseFloat(v) || 0;
        const p = css
          ? fitGrid(
              {
                clientWidth: el.clientWidth,
                clientHeight: el.clientHeight,
                padding: { top: px(pad.paddingTop), right: px(pad.paddingRight), bottom: px(pad.paddingBottom), left: px(pad.paddingLeft) },
              },
              css,
              SCROLLBAR_WIDTH,
            )
          : null;
        if (!p) return;
        const cell = deviceCell(t);
        const g = cell ? crispGrid(p, cell, window.devicePixelRatio || 1) : p;
        if (g.cols !== t.cols || g.rows !== t.rows) t.resize(g.cols, g.rows);
      } catch {
        // Not measurable yet (renderer still starting); the next resize fits it.
      }
      measure();
    };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => fit.current());
    ro?.observe(el);
    fit.current();
    measure();
    claim.current = () => {
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      l.claim(t.cols, t.rows);
    };
    claim.current();
    const reclaim = () => {
      if (document.visibilityState === "visible" && !el.closest("[hidden]")) claim.current();
    };
    el.addEventListener("focusin", reclaim);
    window.addEventListener("focus", reclaim);
    document.addEventListener("visibilitychange", reclaim);

    // xterm measures the cell size once, with whatever font was ready then.
    // Make it measure again (setting the same fontFamily is a no-op, so
    // toggle it), refit, and redraw every terminal (the glyph atlas is
    // shared: see terminalRedraw.ts).
    const fontNow = () => fontState(String(t.options.fontFamily), Number(t.options.fontSize));
    let fonts = fontNow();
    remeasure.current = () => {
      fonts = fontNow();
      const f = String(t.options.fontFamily);
      t.options.fontFamily = `${f}, monospace`;
      t.options.fontFamily = f;
      fit.current();
      redrawTerminals();
    };
    // Any font on the page finishing a load fires this; only a change in
    // this terminal's own faces needs the re-measure.
    const unfonts = onFontsLoaded(() => {
      if (fontNow() !== fonts) remeasure.current();
    });
    const unregister = registerTerminal(t);
    logOnce(`dpr ${window.devicePixelRatio || 1}`);

    // devicePixelRatio changes (window moved to another display, zoom):
    // glyphs were rasterized for the old ratio, and the cell size changes.
    let dprQuery: MediaQueryList | undefined;
    const onDpr = () => {
      watchDpr();
      logOnce(`dpr changed to ${window.devicePixelRatio || 1}`);
      remeasure.current();
    };
    const watchDpr = () => {
      dprQuery?.removeEventListener?.("change", onDpr);
      dprQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      dprQuery?.addEventListener?.("change", onDpr);
    };
    watchDpr();

    // Theme, mode or accent changed (Settings › Appearance, or the OS scheme).
    const untheme = onThemeChange(() => {
      t.options.theme = readTheme();
      redrawTerminals();
    });

    return () => {
      unlinks();
      fileLinking.dispose();
      unregister();
      untheme();
      el.removeEventListener("paste", onPaste, true);
      dprQuery?.removeEventListener?.("change", onDpr);
      unfonts();
      ro?.disconnect();
      el.removeEventListener("focusin", reclaim);
      window.removeEventListener("focus", reclaim);
      document.removeEventListener("visibilitychange", reclaim);
      claim.current = () => {};
      clearTimeout(parkTimer);
      glShown.current = () => {};
      l.dispose();
      ligWanted = false;
      t.dispose();
      link.current = null;
      term.current = null;
    };
    // Keyed by session id by the parent, so this runs once per terminal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Settings › Terminal apply to open terminals as they change.
  const font = terminalFontOptions(settings);
  const fontKey = JSON.stringify(font);
  useEffect(() => {
    const t = term.current;
    if (!t) return;
    const o = t.options;
    if ((Object.keys(font) as (keyof typeof font)[]).every((k) => o[k] === font[k])) return;
    Object.assign(t.options, font);
    remeasure.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fontKey]);
  useEffect(() => {
    renderers.current(settings);
  }, [settings.terminalGpu, settings.terminalLigatures]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    link.current?.setClient(client);
  }, [client]);

  useShownSession(session.id, visible);

  // While hidden, the terminal keeps the PTY's size (another device or window may change it), so what the program
  // draws meanwhile lands where it belongs. Shown again at that size, it is right without a redraw: the program gets
  // no resize, so it would not send one.
  useEffect(() => {
    const t = term.current;
    const size = ptySize(session);
    if (visible || !t || !size) return;
    if (size.cols !== t.cols || size.rows !== t.rows) t.resize(size.cols, size.rows);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, session.cols, session.rows]);

  useEffect(() => {
    link.current?.setShown(visible);
    glShown.current(visible);
    if (!visible) return;
    fit.current();
    claim.current();
    if (focusOnShowRef.current) term.current?.focus();
    // A shown tab repaints all its rows: cells drawn before it was hidden
    // may point at atlas glyphs another terminal has since replaced, and
    // xterm's own refresh on show skips cells that did not change.
    redrawTerminals();
  }, [visible]);

  // Focus inside the terminal (xterm's textarea) is what opens a phone's keyboard.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const on = () => setTyping(true);
    const off = (e: FocusEvent) => setTyping(!!e.relatedTarget && el.contains(e.relatedTarget as Node));
    // The terminal may have taken focus already (focus on show runs first).
    setTyping(el.contains(document.activeElement));
    el.addEventListener("focusin", on);
    el.addEventListener("focusout", off);
    return () => {
      el.removeEventListener("focusin", on);
      el.removeEventListener("focusout", off);
    };
  }, []);

  const onBarKey = (k: BarKey) => {
    const t = term.current;
    if (!t) return;
    const withCtrl = ctrlRef.current;
    setCtrl(false);
    // As typed input: it goes through onData to the session and scrolls to the bottom.
    t.input(keyBytes(k, { appCursor: t.modes.applicationCursorKeysMode, ctrl: withCtrl }), true);
  };

  const act = (fn: () => void) => () => {
    setMenu(null);
    fn();
    term.current?.focus();
  };
  const pasteImage = () => void readImage().then((img) => (img ? pasteItems([{ blob: img }]) : (envRef.current.toast ?? ((t) => setMessage(t.text)))({ text: "The clipboard has no image", bad: true })));
  const paste = () =>
    void (navigator.clipboard?.readText() ?? Promise.resolve(""))
      .catch(() => "")
      .then((t) => {
        if (t) term.current?.paste(t);
        else if (getSettings().terminalPasteImages) void readImage().then((img) => img && pasteItems([{ blob: img }]));
      });
  const openMenu = (x: number, y: number) => {
    const selection = term.current?.getSelection() ?? "";
    setMenu({ x, y, selection, image: false });
    if (!getSettings().terminalPasteImages) return;
    const has = envRef.current.clipboardHasImage ?? (envRef.current.readClipboardImage ? null : browserClipboardHasImage);
    void (has ? has() : readImage().then(Boolean))
      .catch(() => false)
      .then((image) => image && setMenu((m) => (m && m.x === x && m.y === y ? { ...m, image: true } : m)));
  };
  const isFileDrag = (dt: DataTransfer) => dt.types.includes("Files") && !dt.types.includes(DRAG_TYPE);

  const exitCode = streamExit ?? (isExited(session) ? session.exitCode : null);
  const keyBar = coarse && typing && visible && exitCode === null;
  useKeyboardViewport(keyBar);

  return (
    <div
      className="terminal-pane"
      ref={pane}
      hidden={!visible}
      data-session={session.id}
      data-pane={`s:${session.id}`}
      data-drop={dropping ? "" : undefined}
      onDragOver={(e) => {
        if (!isFileDrag(e.dataTransfer)) return;
        // Always claimed, so a file dropped here never opens in the window.
        e.preventDefault();
        const on = settings.terminalPasteImages && !!client;
        e.dataTransfer.dropEffect = on ? "copy" : "none";
        setDropping(on);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!isFileDrag(e.dataTransfer)) return;
        e.preventDefault();
        setDropping(false);
        if (!getSettings().terminalPasteImages) return;
        const files = [...e.dataTransfer.files];
        void pasteItems(files.map((f) => ({ blob: f, name: f.name })), files);
      }}
    >
      <div
        className="terminal-host"
        ref={host}
        onContextMenu={(e) => {
          e.preventDefault();
          const p = menuPoint(e);
          openMenu(p.x, p.y);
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
          {menu.image && settings.terminalPasteImages ? (
            <MenuItem disabled={!client} title={client ? "Uploads it to this terminal's machine and pastes the path" : "Not connected"} onClick={act(pasteImage)}>
              <span className="grow">Paste image</span>
            </MenuItem>
          ) : null}
          <MenuItem onClick={act(() => term.current?.selectAll())}>
            <span className="grow">Select all</span>
          </MenuItem>
          {onDistill || onAskAven ? <MenuSeparator /> : null}
          {onAskAven ? (
            <MenuItem
              disabled={!menu.selection.trim()}
              title={menu.selection.trim() ? "Opens Ask Aven with the selection quoted and this terminal attached" : "Select terminal text first"}
              onClick={() => {
                setMenu(null);
                onAskAven(menu.selection);
              }}
            >
              <span className="grow">Ask Aven about this</span>
            </MenuItem>
          ) : null}
          {onDistill ? (
            <>
              <MenuItem disabled={!menu.selection.trim()} title={menu.selection.trim() ? undefined : "Select terminal text first"} onClick={act(() => onDistill(menu.selection))}>
                <span className="grow">Distill selection</span>
                <span className="muted small">{shortcut}</span>
              </MenuItem>
            </>
          ) : null}
        </ContextMenu>
      ) : null}
      {links.menu}
      {message ? <p className="terminal-message quiet">{message}</p> : null}
      {upload ? (
        <div className="exit-bar paste-bar">
          <span role="status">
            Uploading{" "}
            <span className="paste-name" title={upload.label}>
              {upload.label}
            </span>{" "}
            to {upload.where}…{" "}
            <span className="paste-progress">
              {formatBytes(upload.done)} of {formatBytes(upload.total)}
            </span>
          </span>
          <IconButton icon={X} label="Cancel" onClick={upload.cancel} />
        </div>
      ) : null}
      {keyBar ? <TerminalKeyBar ctrl={ctrl} onCtrl={setCtrl} onKey={onBarKey} /> : null}
      {exitCode !== null ? (
        <div className="exit-bar">
          <span className="mono">[exited {exitCode}]</span>
          <IconButton icon={X} label="Close" onClick={onClose} />
        </div>
      ) : null}
    </div>
  );
}

/** How long a hidden terminal keeps its WebGL context: switching tabs or worktrees and back within it costs nothing. */
export const GL_PARK_MS = 15_000;

const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
const shortcut = isMac ? "⇧⌘D" : "Ctrl+Shift+D";

/** Device pixels per cell, from the renderer xterm is using (not public API: null if it changes). */
/** The cell size in CSS pixels, as the renderer lays it out. */
function cssCell(t: Terminal): { width: number; height: number } | null {
  const core = (t as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } } } })._core;
  const c = core?._renderService?.dimensions?.css?.cell;
  return c && c.width > 0 && c.height > 0 ? { width: c.width, height: c.height } : null;
}

function deviceCell(t: Terminal): { width: number; height: number } | null {
  const core = (t as unknown as { _core?: { _renderService?: { dimensions?: { device?: { cell?: { width: number; height: number } } } } } })._core;
  const c = core?._renderService?.dimensions?.device?.cell;
  return c && c.width > 0 && c.height > 0 ? { width: c.width, height: c.height } : null;
}

/** The session's PTY size; null when the daemon did not say (or nonsense). */
function ptySize(s: Session): { cols: number; rows: number } | null {
  return s.cols >= 2 && s.rows >= 1 ? { cols: s.cols, rows: s.rows } : null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Dev builds, or localStorage aven.debug.terminal = "1" in a packaged one. */
function debugTerminal(): boolean {
  if ((import.meta as { env?: { DEV?: boolean } }).env?.DEV) return true;
  try {
    return globalThis.localStorage?.getItem("aven.debug.terminal") === "1";
  } catch {
    return false;
  }
}

const logged = new Set<string>();
/** Each renderer problem is reported once per page, not once per terminal or frame. */
function logOnce(msg: string): void {
  if (logged.has(msg)) return;
  logged.add(msg);
  console.info(`[terminal] ${msg}`);
}

const ansiNames = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

/** xterm colors from the page's CSS variables (the theme's tokens and its 16 ANSI colors). */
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
    ...Object.fromEntries(
      ansiNames.flatMap((n) => [
        [n, v(`--ansi-${n}`)],
        [`bright${n[0]!.toUpperCase()}${n.slice(1)}`, v(`--ansi-bright-${n}`)],
      ]),
    ),
  };
}
