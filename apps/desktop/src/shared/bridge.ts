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
}

export const IPC = {
  send: "aven:send",
  frame: "aven:frame",
  status: "aven:status",
  requestStatus: "aven:request-status",
  pickDirectory: "aven:pick-directory",
} as const;
