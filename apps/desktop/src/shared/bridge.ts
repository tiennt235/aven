/** Status of the main process's link to the host daemon. */
export type LinkStatus =
  | { state: "connecting" }
  | { state: "connected" }
  | { state: "disconnected"; reason: string };

/** API the preload script exposes to the renderer as `window.aven`. */
export interface AvenBridge {
  send(data: Uint8Array): void;
  onFrame(cb: (data: Uint8Array) => void): () => void;
  onStatus(cb: (s: LinkStatus) => void): () => void;
  /** Ask main for the current status (it is re-sent through onStatus). */
  requestStatus(): void;
  /** Native folder picker; resolves null when cancelled. */
  pickDirectory(): Promise<string | null>;
  /** Host path of a File dropped from the OS (Electron webUtils); null when it has none. */
  getPathForFile(file: File): string | null;
  /** Opens an http(s) or file URL in the user's default browser; anything else is ignored. */
  openExternal(url: string): void;
  /** Embedded browser tabs (WebContentsViews owned by main). */
  browser: BrowserBridge;
}

/** A rectangle in the window's content area, in CSS pixels. */
export interface ViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BrowserTabEvent =
  | { type: "state"; tabId: string; url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean }
  | { type: "open"; openerId: string; url: string };

/** Commands the renderer sends about one tab. Only http(s) URLs load. */
export type BrowserCommand =
  | { op: "create"; tabId: string; url: string }
  | { op: "navigate"; tabId: string; url: string }
  | { op: "back" | "forward" | "reload" | "toggleDevTools" | "close"; tabId: string }
  | { op: "setBounds"; tabId: string; bounds: ViewBounds | null };

export interface BrowserBridge {
  create(tabId: string, url: string): void;
  navigate(tabId: string, url: string): void;
  back(tabId: string): void;
  forward(tabId: string): void;
  reload(tabId: string): void;
  toggleDevTools(tabId: string): void;
  close(tabId: string): void;
  setBounds(tabId: string, bounds: ViewBounds | null): void;
  onEvent(cb: (e: BrowserTabEvent) => void): () => void;
}

export const IPC = {
  send: "aven:send",
  frame: "aven:frame",
  status: "aven:status",
  requestStatus: "aven:request-status",
  pickDirectory: "aven:pick-directory",
  openExternal: "aven:open-external",
  browserCommand: "aven:browser-command",
  browserEvent: "aven:browser-event",
} as const;
