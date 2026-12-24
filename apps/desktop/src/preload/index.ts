import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import {
  IPC,
  type AvenBridge,
  type BrowserCommand,
  type BrowserTabEvent,
  type DaemonCommand,
  type DaemonNotice,
  type LinkStatus,
  type OsNotificationEvent,
  type ThemeFileEntry,
  type UpdateCommand,
  type UpdateView,
} from "../shared/bridge";

function listen<T>(channel: string, cb: (v: T) => void): () => void {
  const h = (_e: IpcRendererEvent, v: T) => cb(v);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
}

const cmd = (c: BrowserCommand) => ipcRenderer.send(IPC.browserCommand, c);

const bridge: AvenBridge = {
  send: (data) => ipcRenderer.send(IPC.send, data),
  onFrame: (cb) => listen<Uint8Array>(IPC.frame, cb),
  onStatus: (cb) => listen<LinkStatus>(IPC.status, cb),
  requestStatus: () => ipcRenderer.send(IPC.requestStatus),
  reconnect: () => ipcRenderer.send(IPC.reconnect),
  pickDirectory: (title?: string) => ipcRenderer.invoke(IPC.pickDirectory, title) as Promise<string | null>,
  getPathForFile: (file) => webUtils.getPathForFile(file) || null,
  openExternal: (url) => ipcRenderer.send(IPC.openExternal, url),
  openPath: (path) => ipcRenderer.invoke(IPC.openPath, path) as Promise<string>,
  showItemInFolder: (path) => ipcRenderer.send(IPC.showItemInFolder, path),
  copyText: (text) => ipcRenderer.invoke(IPC.copyText, text) as Promise<void>,
  readClipboardImage: () => ipcRenderer.invoke(IPC.readClipboardImage) as Promise<Uint8Array | null>,
  clipboardHasImage: () => ipcRenderer.invoke(IPC.clipboardHasImage) as Promise<boolean>,
  browser: {
    create: (tabId, url) => cmd({ op: "create", tabId, url }),
    navigate: (tabId, url) => cmd({ op: "navigate", tabId, url }),
    back: (tabId) => cmd({ op: "back", tabId }),
    forward: (tabId) => cmd({ op: "forward", tabId }),
    reload: (tabId) => cmd({ op: "reload", tabId }),
    toggleDevTools: (tabId) => cmd({ op: "toggleDevTools", tabId }),
    close: (tabId) => cmd({ op: "close", tabId }),
    setBounds: (tabId, bounds) => cmd({ op: "setBounds", tabId, bounds }),
    onEvent: (cb) => listen<BrowserTabEvent>(IPC.browserEvent, cb),
  },
  updates: {
    send: (c: UpdateCommand) => ipcRenderer.send(IPC.updateCommand, c),
    onView: (cb) => listen<UpdateView>(IPC.updateView, cb),
    request: () => ipcRenderer.send(IPC.requestUpdate),
    openLogs: () => ipcRenderer.send(IPC.openLogs),
  },
  daemon: {
    send: (c: DaemonCommand) => ipcRenderer.send(IPC.daemonCommand, c),
    onNotice: (cb) => listen<DaemonNotice>(IPC.daemonNotice, cb),
    request: () => ipcRenderer.send(IPC.requestDaemon),
  },
  themes: {
    folder: () => ipcRenderer.invoke(IPC.themesFolder) as Promise<string>,
    list: () => ipcRenderer.invoke(IPC.themesList) as Promise<ThemeFileEntry[]>,
    write: (file, text) => ipcRenderer.invoke(IPC.themesWrite, file, text) as Promise<void>,
    remove: (file) => ipcRenderer.invoke(IPC.themesRemove, file) as Promise<void>,
    onChange: (cb) => listen<void>(IPC.themesChanged, () => cb()),
    openFolder: () => ipcRenderer.send(IPC.themesOpenFolder),
    loadChoice: () => ipcRenderer.invoke(IPC.themeChoiceLoad) as Promise<string | null>,
    saveChoice: (text) => ipcRenderer.invoke(IPC.themeChoiceSave, text) as Promise<void>,
  },
  notifications: {
    show: (n) => ipcRenderer.send(IPC.notifyShow, n),
    withdraw: (ids) => ipcRenderer.send(IPC.notifyWithdraw, ids),
    setBadge: (count) => ipcRenderer.send(IPC.notifyBadge, count),
    openSettings: () => ipcRenderer.send(IPC.notifySettings),
    onEvent: (cb) => listen<OsNotificationEvent>(IPC.notifyEvent, cb),
  },
  onRedrawTerminals: (cb) => listen<void>(IPC.redrawTerminals, () => cb()),
};

contextBridge.exposeInMainWorld("aven", bridge);
