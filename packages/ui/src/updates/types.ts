/**
 * The desktop shell's in-app updater (electron-updater in Electron's main
 * process) and its check of the background service's version. Web and
 * mobile clients have neither. Mirrors apps/desktop/src/shared/bridge.ts.
 */
export type UpdateState =
  | { state: "idle" }
  | { state: "checking" }
  /** manual: this install cannot replace itself (Linux .deb); install opens the release page. */
  | { state: "available"; version: string; notes: string; manual: boolean }
  | { state: "downloading"; version: string; percent: number }
  | { state: "ready"; version: string }
  /** pending: a newer release whose files are still being published (e.g. "v0.4.3"). */
  | { state: "none"; pending?: string }
  | { state: "error"; message: string }
  | { state: "unsupported"; message: string };

export type UpdateChannel = "prerelease" | "stable";

export interface UpdateView {
  status: UpdateState;
  currentVersion: string;
  channel: UpdateChannel;
  auto: boolean;
  lastChecked: number | null;
}

export type UpdateCommand =
  | { op: "check" }
  | { op: "install" }
  | { op: "setChannel"; channel: UpdateChannel }
  | { op: "setAuto"; auto: boolean };

export interface UpdatesHost {
  send(c: UpdateCommand): void;
  onView(cb: (v: UpdateView) => void): () => void;
  request(): void;
}

export type DaemonNotice =
  | { state: "none" }
  | { state: "outdated"; running: string; bundled: string; terminals: number; agents: number; protocolMismatch: boolean }
  | { state: "restarting" }
  | { state: "failed"; message: string };

export type DaemonCommand = { op: "restart" } | { op: "later" };

export interface DaemonHost {
  send(c: DaemonCommand): void;
  onNotice(cb: (n: DaemonNotice) => void): () => void;
  request(): void;
}
