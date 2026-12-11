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
  /** Opens the folder with the app's log files (main.log), where the updater writes. */
  openLogs?(): void;
}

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

export interface DaemonHost {
  send(c: DaemonCommand): void;
  onNotice(cb: (n: DaemonNotice) => void): () => void;
  request(): void;
}
