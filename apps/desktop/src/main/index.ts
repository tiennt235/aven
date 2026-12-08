import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { IPC, type BrowserCommand } from "../shared/bridge";
import { allowDevToolsSockets, BrowserTabs, isExternalUrl } from "./browser";
import { DaemonLink } from "./daemon";

let win: BrowserWindow | null = null;

const link = new DaemonLink(
  (data) => win?.webContents.send(IPC.frame, data),
  (status) => win?.webContents.send(IPC.status, status),
);

const tabs = new BrowserTabs(
  () => win,
  (e) => win?.webContents.send(IPC.browserEvent, e),
);

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.once("ready-to-show", () => win?.show());
  win.on("closed", () => {
    win = null;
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
    if (loaded) link.restart();
  });
  win.webContents.on("render-process-gone", () => tabs.closeAll());

  // Links open in the user's browser, never inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https:") || url.startsWith("http:")) void shell.openExternal(url);
    return { action: "deny" };
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(import.meta.dirname, "../renderer/index.html"));
  }
}

ipcMain.on(IPC.send, (_e, data: Uint8Array) => link.send(data));
ipcMain.on(IPC.requestStatus, (e) => e.sender.send(IPC.status, link.current()));
ipcMain.on(IPC.openExternal, (_e, url: unknown) => {
  if (typeof url === "string" && isExternalUrl(url)) void shell.openExternal(url);
});
ipcMain.on(IPC.browserCommand, (_e, c: BrowserCommand) => tabs.handle(c));
ipcMain.handle(IPC.pickDirectory, async (e) => {
  const opts: Electron.OpenDialogOptions = { title: "Add project", properties: ["openDirectory"] };
  const parent = BrowserWindow.fromWebContents(e.sender);
  const r = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
  return r.canceled ? null : (r.filePaths[0] ?? null);
});

app.whenReady().then(() => {
  allowDevToolsSockets();
  link.start();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  // The daemon keeps running; only the window goes away.
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => link.stop());
