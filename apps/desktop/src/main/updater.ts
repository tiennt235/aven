import { accessSync, constants } from "node:fs";
import { dirname } from "node:path";
import type { UpdateChannel, UpdateCommand, UpdateState, UpdateView } from "../shared/bridge";
import type { DesktopSettings } from "./settings";

export const FIRST_CHECK_MS = 30_000;
export const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;
/** After a check finds a release still being published (no update file yet). */
export const RETRY_PUBLISHING_MS = 10 * 60 * 1000;
export const RELEASES = "https://github.com/tiennt235/aven/releases";
/** Published releases, newest first (public repo: no token). */
export const RELEASES_API = "https://api.github.com/repos/tiennt235/aven/releases?per_page=30";

/** The part of electron-updater's AppUpdater this module drives (tests pass a fake). */
export interface AutoUpdater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  on(event: "checking-for-update", fn: () => void): unknown;
  on(event: "update-available" | "update-not-available" | "update-downloaded", fn: (info: UpdateInfo) => void): unknown;
  on(event: "download-progress", fn: (p: { percent: number }) => void): unknown;
  on(event: "error", fn: (err: Error) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface UpdateInfo {
  version: string;
  releaseNotes?: string | { version: string; note: string | null }[] | null;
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
}

/**
 * The app's update cycle: a check 30 s after launch and every 4 hours (when
 * "Check automatically" is on) plus on demand, a background download, then
 * "ready" until the user restarts (or quits: autoInstallOnAppQuit).
 *
 * A release whose update file is missing (still being published) is not an
 * error: the check falls back to the newest complete release, shows "up to
 * date" with a note naming the pending one, and checks again in 10 minutes.
 */
export class Updater {
  private status: UpdateState = { state: "idle" };
  private lastChecked: number | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private every: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private checking = false;
  /** Set by a check that found a release with no update file. */
  private pending: string | null = null;
  /** During the fallback check: errors are logged, not shown. */
  private quiet = false;
  private readonly now: () => number;

  constructor(private readonly d: UpdaterDeps) {
    this.now = d.now ?? Date.now;
    if (d.install.kind === "blocked") {
      this.status = { state: "unsupported", message: d.install.message };
      return;
    }
    const u = d.updater;
    // A .deb cannot replace itself: only learn the version, never download.
    u.autoDownload = d.install.kind === "inPlace";
    u.autoInstallOnAppQuit = d.install.kind === "inPlace";
    u.allowPrerelease = d.settings.get().updateChannel === "prerelease";

    u.on("checking-for-update", () => this.set({ state: "checking" }));
    // In place, the download starts right after (autoDownload).
    u.on("update-available", (info) =>
      this.set({ state: "available", version: info.version, notes: notesText(info.releaseNotes), manual: d.install.kind === "manual" }),
    );
    u.on("update-not-available", () => this.set({ state: "none" }));
    u.on("download-progress", (p) => {
      const s = this.status;
      const version = s.state === "downloading" || s.state === "available" ? s.version : "";
      this.set({ state: "downloading", version, percent: Math.max(0, Math.min(100, Math.round(p.percent))) });
    });
    u.on("update-downloaded", (info) => {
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
    if (this.first) clearTimeout(this.first);
    if (this.every) clearInterval(this.every);
    if (this.retry) clearTimeout(this.retry);
    this.first = this.every = this.retry = null;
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
    const s = this.status.state;
    if (s === "ready" || s === "downloading" || (s === "available" && this.d.install.kind === "inPlace")) return;
    this.checking = true;
    this.pending = null;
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
      this.lastChecked = this.now();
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
    this.d.log?.(`error: ${message}`);
    this.set({ state: "error", message });
  }

  private set(s: UpdateState): void {
    if (this.status.state === "unsupported") return;
    this.status = s;
    this.d.log?.(`state ${JSON.stringify(s)}`);
    this.emit();
  }

  private emit(): void {
    this.d.onView(this.view());
  }
}
