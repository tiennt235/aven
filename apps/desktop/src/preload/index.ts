import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import {
  IPC,
  type AvenBridge,
  type BrowserCommand,
  type BrowserTabEvent,
  type DaemonCommand,
  type DaemonNotice,
  type LinkStatus,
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
  pickDirectory: () => ipcRenderer.invoke(IPC.pickDirectory) as Promise<string | null>,
  getPathForFile: (file) => webUtils.getPathForFile(file) || null,
  openExternal: (url) => ipcRenderer.send(IPC.openExternal, url),
  copyText: (text) => ipcRenderer.invoke(IPC.copyText, text) as Promise<void>,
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
  },
  daemon: {
    send: (c: DaemonCommand) => ipcRenderer.send(IPC.daemonCommand, c),
    onNotice: (cb) => listen<DaemonNotice>(IPC.daemonNotice, cb),
    request: () => ipcRenderer.send(IPC.requestDaemon),
  },
};

contextBridge.exposeInMainWorld("aven", bridge);
