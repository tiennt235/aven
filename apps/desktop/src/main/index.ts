import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, clipboard, dialog, ipcMain, net, Notification, powerMonitor, screen, shell } from "electron";
import electronUpdater from "electron-updater";
import { IPC, type BrowserCommand, type DaemonCommand, type OsNotification, type UpdateCommand } from "../shared/bridge";
import { allowDevToolsSockets, BrowserTabs, isExternalUrl } from "./browser";
import { DaemonLink, daemonBinary } from "./daemon";
import { mainWindowNavigation } from "./navigation";
import { DaemonGuard, upgradeWith } from "./daemonGuard";
import { clipboardHasImage, clipboardImagePng } from "./clipboardImage";
import { bundledAvend } from "./daemonVersion";
import { badgeText, Notifier } from "./notifications";
import { LogFile, teeConsole, updaterLogger } from "./logFile";
import { SettingsFile } from "./settings";
import { ThemeFiles } from "./themes";
import { placeWindow, WindowStateKeeper, type DisplayInfo } from "./windowState";
import { displayVersion, installKind, RELEASES, RELEASES_API, Updater, updateFileName, type GitHubRelease, type ReleaseFallback } from "./updater";
import windowIcon from "../../resources/icon.png?asset";
import { openRefusal } from "./hostFiles";

let win: BrowserWindow | null = null;

// Every terminal draws with its own WebGL context. Chromium keeps 16 per
// page and drops the oldest past that, which sends that terminal to the
// DOM renderer for good. VS Code raises the limit the same way.
app.commandLine.appendSwitch("max-active-webgl-contexts", "32");

// The update gate (.github/workflows/update-gate.yml) points a packaged
// build at a localhost feed and installs as soon as the download is done.
// Unset, packaged builds read GitHub Releases (electron-builder.yml publish).
const testFeed = process.env.AVEN_UPDATE_TEST_FEED;

// Everything main logs also goes to <logs>/main.log (macOS: ~/Library/Logs/Aven),
// 2 files of 5 MB at most; Settings › Updates opens the folder.
const logFile = new LogFile(app.getPath("logs"));
teeConsole(logFile);
const log = (scope: string) => (msg: string) => console.log(`[${scope}] ${msg}`);

const guard = new DaemonGuard({
  link: { restartDaemon: (kill) => link.restartDaemon(kill) },
  // Only packaged apps: a development daemon is whatever the developer runs.
  bundled: async () => (app.isPackaged || process.env.AVEN_DAEMON_VERSION_CHECK ? bundledAvend(daemonBinary()) : null),
  onNotice: (n) => win?.webContents.send(IPC.daemonNotice, n),
  // Linux and macOS: the old daemon re-execs the bundled avend, keeping its terminals and agents.
  upgrade: () => upgradeWith(daemonBinary())(),
  log: log("daemon"),
});

const link = new DaemonLink(
  (data) => win?.webContents.send(IPC.frame, data),
  (status) => {
    win?.webContents.send(IPC.status, status);
    if (status.state === "connected") void guard.onConnected();
  },
);

let updater: Updater | null = null;

const tabs = new BrowserTabs(
  () => win,
  (e) => win?.webContents.send(IPC.browserEvent, e),
);

const notifier = new Notifier({
  supported: () => Notification.isSupported(),
  create: (o) => new Notification(o),
  windowInFront: () => Boolean(win?.isVisible() && win.isFocused()),
  focusWindow: showWindow,
  emit: (e) => win?.webContents.send(IPC.notifyEvent, e),
  log: log("notifications"),
});

/** The app is quitting (or restarting into an update): closing the window closes it. */
let quitting = false;
/** The main window was closed, so hidden (macOS). */
let closedToDock = false;

/** Shows the main window in front: hidden by its close button, minimized, or behind other apps. */
function showWindow(): void {
  if (!win) return createWindow();
  closedToDock = false;
  if (win.webContents.isCrashed()) win.reload(); // its page crashed while hidden
  if (win.isMinimized()) win.restore();
  win.show();
  app.focus({ steal: true });
}

/** Where the window was last time (window-state.json); one main window, so one state. */
let windowState: WindowStateKeeper | null = null;
const displayInfo = (d: Electron.Display): DisplayInfo => ({ id: d.id, bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor });

function createWindow(): void {
  // An update that did not get to restart the app leaves this set.
  quitting = closedToDock = false;
  windowState ??= new WindowStateKeeper({
    path: join(app.getPath("userData"), "window-state.json"),
    displayMatching: (r) => displayInfo(screen.getDisplayMatching(r)),
  });
  // Same display, size and place as last time when it is still there; else
  // the default size on the display with the cursor.
  const placed = placeWindow(
    windowState.saved(),
    screen.getAllDisplays().map(displayInfo),
    displayInfo(screen.getDisplayNearestPoint(screen.getCursorScreenPoint())),
  );
  log("window")(
    `display ${placed.display.id} (scale ${placed.display.scaleFactor}), ${placed.bounds.width}x${placed.bounds.height} at ${placed.bounds.x},${placed.bounds.y}` +
      `${placed.maximized ? ", maximized" : ""}${placed.fullScreen ? ", full screen" : ""}${placed.restored ? "" : " (default)"}`,
  );
  const w = (win = new BrowserWindow({
    ...placed.bounds,
    minWidth: 720,
    minHeight: 480,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    // Linux and Windows show it in the task bar and window switcher (macOS takes the bundle's icon.icns).
    ...(process.platform === "darwin" ? {} : { icon: windowIcon }),
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  }));
  // Windows sizes a new window with the primary display's scale factor: on a
  // display with another one, set the bounds again once it is there.
  if (placed.display.scaleFactor !== screen.getPrimaryDisplay().scaleFactor) w.setBounds(placed.bounds);
  windowState.track(w, placed);
  // Hidden until the first paint (no white flash), then shown in the saved mode.
  w.once("ready-to-show", () => {
    if (placed.fullScreen) {
      // macOS: native full screen takes the display the window is on, so it
      // must be shown there first. Windows and Linux go full screen hidden.
      if (process.platform === "darwin") {
        w.show();
        w.setFullScreen(true);
      } else {
        w.setFullScreen(true);
        w.show();
      }
    } else if (placed.maximized) {
      w.maximize(); // shows it too
      w.show();
    } else {
      w.show();
    }
  });
  // macOS: closing the window hides it. The page derives notifications from
  // the machines it follows, so it has to stay. The Dock icon shows it again.
  // A crashed page is closed for good, so opening the app gives a new one.
  w.on("close", (e) => {
    if (process.platform !== "darwin" || quitting || w.webContents.isCrashed()) return;
    e.preventDefault();
    closedToDock = true;
    if (!w.isFullScreen()) return w.hide();
    // Hiding a full-screen window leaves its empty space on screen: leave that first.
    w.once("leave-full-screen", () => w.hide());
    w.setFullScreen(false);
  });
  win.on("closed", () => {
    win = null;
    notifier.clear();
    app.dock?.setBadge("");
    tabs.reset();
  });
  // A reload starts a renderer with no browser panes; drop the old one's views,
  // and give it a fresh daemon connection (its call ids restart at 1, which
  // would collide with the old renderer's still-open streams). The first load
  // keeps the link main already opened. Browser panes are separate web
  // contents, so their navigations never get here.
  let loaded = false;
  win.webContents.on("did-finish-load", () => (loaded = true));
  win.webContents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    tabs.closeAll();
    notifier.clear();
    if (loaded) link.restart();
  });
  win.webContents.on("render-process-gone", () => tabs.closeAll());
  // What the terminals report about their renderer (WebGL or DOM, GPU, DPR, context loss) goes to the app log.
  win.webContents.on("console-message", (e) => {
    if (e.message.startsWith("[terminal]")) console.log(e.message);
  });

  // The window only shows the app: its preload reaches the daemon, so a
  // link (from a previewed README, say) must never load a page into it.
  // Web links open in the user's browser; anything else is refused.
  const appUrl = process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(import.meta.dirname, "../renderer/index.html")).href;
  const keepInApp = (e: Electron.Event, url: string) => {
    const d = mainWindowNavigation(url, appUrl);
    if (d === "allow") return;
    e.preventDefault();
    if (d === "external") void shell.openExternal(url);
  };
  win.webContents.on("will-navigate", keepInApp);
  win.webContents.on("will-redirect", keepInApp);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (mainWindowNavigation(url, appUrl) === "external") void shell.openExternal(url);
    return { action: "deny" };
  });

  void win.loadURL(appUrl);
}

ipcMain.on(IPC.send, (_e, data: Uint8Array) => link.send(data));
ipcMain.on(IPC.requestStatus, (e) => e.sender.send(IPC.status, link.current()));
ipcMain.on(IPC.reconnect, () => link.retryNow());
ipcMain.on(IPC.openExternal, (_e, url: unknown) => {
  if (typeof url === "string" && isExternalUrl(url)) void shell.openExternal(url);
});
ipcMain.handle(IPC.copyText, (_e, text: unknown) => {
  if (typeof text === "string") clipboard.writeText(text);
});
ipcMain.handle(IPC.readClipboardImage, () => clipboardImagePng(clipboard));
ipcMain.handle(IPC.clipboardHasImage, () => clipboardHasImage(clipboard));
ipcMain.on(IPC.browserCommand, (_e, c: BrowserCommand) => tabs.handle(c));
ipcMain.on(IPC.updateCommand, (_e, c: UpdateCommand) => updater?.handle(c));
ipcMain.on(IPC.requestUpdate, (e) => {
  if (updater) e.sender.send(IPC.updateView, updater.view());
});
// Host files from the file viewer: opened with their default app unless
// they are programs (opening one would run it), or shown in their folder.
ipcMain.handle(IPC.openPath, async (_e, path: unknown) => {
  const refused = await openRefusal(path);
  if (refused) return refused;
  return shell.openPath(path as string);
});
ipcMain.on(IPC.showItemInFolder, (_e, path: unknown) => {
  if (typeof path === "string" && isAbsolute(path)) shell.showItemInFolder(path);
});
ipcMain.on(IPC.notifyShow, (_e, n: OsNotification) => notifier.show(n));
ipcMain.on(IPC.notifyWithdraw, (_e, ids: unknown) => notifier.withdraw(ids));
ipcMain.on(IPC.notifyBadge, (_e, count: unknown) => app.dock?.setBadge(badgeText(count)));
ipcMain.on(IPC.notifySettings, () => {
  // The bundle id is electron-builder.yml's appId.
  if (process.platform === "darwin") void shell.openExternal("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=dev.aven.desktop");
});
ipcMain.on(IPC.openLogs, () => {
  log("app")(`opening the logs folder ${logFile.dir}`);
  void shell.openPath(logFile.dir);
});
ipcMain.on(IPC.daemonCommand, (_e, c: DaemonCommand) => guard.handle(c));
ipcMain.on(IPC.requestDaemon, (e) => e.sender.send(IPC.daemonNotice, guard.current()));
// Themes: files in <userData>/themes (watched, so an agent can drop one in) and the choice.
let themeFiles: ThemeFiles | null = null;
const themes = () => (themeFiles ??= new ThemeFiles(join(app.getPath("userData"), "themes"), join(app.getPath("userData"), "theme.json")));
const str = (v: unknown) => (typeof v === "string" ? v : "");
ipcMain.handle(IPC.themesFolder, () => themes().folder);
ipcMain.handle(IPC.themesList, () => themes().list());
ipcMain.handle(IPC.themesWrite, (_e, file: unknown, text: unknown) => themes().write(str(file), str(text)));
ipcMain.handle(IPC.themesRemove, (_e, file: unknown) => themes().remove(str(file)));
ipcMain.handle(IPC.themeChoiceLoad, () => themes().loadChoice());
ipcMain.handle(IPC.themeChoiceSave, (_e, text: unknown) => themes().saveChoice(str(text)));
ipcMain.on(IPC.themesOpenFolder, () => {
  themes().list(); // creates the folder
  void shell.openPath(themes().folder);
});

// Every folder picker in the app comes here: Add project, the vault folder,
// the instant-session folder. createDirectory: New Folder on macOS (other
// platforms have it already); promptToCreate: Windows accepts a typed
// folder that does not exist yet (the caller creates it or reports it).
ipcMain.handle(IPC.pickDirectory, async (e, title: unknown) => {
  const opts: Electron.OpenDialogOptions = {
    title: typeof title === "string" && title ? title.slice(0, 120) : "Choose folder",
    properties: ["openDirectory", "createDirectory", "promptToCreate"],
  };
  const parent = BrowserWindow.fromWebContents(e.sender);
  const r = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
  return r.canceled ? null : (r.filePaths[0] ?? null);
});

/** The newest complete GitHub release, read from the public releases API (no token). */
function releaseFallback(u: typeof electronUpdater.autoUpdater): ReleaseFallback {
  return {
    updateFile: updateFileName(process.platform, process.arch),
    releases: async () => {
      const r = await net.fetch(RELEASES_API, { headers: { accept: "application/vnd.github+json" } });
      if (!r.ok) throw new Error(`GitHub releases: HTTP ${r.status}`);
      return (await r.json()) as GitHubRelease[];
    },
    // The generic provider reads <url>/latest*.yml and the files beside it.
    feed: (tag) =>
      u.setFeedURL(tag ? { provider: "generic", url: `${RELEASES}/download/${tag}` } : { provider: "github", owner: "tiennt235", repo: "aven" }),
  };
}

function startUpdater(): void {
  const { autoUpdater, CancellationToken } = electronUpdater;
  // electron-updater's own lines (feed URLs, differential plan, Squirrel.Mac proxy) go to the log file too.
  autoUpdater.logger = updaterLogger((level, msg) => (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(msg));
  if (testFeed) autoUpdater.setFeedURL({ provider: "generic", url: testFeed });
  log("updater")(`Aven ${app.getVersion()} on ${process.platform} ${process.arch}, packaged ${app.isPackaged}, log ${logFile.path}`);
  const settings = new SettingsFile(join(app.getPath("userData"), "settings.json"));
  updater = new Updater({
    updater: autoUpdater,
    install: installKind({ platform: process.platform, appImage: process.env.APPIMAGE, execPath: process.execPath, packaged: app.isPackaged }),
    currentVersion: displayVersion({ packaged: app.isPackaged, appVersion: app.getVersion(), envVersion: process.env.AVEN_VERSION, packageVersion: __AVEN_PACKAGE_VERSION__ }),
    settings,
    openExternal: (url) => void shell.openExternal(url),
    // quitAndInstall closes the window on its own path: write where it is first.
    beforeInstall: () => {
      quitting = true;
      windowState?.flush();
    },
    onView: (v) => win?.webContents.send(IPC.updateView, v),
    firstCheckMs: testFeed ? 1000 : undefined,
    installWhenReady: Boolean(testFeed && process.env.AVEN_UPDATE_TEST_INSTALL),
    log: log("updater"),
    fallback: testFeed ? undefined : releaseFallback(autoUpdater),
    newToken: () => new CancellationToken(),
    // electron-updater keeps a stalled download's promise and returns it to the next downloadUpdate.
    forgetDownload: () => void ((autoUpdater as unknown as { downloadPromise: unknown }).downloadPromise = null),
  });
  updater.start();
}

app.whenReady().then(() => {
  // Terminals draw with WebGL when Chromium allows it; say once what it
  // decided, so a DOM-renderer fallback (no GPU, blocklisted driver) is visible in the log.
  void app
    .getGPUInfo("basic")
    .then(() => {
      const st = app.getGPUFeatureStatus();
      log("gpu")(`webgl: ${st.webgl}, gpu compositing: ${st.gpu_compositing}, rasterization: ${st.rasterization}`);
      const d = screen.getPrimaryDisplay();
      log("gpu")(`displays: ${screen.getAllDisplays().length}, primary scale factor ${d.scaleFactor}`);
    })
    .catch(() => {});
  allowDevToolsSockets();
  startUpdater();
  link.start();
  themes().watch(() => win?.webContents.send(IPC.themesChanged));
  createWindow();
  // After sleep or a display change the GPU may have dropped the terminals'
  // glyph textures: they repaint (packages/ui terminalRedraw.ts).
  const redraw = () => win?.webContents.send(IPC.redrawTerminals);
  powerMonitor.on("resume", redraw);
  powerMonitor.on("unlock-screen", redraw);
  // A check due while asleep fires as the Mac wakes, often before the network is back.
  powerMonitor.on("resume", () => updater?.wake("resumed"));
  powerMonitor.on("unlock-screen", () => updater?.wake("unlocked"));
  screen.on("display-added", redraw);
  screen.on("display-removed", redraw);
  screen.on("display-metrics-changed", redraw);
  app.on("activate", () => {
    if (!win || closedToDock) showWindow();
  });
});

app.on("window-all-closed", () => {
  // The daemon keeps running; only the window goes away.
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  quitting = true;
  windowState?.flush();
  updater?.stop();
  themeFiles?.close();
  link.stop();
});
