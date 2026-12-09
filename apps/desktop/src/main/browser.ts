import { session, shell, WebContentsView, type BrowserWindow } from "electron";
import type { BrowserCommand, BrowserTabEvent, ViewBounds } from "../shared/bridge";

/** Embedded pages share one persistent session, apart from the app's own. */
export const BROWSER_PARTITION = "persist:aven-browser";

export function isWebUrl(url: string): boolean {
  try {
    const p = new URL(url).protocol;
    return p === "http:" || p === "https:";
  } catch {
    return false;
  }
}

/**
 * URLs shell.openExternal may get: http, https, mailto, and Obsidian's
 * "open a note" action (obsidian://open?vault=…&file=…), which the
 * knowledge graph opens. file: and every other scheme stay closed: the OS
 * would hand them to whatever program it picks, and a remote machine or an
 * agent can ask for a URL to be opened.
 */
export function isExternalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === "obsidian:") return u.host === "open" && (u.pathname === "" || u.pathname === "/");
    return ["http:", "https:", "mailto:"].includes(u.protocol);
  } catch {
    return false;
  }
}

/**
 * The browser pane's tabs: one WebContentsView each, layered over the
 * window and placed where the renderer's placeholder is. A tab without
 * bounds is hidden.
 */
export class BrowserTabs {
  private views = new Map<string, WebContentsView>();
  private sessionReady = false;

  constructor(
    private readonly window: () => BrowserWindow | null,
    private readonly emit: (e: BrowserTabEvent) => void,
  ) {}

  handle(c: BrowserCommand): void {
    if (c.op === "create") return this.create(c.tabId, c.url);
    const v = this.views.get(c.tabId);
    if (!v) return;
    const wc = v.webContents;
    switch (c.op) {
      case "navigate":
        if (isWebUrl(c.url)) void wc.loadURL(c.url).catch(() => {});
        return;
      case "back":
        if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        return;
      case "forward":
        if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        return;
      case "reload":
        wc.reload();
        return;
      case "toggleDevTools":
        if (wc.isDevToolsOpened()) wc.closeDevTools();
        else wc.openDevTools({ mode: "detach" });
        return;
      case "setBounds":
        return this.place(v, c.bounds);
      case "close":
        this.views.delete(c.tabId);
        this.window()?.contentView.removeChildView(v);
        wc.close();
        return;
    }
  }

  /** The window went away: its views go with it. */
  reset(): void {
    this.views.clear();
  }

  /**
   * The renderer that owns the tabs is gone (reload, crash): close every
   * view, or they stay on screen with no pane, tab or address bar to drive them.
   */
  closeAll(): void {
    const win = this.window();
    for (const v of this.views.values()) {
      win?.contentView.removeChildView(v);
      v.webContents.close();
    }
    this.views.clear();
  }

  private setupSession(): void {
    if (this.sessionReady) return;
    this.sessionReady = true;
    const s = session.fromPartition(BROWSER_PARTITION);
    // Pages get no camera, microphone, notifications and the like.
    s.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    s.setPermissionCheckHandler(() => false);
  }

  private create(tabId: string, url: string): void {
    const win = this.window();
    if (!win || this.views.has(tabId)) return;
    this.setupSession();
    const v = new WebContentsView({
      webPreferences: { partition: BROWSER_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    v.setVisible(false);
    win.contentView.addChildView(v);
    this.views.set(tabId, v);
    const wc = v.webContents;

    // New windows become tabs of the pane; other schemes go nowhere.
    wc.setWindowOpenHandler(({ url: u }) => {
      if (isWebUrl(u)) this.emit({ type: "open", openerId: tabId, url: u });
      return { action: "deny" };
    });
    const guard = (e: Electron.Event, u: string) => {
      if (!isWebUrl(u)) {
        e.preventDefault();
        if (u.startsWith("mailto:")) void shell.openExternal(u);
      }
    };
    wc.on("will-navigate", guard);
    wc.on("will-redirect", guard);

    const report = () => {
      if (wc.isDestroyed()) return;
      this.emit({
        type: "state",
        tabId,
        url: wc.getURL(),
        title: wc.getTitle(),
        loading: wc.isLoading(),
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      });
    };
    for (const ev of ["did-start-loading", "did-stop-loading", "did-navigate", "did-navigate-in-page", "page-title-updated", "did-fail-load"] as const) {
      wc.on(ev as "did-start-loading", report);
    }
    if (isWebUrl(url)) void wc.loadURL(url).catch(() => {});
  }

  private place(v: WebContentsView, b: ViewBounds | null): void {
    if (!b || b.width <= 0 || b.height <= 0) return v.setVisible(false);
    v.setBounds({ x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) });
    v.setVisible(true);
  }
}

/**
 * Headless Chromium refuses DevTools websockets that carry an Origin it
 * was not told to allow, and the renderer always sends one. The renderer's
 * own session drops it for loopback DevTools endpoints (the screencast
 * connects through a port forward on 127.0.0.1).
 */
export function allowDevToolsSockets(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["ws://127.0.0.1/*", "ws://localhost/*"] }, (d, cb) => {
    const headers = { ...d.requestHeaders };
    if (new URL(d.url).pathname.startsWith("/devtools/")) {
      for (const k of Object.keys(headers)) if (k.toLowerCase() === "origin") delete headers[k];
    }
    cb({ requestHeaders: headers });
  });
}
