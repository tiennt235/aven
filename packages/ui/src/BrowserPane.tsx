import { ArrowLeft, ArrowRight, Pencil, Play, Plus, RotateCw, SquareCode, Square, X } from "lucide-react";
import { IconButton } from "./primitives/IconButton.js";
import { tablistKeys } from "./primitives/Tabs.js";
import { Icon } from "./icons.js";
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { BrowserState, type BrowserInstance, type Worktree } from "@aven/protocol";
import type { BrowserPanes, PaneState, ViewBounds, WebTab } from "./browserHost.js";
import { CdpClient, modifiers, Screencast, type CdpSocketFactory, type PageInfo } from "./cdp.js";
import { describeError } from "./errors.js";
import { baseName } from "./files.js";
import { onOverlaysChange, overlapsOverlay } from "./overlay.js";
import type { Store, StoreState } from "./store.js";
import { isWebUrl, normalizeAddress } from "./urls.js";
import { useAction } from "./useAction.js";

/** What the toolbar does for a page that is a file Aven serves (htmlPreview.ts). */
export interface ServedPage {
  /** The file: its name labels the tab of a page without a title, its path is the tab's tooltip. */
  path: string;
  /** Opens the file's source in the editor; absent for a file that has none to edit (an image). */
  edit?: (() => void) | undefined;
  /** Reloads it, at a new URL when the daemon restarted since. */
  reload: () => void;
}

/** A worktree's browser pane: embedded web tabs (desktop) and its machine's headless browsers. */
export function BrowserPane({
  panes,
  paneKey,
  pane,
  machine,
  machineLabel,
  worktree,
  store,
  state,
  hostStore,
  cdpSocket,
  served,
}: {
  panes: BrowserPanes;
  paneKey: string;
  pane: PaneState;
  machine: string;
  machineLabel: string;
  worktree: Worktree;
  /** The worktree machine's store. */
  store: Store;
  state: StoreState;
  hostStore: Store;
  cdpSocket: CdpSocketFactory;
  /** Null for a page that is not a file Aven serves. */
  served?: ((tab: WebTab) => ServedPage | null) | undefined;
}) {
  const start = useAction();
  const headless = [...state.browsers.values()].filter((b) => b.worktreeId === worktree.id && b.state !== BrowserState.EXITED);
  const ids = [...pane.tabs.map((t) => t.id), ...headless.map((b) => b.id)];
  const active = pane.active && ids.includes(pane.active) ? pane.active : (ids[0] ?? null);
  const webTab = pane.tabs.find((t) => t.id === active);
  const browser = headless.find((b) => b.id === active);
  const noChrome = state.browserExecutable === "";

  // The pane closes itself when its last tab goes (closed by the user, or a
  // headless browser an agent ended), instead of leaving an empty placeholder.
  const hadTabs = useRef(ids.length > 0);
  useEffect(() => {
    if (ids.length > 0) hadTabs.current = true;
    else if (hadTabs.current) {
      hadTabs.current = false;
      panes.setOpen(paneKey, false);
    }
  }, [ids.length, panes, paneKey]);

  const startBrowser = async () => {
    const b = await start.run(() => store.startBrowser(worktree.id));
    if (b) panes.activate(paneKey, b.id);
  };

  return (
    <section className="browser-pane" aria-label="Browser">
      <div className="browser-tabs" role="tablist" aria-label="Browser tabs" onKeyDown={tablistKeys}>
        {pane.tabs.map((t) => {
          const file = served?.(t)?.path;
          const name = tabName(t, file);
          return (
            <div key={t.id} className={`btab ${t.id === active ? "active" : ""}`}>
              <button type="button" role="tab" aria-selected={t.id === active} className="btab-label" title={file ?? t.url} onClick={() => panes.activate(paneKey, t.id)}>
                {t.loading ? <span className="spinner" aria-label="loading" /> : null}
                <span className="ellipsis">{name}</span>
              </button>
              <button type="button" className="tab-close" aria-label={`Close tab ${name}`} onClick={() => panes.closeTab(paneKey, t.id)}>
                <Icon icon={X} />
              </button>
            </div>
          );
        })}
        {headless.map((b) => (
          <div key={b.id} className={`btab headless ${b.id === active ? "active" : ""}`}>
            <button type="button" role="tab" aria-selected={b.id === active} className="btab-label" title={`Headless Chromium on ${machineLabel}`} onClick={() => panes.activate(paneKey, b.id)}>
              <span className="tag">headless</span>
              <span className="ellipsis">{machineLabel}</span>
            </button>
          </div>
        ))}
        <button type="button" className="tab-new" aria-label="New browser tab" title="New tab" onClick={() => panes.openTab(paneKey, "")}>
          <Icon icon={Plus} />
        </button>
        <span className="grow" />
        <IconButton
          icon={Play}
          label={start.busy ? "Starting…" : "Start browser"}
          description={noChrome ? `No Chrome or Chromium found on ${machineLabel}` : `Start a headless Chromium on ${machineLabel} for agents in this worktree`}
          busy={start.busy}
          disabled={!state.client || noChrome}
          onClick={() => void startBrowser()}
        />
        <IconButton icon={X} label="Close browser pane" onClick={() => panes.setOpen(paneKey, false)} />
      </div>
      {start.error ? <p className="form-error pad" role="alert">{start.error}</p> : null}
      {webTab ? <WebTabView key={webTab.id} panes={panes} paneKey={paneKey} tab={webTab} served={served?.(webTab) ?? null} /> : null}
      {browser ? (
        <HeadlessView key={browser.id} browser={browser} machine={machine} machineLabel={machineLabel} store={store} hostStore={hostStore} cdpSocket={cdpSocket} />
      ) : null}
      {!webTab && !browser ? (
        <div className="browser-empty">
          <p className="quiet">
            Open a page with + or start a headless browser on {machineLabel} for agents to drive. Links that agents open can show up here too
            (Settings → Open links and HTML files in).
          </p>
        </div>
      ) : null}
    </section>
  );
}

/** A tab's label: the page's title, else the served file's name, else the host. Chromium titles an untitled page with its URL, which for a served file holds the token. */
function tabName(t: WebTab, file: string | undefined): string {
  if (file && (!t.title || t.url.includes(t.title))) return baseName(file);
  return t.title || hostOf(t.url) || "New tab";
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function AddressBar({
  url,
  onGo,
  back,
  forward,
  reload,
  extra,
  autoFocus = false,
}: {
  url: string;
  onGo: (url: string) => void;
  back?: (() => void) | undefined;
  forward?: (() => void) | undefined;
  reload?: (() => void) | undefined;
  extra?: ReactNode;
  /** Focus the address field on mount (a new, blank tab). */
  autoFocus?: boolean;
}) {
  const [text, setText] = useState(url);
  const [error, setError] = useState<string | null>(null);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setText(url);
  }, [url]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const u = normalizeAddress(text);
    if (!isWebUrl(u)) return setError("Only http and https addresses open here.");
    setError(null);
    editing.current = false;
    onGo(u);
  };
  return (
    <form className="address-bar" onSubmit={submit}>
      <IconButton icon={ArrowLeft} label="Back" disabled={!back} onClick={back} />
      <IconButton icon={ArrowRight} label="Forward" disabled={!forward} onClick={forward} />
      <IconButton icon={RotateCw} label="Reload" disabled={!reload} onClick={reload} />
      <input
        className="input mono"
        aria-label="Address"
        placeholder="localhost:3000"
        value={text}
        autoFocus={autoFocus}
        onFocus={(e) => {
          editing.current = true;
          e.currentTarget.select();
        }}
        onBlur={() => (editing.current = false)}
        onChange={(e) => setText(e.target.value)}
      />
      {extra}
      {error ? (
        <span className="bad-text" role="alert">
          {error}
        </span>
      ) : null}
    </form>
  );
}

/**
 * An embedded tab: the shell's web view sits over the placeholder. Web
 * clients get a link. Also the instant window's browser tabs.
 */
export function WebTabView({ panes, paneKey, tab, served = null, autoFocus = false }: { panes: BrowserPanes; paneKey: string; tab: WebTab; served?: ServedPage | null; autoFocus?: boolean }) {
  const host = panes.host;
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!host || !el) return;
    let last = "";
    const push = () => {
      const r = el.getBoundingClientRect();
      let b: ViewBounds | null =
        r.width > 0 && r.height > 0 && document.visibilityState !== "hidden"
          ? { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
          : null;
      // The native view would cover a menu, dialog or toast over it: hide it meanwhile.
      if (b && overlapsOverlay(b, el)) b = null;
      const k = JSON.stringify(b);
      if (k === last) return;
      last = k;
      host.setBounds(tab.id, b);
    };
    push();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(push);
    ro?.observe(el);
    window.addEventListener("resize", push);
    window.addEventListener("scroll", push, true);
    const unoverlays = onOverlaysChange(push);
    // Layout above the pane can move it without resizing it.
    const timer = setInterval(push, 300);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", push);
      window.removeEventListener("scroll", push, true);
      clearInterval(timer);
      unoverlays();
      host.setBounds(tab.id, null);
    };
  }, [host, tab.id]);

  return (
    <div className="browser-body">
      <AddressBar
        url={tab.url}
        autoFocus={autoFocus}
        onGo={(u) => panes.navigate(paneKey, tab.id, u)}
        back={host && tab.canGoBack ? () => host.back(tab.id) : undefined}
        forward={host && tab.canGoForward ? () => host.forward(tab.id) : undefined}
        reload={host && tab.url ? (served?.reload ?? (() => host.reload(tab.id))) : undefined}
        extra={
          host ? (
            <>
              {served?.edit ? <IconButton icon={Pencil} label="Edit source" onClick={served.edit} /> : null}
              <IconButton icon={SquareCode} label="DevTools" onClick={() => host.toggleDevTools(tab.id)} />
            </>
          ) : null
        }
      />
      {host ? (
        <div ref={ref} className="web-view-slot" data-tab={tab.id} />
      ) : (
        <div className="browser-empty">
          {tab.url ? (
            <p>
              This client has no embedded browser.{" "}
              <a href={tab.url} target="_blank" rel="noreferrer noopener">
                Open {tab.url} in a new tab
              </a>
            </p>
          ) : (
            <p className="quiet">Type an address above.</p>
          )}
        </div>
      )}
    </div>
  );
}

/** The DevTools URL of a machine's browser as the host reaches it (through a forward for remotes). */
export async function hostCdpUrl(b: BrowserInstance, machine: string, hostStore: Store): Promise<string> {
  if (!machine) return b.browserWsUrl;
  const fw = await hostStore.startPortForward(machine, b.cdpPort);
  const u = new URL(b.browserWsUrl);
  u.hostname = "127.0.0.1";
  u.port = String(fw.localPort);
  return u.toString();
}

/** A machine's headless browser: screencast on a canvas, input sent back over CDP. */
function HeadlessView({
  browser,
  machine,
  machineLabel,
  store,
  hostStore,
  cdpSocket,
}: {
  browser: BrowserInstance;
  machine: string;
  machineLabel: string;
  store: Store;
  hostStore: Store;
  cdpSocket: CdpSocketFactory;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const cast = useRef<Screencast | null>(null);
  const [status, setStatus] = useState<{ state: "connecting" | "live" | "error"; text?: string }>({ state: "connecting" });
  const [info, setInfo] = useState<PageInfo>({ url: "", title: "" });
  const stop = useAction();
  const running = browser.state === BrowserState.RUNNING;

  useEffect(() => {
    if (!running) return;
    let live = true;
    let cdp: CdpClient | null = null;
    let sc: Screencast | null = null;
    setStatus({ state: "connecting" });
    void (async () => {
      try {
        const url = await hostCdpUrl(browser, machine, hostStore);
        cdp = await CdpClient.connect(url, cdpSocket);
        if (!live) return cdp.close();
        cdp.onClose((why) => live && setStatus({ state: "error", text: why }));
        sc = new Screencast(cdp, (f) => draw(canvas.current, f.data), (i) => live && setInfo(i));
        await sc.start();
        if (!live) return;
        cast.current = sc;
        setStatus({ state: "live" });
      } catch (e) {
        if (live) setStatus({ state: "error", text: describeError(e) });
      }
    })();
    return () => {
      live = false;
      cast.current = null;
      sc?.stop();
      cdp?.close();
    };
    // The browser's identity and its port decide the connection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browser.id, browser.cdpPort, running, machine, cdpSocket]);

  // Wheel needs a non-passive listener to keep the pane from scrolling.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const sc = cast.current;
      if (!sc) return;
      e.preventDefault();
      const [x, y] = pagePoint(el, sc, e);
      sc.wheel(x, y, e.deltaX, e.deltaY, modifiers(e));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const mouse = (type: "mousePressed" | "mouseReleased" | "mouseMoved") => (e: ReactMouseEvent<HTMLCanvasElement>) => {
    const sc = cast.current;
    if (!sc) return;
    if (type === "mousePressed") e.currentTarget.focus();
    const [x, y] = pagePoint(e.currentTarget, sc, e);
    const button = type === "mouseMoved" ? (e.buttons & 1 ? 0 : -1) : e.button;
    sc.mouse(type, x, y, button, type === "mouseMoved" ? 0 : Math.max(1, e.detail), modifiers(e));
  };
  const key = (type: "keyDown" | "keyUp") => (e: ReactKeyboardEvent<HTMLCanvasElement>) => {
    const sc = cast.current;
    if (!sc) return;
    e.preventDefault();
    sc.key(type, { key: e.key, code: e.code, keyCode: e.keyCode, mods: modifiers(e) });
  };

  return (
    <div className="browser-body">
      <AddressBar
        url={info.url === "about:blank" ? "" : info.url}
        onGo={(u) => void cast.current?.navigate(u)}
        back={status.state === "live" ? () => void cast.current?.history(-1) : undefined}
        forward={status.state === "live" ? () => void cast.current?.history(1) : undefined}
        reload={status.state === "live" ? () => void cast.current?.reload() : undefined}
        extra={
          <IconButton icon={Square} label="Stop" disabled={stop.busy} onClick={() => void stop.run(() => store.stopBrowser(browser.id))} />
        }
      />
      <div className="cdp-hint">
        <span className="muted">Headless Chromium on {machineLabel}. Agents started in this worktree get</span>{" "}
        <code className="mono" title="Chrome DevTools endpoint on the machine">
          AVEN_CDP_URL={browser.browserWsUrl}
        </code>
        {status.state !== "live" ? (
          <span className={status.state === "error" ? "bad-text" : "muted"} role={status.state === "error" ? "alert" : "status"}>
            {" "}
            · {!running ? "starting…" : status.state === "connecting" ? "connecting…" : status.text}
          </span>
        ) : null}
        {stop.error ? <span className="bad-text"> · {stop.error}</span> : null}
      </div>
      <div className="screencast">
        <canvas
          ref={canvas}
          tabIndex={0}
          aria-label={`Screen of ${info.title || "headless browser"}`}
          width={1280}
          height={800}
          onMouseDown={mouse("mousePressed")}
          onMouseUp={mouse("mouseReleased")}
          onMouseMove={mouse("mouseMoved")}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={key("keyDown")}
          onKeyUp={key("keyUp")}
        />
      </div>
    </div>
  );
}

function pagePoint(el: HTMLElement, sc: Screencast, e: { clientX: number; clientY: number }): [number, number] {
  const r = el.getBoundingClientRect();
  const s = sc.pageSize();
  if (r.width === 0 || r.height === 0) return [0, 0];
  return [Math.round(((e.clientX - r.left) * s.width) / r.width), Math.round(((e.clientY - r.top) * s.height) / r.height)];
}

function draw(el: HTMLCanvasElement | null, data: string): void {
  if (!el) return;
  el.dataset.frames = String(Number(el.dataset.frames ?? 0) + 1);
  if (typeof Image === "undefined") return;
  const img = new Image();
  img.onload = () => {
    const ctx = el.getContext("2d");
    if (!ctx) return;
    if (el.width !== img.naturalWidth || el.height !== img.naturalHeight) {
      el.width = img.naturalWidth;
      el.height = img.naturalHeight;
    }
    ctx.drawImage(img, 0, 0);
  };
  img.src = `data:image/jpeg;base64,${data}`;
}
