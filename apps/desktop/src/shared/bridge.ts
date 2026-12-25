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
  /** Reconnect to the daemon now (starting it if it is not running) instead of waiting for the backoff. */
  reconnect(): void;
  /**
   * Native folder picker, with New Folder (macOS) and typing a folder that
   * does not exist yet (Windows); resolves null when cancelled. title names
   * what the folder is for ("Add project").
   */
  pickDirectory(title?: string): Promise<string | null>;
  /** Host path of a File dropped from the OS (Electron webUtils); null when it has none. */
  getPathForFile(file: File): string | null;
  /** Opens an http(s) or file URL in the user's default browser; anything else is ignored. */
  openExternal(url: string): void;
  /** Opens a host file with its default app (shell.openPath); resolves "" when it opened, else why not. Programs are refused. */
  openPath(path: string): Promise<string>;
  /** Shows a host file in Finder, Explorer or the file manager. */
  showItemInFolder(path: string): void;
  /** Puts text on the system clipboard (main's Electron clipboard). */
  copyText(text: string): Promise<void>;
  /** The system clipboard's image as PNG bytes (main's Electron clipboard); null when it has none. */
  readClipboardImage(): Promise<Uint8Array | null>;
  /** Whether the system clipboard holds an image, without encoding it. */
  clipboardHasImage(): Promise<boolean>;
  /** Embedded browser tabs (WebContentsViews owned by main). */
  browser: BrowserBridge;
  /** In-app updates (electron-updater, run by main). */
  updates: UpdatesBridge;
  /** The background service (avend) left from an older app version. */
  daemon: DaemonBridge;
  /** User themes and the theme choice, in the app's data folder (packages/ui ThemeHost). */
  themes: ThemesBridge;
  /** Called when the GPU may have dropped what terminals drew: the system woke from sleep, or a display was added, removed or changed. */
  onRedrawTerminals(cb: () => void): () => void;
  /** System notifications and the Dock count (packages/ui OsNotificationsHost). */
  notifications: NotificationsBridge;
}

export interface OsNotification {
  /** What it is about: another one with this id replaces it. */
  id: string;
  title: string;
  subtitle: string;
  body: string;
  silent: boolean;
  /** Shown while the window is in front too. */
  force?: boolean;
}

export type OsNotificationEvent = { type: "click"; id: string } | { type: "shown"; id: string } | { type: "failed"; id: string; message: string };

export interface NotificationsBridge {
  show(n: OsNotification): void;
  withdraw(ids: string[]): void;
  setBadge(count: number): void;
  /** Opens System Settings › Notifications at Aven. */
  openSettings(): void;
  onEvent(cb: (e: OsNotificationEvent) => void): () => void;
}

/** A theme file in the themes folder. */
export interface ThemeFileEntry {
  file: string;
  text: string;
}

export interface ThemesBridge {
  /** The themes folder's path. */
  folder(): Promise<string>;
  list(): Promise<ThemeFileEntry[]>;
  write(file: string, text: string): Promise<void>;
  remove(file: string): Promise<void>;
  /** Called when files in the folder change (an agent or a person wrote one). */
  onChange(cb: () => void): () => void;
  openFolder(): void;
  loadChoice(): Promise<string | null>;
  saveChoice(text: string): Promise<void>;
}

/**
 * Where the app's own update stands. "available" with manual set: this
 * install cannot replace itself (Linux .deb); install opens the release
 * page. "unsupported": updates cannot run here at all (development build,
 * or macOS running Aven from a disk image or a translocated copy).
 */
export type UpdateState =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "available"; version: string; notes: string; manual: boolean }
  /**
   * transferred and total are bytes (total 0: unknown). partial: a
   * differential download, whose total counts only the changed blocks.
   */
  | { state: "downloading"; version: string; percent: number; transferred: number; total: number; partial?: boolean }
  /** No bytes for 60 s: cancelled; a check (Retry) starts it again. message says why. */
  | { state: "stalled"; version: string; transferred: number; total: number; message: string }
  | { state: "ready"; version: string }
  /** pending: a newer release whose files are still being published (e.g. "v0.4.3"). */
  | { state: "none"; pending?: string }
  /** version: the download of that version failed mid-way (a check retries it). */
  | { state: "error"; message: string; version?: string }
  | { state: "unsupported"; message: string };

/** Pre-releases: every GitHub release. Stable: only releases not marked pre-release. */
export type UpdateChannel = "prerelease" | "stable";

export interface UpdateView {
  status: UpdateState;
  currentVersion: string;
  channel: UpdateChannel;
  /** Check on launch and every 4 hours. */
  auto: boolean;
  /** Unix ms of the last check that got an answer (a failed one does not count), null before the first. */
  lastChecked: number | null;
}

export type UpdateCommand =
  | { op: "check" }
  /** Ready: quit and install. Manual: open the release page. */
  | { op: "install" }
  | { op: "setChannel"; channel: UpdateChannel }
  | { op: "setAuto"; auto: boolean };

export interface UpdatesBridge {
  send(c: UpdateCommand): void;
  onView(cb: (v: UpdateView) => void): () => void;
  /** Ask main for the current view (it is re-sent through onView). */
  request(): void;
  /** Opens the folder with the app's log files (main.log, the previous one in main.old.log). */
  openLogs(): void;
}

/**
 * What main knows about the running avend when it is from an older app
 * version (see DaemonGuard in main/daemonGuard.ts).
 */
export type DaemonNotice =
  | { state: "none" }
  /**
   * Older and cannot talk to this app (protocol mismatch): nothing works
   * until it restarts, so the banner asks. Only for that case.
   */
  | { state: "outdated"; running: string; bundled: string; terminals: number; agents: number }
  /**
   * Older, with terminals or agents running, and not updatable in place
   * (a build before upgrade_daemon, Windows, or a failed hand-off). Nothing
   * is interrupted: main restarts it to the bundled build by itself once
   * none runs. Settings → Updates says so and offers Restart now.
   */
  | {
      state: "waiting";
      running: string;
      bundled: string;
      terminals: number;
      agents: number;
      /** Set when an in-place upgrade was tried and failed; "" when that build predates it. */
      upgradeError?: string;
    }
  | { state: "restarting" }
  | { state: "failed"; message: string }
  /**
   * The running daemon was upgraded in place to version. kept: it took over
   * the old one's terminals and agents (lost names what it could not keep);
   * false when it came back as a fresh process instead. at tells notices apart.
   */
  | { state: "upgraded"; version: string; kept: boolean; lost: string[]; at: number };

export type DaemonCommand = { op: "restart" };

export interface DaemonBridge {
  send(c: DaemonCommand): void;
  onNotice(cb: (n: DaemonNotice) => void): () => void;
  request(): void;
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
  reconnect: "aven:reconnect",
  pickDirectory: "aven:pick-directory",
  openExternal: "aven:open-external",
  openPath: "aven:open-path",
  showItemInFolder: "aven:show-item-in-folder",
  copyText: "aven:copy-text",
  readClipboardImage: "aven:read-clipboard-image",
  clipboardHasImage: "aven:clipboard-has-image",
  browserCommand: "aven:browser-command",
  browserEvent: "aven:browser-event",
  updateCommand: "aven:update-command",
  updateView: "aven:update-view",
  requestUpdate: "aven:request-update",
  openLogs: "aven:open-logs",
  daemonCommand: "aven:daemon-command",
  daemonNotice: "aven:daemon-notice",
  requestDaemon: "aven:request-daemon",
  themesFolder: "aven:themes-folder",
  themesList: "aven:themes-list",
  themesWrite: "aven:themes-write",
  themesRemove: "aven:themes-remove",
  themesChanged: "aven:themes-changed",
  themesOpenFolder: "aven:themes-open-folder",
  themeChoiceLoad: "aven:theme-choice-load",
  themeChoiceSave: "aven:theme-choice-save",
  redrawTerminals: "aven:redraw-terminals",
  notifyShow: "aven:notify-show",
  notifyWithdraw: "aven:notify-withdraw",
  notifyBadge: "aven:notify-badge",
  notifySettings: "aven:notify-settings",
  notifyEvent: "aven:notify-event",
} as const;
