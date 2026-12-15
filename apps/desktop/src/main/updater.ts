import { accessSync, constants } from "node:fs";
import { dirname } from "node:path";
import type { UpdateChannel, UpdateCommand, UpdateState, UpdateView } from "../shared/bridge";
import type { DesktopSettings } from "./settings";

export const FIRST_CHECK_MS = 30_000;
export const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;
/** After a check finds a release still being published (no update file yet). */
export const RETRY_PUBLISHING_MS = 10 * 60 * 1000;
/** A download that receives no bytes for this long is stalled: cancelled, and Retry starts it again. */
export const STALL_MS = 60_000;
/** How often the stall watchdog looks. */
export const STALL_POLL_MS = 5_000;
/** How often a running download writes its progress to the log. */
export const PROGRESS_LOG_MS = 10_000;
/**
 * After a check fails on the network (the Mac woke before Wi-Fi was up, a
 * network change), it is tried again after each of these delays, then left
 * to the next periodic check.
 */
export const NETWORK_RETRY_MS = [30_000, 2 * 60_000, 10 * 60_000];
/** After a wake or unlock: let the network come up first. */
export const WAKE_CHECK_MS = 20_000;
/** A wake checks only when the last good check is at least this old (or the last one failed). */
export const WAKE_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * A failure of the network, not of the feed: worth trying again soon.
 * Chromium's net:: codes (electron-updater uses Electron's net module) and
 * Node's socket errors.
 */
export function isNetworkError(err: unknown): boolean {
  const m = String((err as Error)?.message ?? err);
  return /net::ERR_(NETWORK_CHANGED|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|ADDRESS_UNREACHABLE|NETWORK_IO_SUSPENDED|NETWORK_ACCESS_DENIED|TIMED_OUT|CONNECTION_(RESET|REFUSED|CLOSED|ABORTED|FAILED|TIMED_OUT)|PROXY_CONNECTION_FAILED|SSL_PROTOCOL_ERROR)|\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN)\b|socket hang up/.test(m);
}
export const RELEASES = "https://github.com/tiennt235/aven/releases";
/** Published releases, newest first (public repo: no token). */
export const RELEASES_API = "https://api.github.com/repos/tiennt235/aven/releases?per_page=30";

/** electron-updater's CancellationToken, as far as this module uses it. */
export interface Cancellable {
  cancel(): void;
}

/**
 * electron-updater's download-progress event. A full download counts the
 * file (total: its size); a differential one (macOS and AppImage, from the
 * blockmaps) counts only the changed blocks it fetches (total: their sum,
 * well under the file's size), and when it fails it falls back to a full
 * download whose events start again from 0 with the file's size.
 */
export interface DownloadProgress {
  percent: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
}

/** The part of electron-updater's AppUpdater this module drives (tests pass a fake). */
export interface AutoUpdater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  disableDifferentialDownload: boolean;
  on(event: "checking-for-update", fn: () => void): unknown;
  on(event: "update-available" | "update-not-available" | "update-downloaded" | "update-cancelled", fn: (info: UpdateInfo) => void): unknown;
  on(event: "download-progress", fn: (p: DownloadProgress) => void): unknown;
  on(event: "error", fn: (err: Error) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  /** The token must be one of electron-updater's CancellationTokens (UpdaterDeps.newToken). */
  downloadUpdate(token: never): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface UpdateInfo {
  version: string;
  releaseNotes?: string | { version: string; note: string | null }[] | null;
  /** The release's files; a full download's progress total is one of their sizes. */
  files?: { url: string; size?: number }[];
}

/** The fields of a GitHub API release this module reads. */
export interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string }[];
}

/**
 * When the newest release in GitHub's feed has no update file yet (its tag
 * shows up in the feed before its files are attached), the updater checks
 * the newest complete release instead. index.ts gives the real one.
 */
export interface ReleaseFallback {
  /** This platform's update file, as electron-updater names it. */
  updateFile: string;
  /** Releases newest first (RELEASES_API). */
  releases(): Promise<GitHubRelease[]>;
  /** Point electron-updater at one release's files; null: back to the GitHub feed. */
  feed(tag: string | null): void;
}

/** electron-updater's update file name for a platform and arch. */
export function updateFileName(platform: NodeJS.Platform, arch: string): string {
  if (platform === "darwin") return "latest-mac.yml";
  if (platform === "linux") return arch === "x64" ? "latest-linux.yml" : `latest-linux-${arch}.yml`;
  return "latest.yml";
}

/**
 * The release tag when a check failed because that GitHub release has no
 * update file (404 on .../releases/download/<tag>/latest*.yml); otherwise null.
 */
export function missingUpdateFile(err: unknown): string | null {
  const e = err as { code?: unknown; message?: unknown } | null;
  if (e?.code !== "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" || typeof e.message !== "string") return null;
  return /\/releases\/download\/([^/\s]+)\/latest[^/\s]*\.yml/.exec(e.message)?.[1] ?? null;
}

/** The newest published release with this update file, other than skip. */
export function completeRelease(releases: GitHubRelease[], updateFile: string, prerelease: boolean, skip: string): string | null {
  const r = releases.find(
    (r) => !r.draft && (prerelease || !r.prerelease) && r.tag_name !== skip && r.assets.some((a) => a.name === updateFile),
  );
  return r?.tag_name ?? null;
}

/**
 * How this install can update. inPlace: download and replace itself
 * (macOS zip, Windows NSIS, Linux AppImage). manual: tell the user and
 * link the release (Linux .deb, which needs the package manager).
 * blocked: cannot update from where it runs (message says why).
 */
export type InstallKind = { kind: "inPlace" } | { kind: "manual" } | { kind: "blocked"; message: string };

export interface InstallEnv {
  platform: NodeJS.Platform;
  /** Set by the AppImage runtime to the image's path. */
  appImage?: string | undefined;
  /** process.execPath */
  execPath: string;
  packaged: boolean;
  /** Whether a directory is writable; default: fs.access W_OK. */
  writable?: (dir: string) => boolean;
}

/**
 * The version Settings › Updates shows. A packaged app's is its own
 * (dist.mjs writes it into the bundled package.json). An unpackaged run's
 * app.getVersion() can be Electron's (45.x when started on out/main), so it
 * shows AVEN_VERSION, else the desktop package.json version, marked (dev).
 */
export function displayVersion(v: { packaged: boolean; appVersion: string; envVersion?: string | undefined; packageVersion: string }): string {
  if (v.packaged) return v.appVersion;
  return `${(v.envVersion || v.packageVersion).replace(/^v/, "")} (dev)`;
}

export function installKind(env: InstallEnv): InstallKind {
  if (!env.packaged) return { kind: "blocked", message: "Updates are off in development builds." };
  if (env.platform === "linux") return env.appImage ? { kind: "inPlace" } : { kind: "manual" };
  if (env.platform === "darwin") {
    const bundle = macBundle(env.execPath);
    const writable = env.writable ?? isWritable;
    // Gatekeeper runs a quarantined app opened from Downloads from a random
    // read-only path (App Translocation); a disk image is read-only too.
    if (bundle.includes("/AppTranslocation/") || !writable(dirname(bundle))) {
      return { kind: "blocked", message: "Move Aven to Applications to get updates." };
    }
  }
  return { kind: "inPlace" };
}

/** /Applications/Aven.app from /Applications/Aven.app/Contents/MacOS/Aven. */
export function macBundle(execPath: string): string {
  const i = execPath.lastIndexOf(".app/Contents/");
  return i >= 0 ? execPath.slice(0, i + 4) : dirname(execPath);
}

function isWritable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Release notes as plain text (GitHub gives HTML). */
export function notesText(n: UpdateInfo["releaseNotes"]): string {
  const raw = Array.isArray(n) ? n.map((x) => x.note ?? "").join("\n\n") : (n ?? "");
  const text = raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|li|h\d)>/gi, "\n")
    .replace(/<li>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > 4000 ? text.slice(0, 4000) + "…" : text;
}

export interface UpdaterDeps {
  updater: AutoUpdater;
  install: InstallKind;
  currentVersion: string;
  settings: { get(): DesktopSettings; set(p: Partial<DesktopSettings>): DesktopSettings };
  openExternal: (url: string) => void;
  /** Runs just before quitAndInstall quits the app (saves the window state). */
  beforeInstall?: () => void;
  onView: (v: UpdateView) => void;
  now?: () => number;
  /** Delay before the first check; tests and the update gate shorten it. */
  firstCheckMs?: number;
  /** Install as soon as the download is ready (AVEN_UPDATE_TEST_INSTALL, the update gate). */
  installWhenReady?: boolean;
  log?: (msg: string) => void;
  /** Off with a test feed: there is no GitHub feed to fall back from. */
  fallback?: ReleaseFallback;
  /** A new electron-updater CancellationToken, one per download. */
  newToken: () => Cancellable;
  /**
   * Drops electron-updater's record of a download in flight. A stalled
   * differential download does not see its cancellation until bytes arrive,
   * so its promise can stay pending, and electron-updater would hand a retry
   * that same dead promise ("already in progress").
   */
  forgetDownload?: () => void;
}

/** One download in flight, started by this module (autoDownload is off). */
interface Download {
  token: Cancellable;
  info: UpdateInfo;
  version: string;
  /** Sizes of the release's files: a total equal to none of them is a differential download. */
  sizes: number[];
  transferred: number;
  total: number;
  /** Time without new bytes, counted by the watchdog. */
  idleMs: number;
  /** Time since the last progress line in the log; null before the first. */
  sinceLogMs: number | null;
}

const MB = 1e6;
const mb = (n: number) => (n / MB).toFixed(1);

/**
 * The app's update cycle: a check 30 s after launch and every 4 hours (when
 * "Check automatically" is on) plus on demand, a background download, then
 * "ready" until the user restarts (or quits: autoInstallOnAppQuit).
 *
 * A release whose update file is missing (still being published) is not an
 * error: the check falls back to the newest complete release, shows "up to
 * date" with a note naming the pending one, and checks again in 10 minutes.
 *
 * The download is this module's own (autoDownload off, downloadUpdate with
 * a CancellationToken), so it can be watched: 60 s without a byte cancels
 * it. The first time, a full download (differential off) starts on its
 * own; when that stalls too the state is "stalled" and Retry (a check)
 * starts a new one. An error mid-download is retried the same way.
 */
export class Updater {
  private status: UpdateState = { state: "idle" };
  private lastChecked: number | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private every: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private checking = false;
  /** Network failures in a row; picks the next delay in NETWORK_RETRY_MS. */
  private netFailures = 0;
  /** Set by fail() during a check: the check did not get an answer. */
  private checkFailed: Error | null = null;
  /** The last check failed (any reason): a wake checks again. */
  private lastFailed = false;
  /** Set by a check that found a release with no update file. */
  private pending: string | null = null;
  /** During the fallback check: errors are logged, not shown. */
  private quiet = false;
  private dl: Download | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;

  constructor(private readonly d: UpdaterDeps) {
    this.now = d.now ?? Date.now;
    if (d.install.kind === "blocked") {
      this.status = { state: "unsupported", message: d.install.message };
      return;
    }
    const u = d.updater;
    // The download is started here (startDownload), not by electron-updater, so it can be cancelled.
    // A .deb cannot replace itself: it only learns the version, never downloads.
    u.autoDownload = false;
    u.autoInstallOnAppQuit = d.install.kind === "inPlace";
    u.allowPrerelease = d.settings.get().updateChannel === "prerelease";

    u.on("checking-for-update", () => this.set({ state: "checking" }));
    u.on("update-available", (info) => {
      this.set({ state: "available", version: info.version, notes: notesText(info.releaseNotes), manual: d.install.kind === "manual" });
      if (d.install.kind === "inPlace") this.startDownload(info);
    });
    u.on("update-not-available", () => this.set({ state: "none" }));
    u.on("download-progress", (p) => this.progress(p));
    u.on("update-cancelled", (info) => this.d.log?.(`download of ${info?.version ?? "the update"} cancelled`));
    u.on("update-downloaded", (info) => {
      if (this.dl) this.d.log?.(`downloaded ${info.version} (${mb(this.dl.transferred)} of ${mb(this.dl.total)} MB fetched)`);
      this.endDownload();
      this.set({ state: "ready", version: info.version });
      if (d.installWhenReady) this.install();
    });
    u.on("error", (err) => this.fail(err));
  }

  view(): UpdateView {
    const s = this.d.settings.get();
    return { status: this.status, currentVersion: this.d.currentVersion, channel: s.updateChannel, auto: s.autoUpdate, lastChecked: this.lastChecked };
  }

  /** Schedules the first and the periodic checks. */
  start(): void {
    if (this.status.state === "unsupported") return;
    this.schedule();
  }

  stop(): void {
    this.stopWatchdog();
    if (this.first) clearTimeout(this.first);
    if (this.every) clearInterval(this.every);
    if (this.retry) clearTimeout(this.retry);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.first = this.every = this.retry = this.wakeTimer = null;
  }

  /**
   * The computer woke or was unlocked. The periodic timer may fire before the
   * network is back (or not for hours), so check once the network has had a
   * moment, when the last good check is old or the last one failed.
   */
  wake(reason: string): void {
    if (this.status.state === "unsupported" || !this.d.settings.get().autoUpdate) return;
    const age = this.lastChecked === null ? Infinity : this.now() - this.lastChecked;
    if (!this.lastFailed && age < WAKE_MIN_AGE_MS) return;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.d.log?.(`${reason}: checking in ${Math.round(WAKE_CHECK_MS / 1000)} s`);
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      void this.check();
    }, WAKE_CHECK_MS);
  }

  handle(c: UpdateCommand): void {
    switch (c.op) {
      case "check":
        return void this.check();
      case "install":
        return this.install();
      case "setChannel":
        return this.setChannel(c.channel);
      case "setAuto":
        return this.setAuto(c.auto);
    }
  }

  async check(): Promise<void> {
    if (this.status.state === "unsupported" || this.checking) return;
    // A download in progress or done stays; checking again would only re-announce it.
    // A stalled or failed one is retried: the check finds the update and starts a new download.
    if (this.status.state === "ready" || this.dl) return;
    this.checking = true;
    this.pending = null;
    this.checkFailed = null;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.set({ state: "checking" });
    try {
      try {
        await this.d.updater.checkForUpdates();
      } catch (err) {
        this.fail(err as Error);
      }
      if (this.pending) await this.whilePublishing(this.pending);
    } finally {
      this.checking = false;
      const err = this.checkFailed;
      this.checkFailed = null;
      this.lastFailed = err !== null;
      // "Last checked" is the last check that got an answer, so a stuck updater shows.
      if (!err) {
        this.lastChecked = this.now();
        this.netFailures = 0;
      } else if (isNetworkError(err)) {
        this.retryAfterNetwork();
      }
      // checkForUpdates can resolve without an event (e.g. updater inactive).
      if (this.status.state === "checking") this.status = { state: "none" };
      this.emit();
    }
  }

  install(): void {
    const s = this.status;
    if (s.state === "ready") {
      this.d.log?.(`installing ${s.version}`);
      try {
        this.d.beforeInstall?.();
      } catch {
        // Never stand in the way of the update.
      }
      // Silent on Windows (no installer UI), and start the new version after.
      this.d.updater.quitAndInstall(true, true);
    } else if (s.state === "available" && s.manual) {
      this.d.openExternal(`${RELEASES}/tag/v${s.version.replace(/^v/, "")}`);
    }
  }

  private setChannel(channel: UpdateChannel): void {
    if (channel !== "prerelease" && channel !== "stable") return;
    this.d.settings.set({ updateChannel: channel });
    this.d.updater.allowPrerelease = channel === "prerelease";
    this.emit();
  }

  private setAuto(auto: boolean): void {
    this.d.settings.set({ autoUpdate: Boolean(auto) });
    this.stop();
    if (this.status.state !== "unsupported") this.schedule();
    this.emit();
  }

  private schedule(): void {
    if (!this.d.settings.get().autoUpdate) return;
    this.first = setTimeout(() => void this.check(), this.d.firstCheckMs ?? FIRST_CHECK_MS);
    this.every = setInterval(() => void this.check(), CHECK_EVERY_MS);
  }

  /** A check failed on the network: try again soon, a few times, before leaving it to the periodic check. */
  private retryAfterNetwork(): void {
    if (!this.d.settings.get().autoUpdate || this.retry) return;
    const delay = NETWORK_RETRY_MS[this.netFailures];
    this.netFailures++;
    if (delay === undefined) {
      this.d.log?.("network still failing; next try at the periodic check");
      return;
    }
    this.d.log?.(`network error; checking again in ${delay >= 60_000 ? `${delay / 60_000} min` : `${delay / 1000} s`}`);
    this.retry = setTimeout(() => void this.check(), delay);
  }

  /** The newest release has no update file yet: try the one before it, and again later. */
  private async whilePublishing(tag: string): Promise<void> {
    const f = this.d.fallback;
    if (f) {
      this.quiet = true;
      try {
        const prev = completeRelease(await f.releases(), f.updateFile, this.d.updater.allowPrerelease, tag);
        this.d.log?.(prev ? `checking ${prev}, the newest complete release` : "no complete release to fall back to");
        if (prev) {
          f.feed(prev);
          try {
            await this.d.updater.checkForUpdates();
          } finally {
            f.feed(null);
          }
        }
      } catch (err) {
        this.d.log?.(`fallback failed: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
      } finally {
        this.quiet = false;
      }
    }
    const s = this.status.state;
    if (s === "checking" || s === "none") this.status = { state: "none", pending: tag };
    if (this.d.settings.get().autoUpdate) this.retry = setTimeout(() => void this.check(), RETRY_PUBLISHING_MS);
  }

  /** Starts the download of an update the check found; a running one is cancelled first. */
  private startDownload(info: UpdateInfo): void {
    if (this.dl) this.dl.token.cancel();
    const u = this.d.updater;
    const token = this.d.newToken();
    const sizes = (info.files ?? []).map((f) => f.size).filter((n): n is number => typeof n === "number" && n > 0);
    this.dl = { token, info, version: info.version, sizes, transferred: 0, total: 0, idleMs: 0, sinceLogMs: null };
    this.d.log?.(`downloading ${info.version}${u.disableDifferentialDownload ? " (full download: differential off after a stall)" : ""}`);
    this.startWatchdog();
    u.downloadUpdate(token as never).then(
      () => {},
      (err: unknown) => {
        // Cancelled (a stall, or a newer download) or failed: errors also come as the "error" event.
        if (this.dl?.token === token) this.d.log?.(`download ended: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
      },
    );
  }

  private progress(p: DownloadProgress): void {
    const dl = this.dl;
    // Events from a cancelled download (a stall) arrive late: drop them.
    if (!dl) return;
    const total = Number.isFinite(p.total) && p.total! > 0 ? Math.round(p.total!) : 0;
    const raw = Number.isFinite(p.transferred) && p.transferred! > 0 ? Math.round(p.transferred!) : 0;
    const transferred = total ? Math.min(raw, total) : raw;
    if (total !== dl.total && dl.total) {
      // The differential download failed and electron-updater fell back to the whole file.
      this.d.log?.(`download restarted: ${mb(total)} MB (was ${mb(dl.total)} MB, a differential download that failed)`);
    }
    if (transferred !== dl.transferred || total !== dl.total) dl.idleMs = 0;
    dl.transferred = transferred;
    dl.total = total;
    const percent = total ? (transferred / total) * 100 : p.percent;
    const partial = total > 0 && dl.sizes.length > 0 && !dl.sizes.includes(total);
    this.status = {
      state: "downloading",
      version: dl.version,
      percent: Math.max(0, Math.min(100, Math.round(Number.isFinite(percent) ? percent : 0))),
      transferred,
      total,
      ...(partial ? { partial: true } : {}),
    };
    this.emit();
    if (dl.sinceLogMs === null || dl.sinceLogMs >= PROGRESS_LOG_MS) {
      dl.sinceLogMs = 0;
      const speed = p.bytesPerSecond ? `, ${mb(p.bytesPerSecond)} MB/s` : "";
      this.d.log?.(`progress ${mb(transferred)} of ${mb(total)} MB${partial ? " (differential: changed blocks only)" : ""}${speed}`);
    }
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.watchdog = setInterval(() => {
      const dl = this.dl;
      if (!dl) return this.stopWatchdog();
      dl.idleMs += STALL_POLL_MS;
      if (dl.sinceLogMs !== null) dl.sinceLogMs += STALL_POLL_MS;
      if (dl.idleMs >= STALL_MS) this.stall(dl);
    }, STALL_POLL_MS);
  }

  private stopWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
  }

  private endDownload(): void {
    this.dl = null;
    this.stopWatchdog();
  }

  /**
   * No bytes for STALL_MS: cancel and forget the download. The first stall
   * with differential downloads on (macOS and AppImage fetch only the
   * changed blocks of the zip, one range request each) starts a full
   * download at once, since the stall may be in that path; a full download
   * that stalls too is "stalled", for the user to Retry.
   */
  private stall(dl: Download): void {
    this.endDownload();
    const u = this.d.updater;
    const secs = Math.round(STALL_MS / 1000);
    this.d.log?.(`stalled: no bytes for ${secs} s at ${mb(dl.transferred)} of ${mb(dl.total)} MB; cancelling the download`);
    try {
      dl.token.cancel();
    } catch (err) {
      this.d.log?.(`cancel failed: ${String((err as Error)?.message ?? err)}`);
    }
    this.d.forgetDownload?.();
    if (!u.disableDifferentialDownload) {
      u.disableDifferentialDownload = true;
      this.d.log?.("retrying with a full download (differential off)");
      this.set({ state: "available", version: dl.version, notes: notesText(dl.info.releaseNotes), manual: false });
      this.startDownload(dl.info);
      return;
    }
    this.set({ state: "stalled", version: dl.version, transferred: dl.transferred, total: dl.total, message: `No data received for ${secs} s.` });
  }

  private fail(err: Error): void {
    const message = (err?.message || String(err)).split("\n")[0]!.slice(0, 300);
    if (this.quiet) {
      this.d.log?.(`fallback check: ${message}`);
      return;
    }
    const tag = this.checking ? missingUpdateFile(err) : null;
    if (tag) {
      if (!this.pending) this.d.log?.(`${tag} is still being published (no update file yet); checking again in 10 minutes`);
      this.pending = tag;
      return;
    }
    if (this.checking && !this.dl) this.checkFailed = err;
    const dl = this.dl;
    if (dl) {
      // Mid-download: the version stays, so Retry and the card can name it.
      this.endDownload();
      this.d.log?.(`download failed at ${mb(dl.transferred)} of ${mb(dl.total)} MB: ${message}`);
      this.set({ state: "error", message, version: dl.version });
      return;
    }
    this.d.log?.(`error: ${message}`);
    this.set({ state: "error", message });
  }

  private set(s: UpdateState): void {
    if (this.status.state === "unsupported") return;
    this.status = s;
    this.d.log?.(`state ${s.state === "available" ? JSON.stringify({ ...s, notes: s.notes ? `${s.notes.length} chars` : "" }) : JSON.stringify(s)}`);
    this.emit();
  }

  private emit(): void {
    this.d.onView(this.view());
  }
}
