import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import { IPC, type AvenBridge, type LinkStatus } from "../shared/bridge";

function listen<T>(channel: string, cb: (v: T) => void): () => void {
  const h = (_e: IpcRendererEvent, v: T) => cb(v);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
}

const bridge: AvenBridge = {
  send: (data) => ipcRenderer.send(IPC.send, data),
  onFrame: (cb) => listen<Uint8Array>(IPC.frame, cb),
  onStatus: (cb) => listen<LinkStatus>(IPC.status, cb),
  requestStatus: () => ipcRenderer.send(IPC.requestStatus),
  pickDirectory: () => ipcRenderer.invoke(IPC.pickDirectory) as Promise<string | null>,
  getPathForFile: (file) => webUtils.getPathForFile(file) || null,
};

contextBridge.exposeInMainWorld("aven", bridge);
