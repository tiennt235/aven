import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateView } from "../shared/bridge";
import { defaultSettings, type DesktopSettings } from "./settings";
import {
  displayVersion,
  CHECK_EVERY_MS,
  completeRelease,
  FIRST_CHECK_MS,
  installKind,
  macBundle,
  missingUpdateFile,
  notesText,
  RETRY_PUBLISHING_MS,
  updateFileName,
  Updater,
  type AutoUpdater,
  type GitHubRelease,
  type InstallKind,
  type ReleaseFallback,
} from "./updater";

/** electron-updater's error for a release with no update file, as GitHubProvider throws it. */
function missingFile(tag: string, file = "latest-mac.yml") {
  const url = `https://github.com/tiennt235/aven/releases/download/${tag}/${file}`;
  return Object.assign(new Error(`Cannot find ${file} in the latest release artifacts (${url}): HttpError: 404 \n"method: GET url: ${url}"`), {
    code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
  });
}

const rel = (tag_name: string, files: string[], o: Partial<GitHubRelease> = {}): GitHubRelease => ({
  tag_name,
  draft: false,
  prerelease: true,
  assets: files.map((name) => ({ name })),
  ...o,
});

/** electron-updater's autoUpdater, driven by the test. */
class FakeUpdater extends EventEmitter implements AutoUpdater {
  autoDownload = true;
  autoInstallOnAppQuit = false;
  allowPrerelease = false;
  checks = 0;
  installs: [boolean | undefined, boolean | undefined][] = [];
  result: () => Promise<unknown> = async () => {
    this.emit("checking-for-update");
    this.emit("update-not-available", { version: "1.0.0" });
  };
  checkForUpdates() {
    this.checks++;
    return this.result();
  }
  quitAndInstall(a?: boolean, b?: boolean) {
    this.installs.push([a, b]);
  }
}

function memSettings(init: Partial<DesktopSettings> = {}) {
  let cur = { ...defaultSettings, ...init };
  return { get: () => cur, set: (p: Partial<DesktopSettings>) => (cur = { ...cur, ...p }) };
}

function setup(install: InstallKind = { kind: "inPlace" }, settings = memSettings(), fallback?: ReleaseFallback, beforeInstall?: () => void) {
  const u = new FakeUpdater();
  const views: UpdateView[] = [];
  const opened: string[] = [];
  const logs: string[] = [];
  const up = new Updater({
    updater: u,
    install,
    currentVersion: "1.0.0",
    settings,
    openExternal: (x) => opened.push(x),
    onView: (v) => views.push(v),
    now: () => 1000,
    log: (m) => logs.push(m),
    fallback,
    beforeInstall,
  });
  return { u, up, views, opened, settings, logs, last: () => views.at(-1)! };
}

/** A fallback over a fixed releases list, recording the feeds it sets. */
function fakeFallback(releases: GitHubRelease[] | (() => Promise<GitHubRelease[]>)) {
  const feeds: (string | null)[] = [];
  const f: ReleaseFallback = {
    updateFile: "latest-mac.yml",
    releases: typeof releases === "function" ? releases : async () => releases,
    feed: (tag) => void feeds.push(tag),
  };
  return { f, feeds };
}

/** electron-updater emits the error, then rejects the check with it. */
function failWith(u: FakeUpdater, err: Error) {
  return async () => {
    u.emit("checking-for-update");
    u.emit("error", err);
    throw err;
  };
}

describe("Updater", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("configures electron-updater from the install kind and channel", () => {
    const { u } = setup();
    expect([u.autoDownload, u.autoInstallOnAppQuit, u.allowPrerelease]).toEqual([true, true, true]);
    const deb = setup({ kind: "manual" }, memSettings({ updateChannel: "stable" })).u;
    expect([deb.autoDownload, deb.autoInstallOnAppQuit, deb.allowPrerelease]).toEqual([false, false, false]);
  });

  it("checks 30 s after start, then every 4 hours", async () => {
    const { u, up } = setup();
    up.start();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_MS - 1);
    expect(u.checks).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(u.checks).toBe(1);
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect(u.checks).toBe(2);
    up.stop();
  });

  it("does not schedule checks with Check automatically off; Check now still works", async () => {
    const { u, up, last } = setup({ kind: "inPlace" }, memSettings({ autoUpdate: false }));
    up.start();
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS * 2);
    expect(u.checks).toBe(0);
    up.handle({ op: "check" });
    await vi.runAllTimersAsync();
    expect(u.checks).toBe(1);
    expect(last().status).toEqual({ state: "none" });
    expect(last().lastChecked).toBe(1000);
  });

  it("walks available → downloading → ready, and installs on command", async () => {
    const { u, up, views, last } = setup();
    u.result = async () => {
      u.emit("checking-for-update");
      u.emit("update-available", { version: "1.1.0", releaseNotes: "<p>Fixes</p>" });
      u.emit("download-progress", { percent: 41.6 });
      u.emit("update-downloaded", { version: "1.1.0" });
    };
    await up.check();
    expect(views.map((v) => v.status.state)).toEqual(["checking", "checking", "available", "downloading", "ready", "ready"]);
    expect(views[2]!.status).toEqual({ state: "available", version: "1.1.0", notes: "Fixes", manual: false });
    expect(views[3]!.status).toEqual({ state: "downloading", version: "1.1.0", percent: 42 });
    expect(last().status).toEqual({ state: "ready", version: "1.1.0" });

    // Ready stays ready: no new check.
    await up.check();
    expect(u.checks).toBe(1);
    up.handle({ op: "install" });
    expect(u.installs).toEqual([[true, true]]);
  });

  it("saves the window state before quitAndInstall, and installs even when that fails", async () => {
    const order: string[] = [];
    const { u, up } = setup(undefined, undefined, undefined, () => {
      order.push(`save ${u.installs.length}`);
      throw new Error("disk full");
    });
    u.result = async () => {
      u.emit("update-available", { version: "1.1.0" });
      u.emit("update-downloaded", { version: "1.1.0" });
    };
    await up.check();
    up.handle({ op: "install" });
    expect(order).toEqual(["save 0"]);
    expect(u.installs).toEqual([[true, true]]);
  });

  it("reports errors from the event and from the rejected check", async () => {
    const { u, up, last } = setup();
    u.result = async () => {
      throw new Error("net::ERR_INTERNET_DISCONNECTED\nstack");
    };
    await up.check();
    expect(last().status).toEqual({ state: "error", message: "net::ERR_INTERNET_DISCONNECTED" });
    u.emit("error", new Error("bad sha512"));
    expect(last().status).toEqual({ state: "error", message: "bad sha512" });
  });

  it("a release with no update file yet is not an error: up to date, noted, checked again in 10 minutes", async () => {
    const { u, up, views, logs, last } = setup();
    u.result = failWith(u, missingFile("v0.4.3"));
    await up.check();
    expect(last().status).toEqual({ state: "none", pending: "v0.4.3" });
    expect(views.some((v) => v.status.state === "error")).toBe(false);
    expect(logs).toContain("v0.4.3 is still being published (no update file yet); checking again in 10 minutes");

    // Published now: the retry finds nothing pending.
    u.result = async () => void u.emit("update-not-available", { version: "1.0.0" });
    await vi.advanceTimersByTimeAsync(RETRY_PUBLISHING_MS - 1);
    expect(u.checks).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(u.checks).toBe(2);
    expect(last().status).toEqual({ state: "none" });
    await vi.advanceTimersByTimeAsync(RETRY_PUBLISHING_MS);
    expect(u.checks).toBe(2);
  });

  it("no retry with Check automatically off, and stop() cancels it", async () => {
    const off = setup({ kind: "inPlace" }, memSettings({ autoUpdate: false }));
    off.u.result = failWith(off.u, missingFile("v0.4.3"));
    await off.up.check();
    await vi.advanceTimersByTimeAsync(RETRY_PUBLISHING_MS);
    expect(off.u.checks).toBe(1);

    const on = setup();
    on.u.result = failWith(on.u, missingFile("v0.4.3"));
    await on.up.check();
    on.up.stop();
    await vi.advanceTimersByTimeAsync(RETRY_PUBLISHING_MS);
    expect(on.u.checks).toBe(1);
  });

  it("other errors stay errors, even with the same code but no release URL", async () => {
    const { u, up, last } = setup();
    u.result = failWith(u, Object.assign(new Error("Cannot find channel \"latest-mac.yml\" update info: HttpError: 404"), { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" }));
    await up.check();
    expect(last().status.state).toBe("error");
    u.result = failWith(u, new Error("HttpError: 500 on https://github.com/tiennt235/aven/releases/download/v0.4.3/latest-mac.yml"));
    await up.check();
    expect(last().status.state).toBe("error");
  });

  it("falls back to the newest complete release and offers it", async () => {
    const { f, feeds } = fakeFallback([
      rel("v0.4.3", []),
      rel("v0.4.2", ["Aven-0.4.2-mac-arm64.zip", "latest-mac.yml"]),
      rel("v0.4.1", ["latest-mac.yml"]),
    ]);
    const { u, up, last } = setup({ kind: "inPlace" }, memSettings(), f);
    // The second check is the fallback's, against v0.4.2's files.
    u.result = ((first) => async () => {
      if (u.checks === 1) return first();
      u.emit("checking-for-update");
      u.emit("update-available", { version: "0.4.2", releaseNotes: null });
    })(failWith(u, missingFile("v0.4.3")));
    await up.check();
    expect(u.checks).toBe(2);
    expect(feeds).toEqual(["v0.4.2", null]);
    expect(last().status).toEqual({ state: "available", version: "0.4.2", notes: "", manual: false });
  });

  it("the fallback finding nothing newer, or failing, still reads as up to date", async () => {
    const { f, feeds } = fakeFallback([rel("v0.4.3", []), rel("v0.4.2", ["latest-mac.yml"])]);
    const a = setup({ kind: "inPlace" }, memSettings(), f);
    a.u.result = ((first) => async () => {
      if (a.u.checks === 1) return first();
      a.u.emit("checking-for-update");
      a.u.emit("error", new Error("bad yaml"));
      throw new Error("bad yaml");
    })(failWith(a.u, missingFile("v0.4.3")));
    await a.up.check();
    expect(feeds).toEqual(["v0.4.2", null]);
    expect(a.last().status).toEqual({ state: "none", pending: "v0.4.3" });
    expect(a.logs).toContain("fallback check: bad yaml");

    const offline = fakeFallback(async () => {
      throw new Error("GitHub releases: HTTP 403");
    });
    const b = setup({ kind: "inPlace" }, memSettings(), offline.f);
    b.u.result = failWith(b.u, missingFile("v0.4.3"));
    await b.up.check();
    expect(b.u.checks).toBe(1);
    expect(offline.feeds).toEqual([]);
    expect(b.last().status).toEqual({ state: "none", pending: "v0.4.3" });
    expect(b.logs).toContain("fallback failed: GitHub releases: HTTP 403");
  });

  it(".deb: announces the version and opens the release page instead of installing", async () => {
    const { u, up, last, opened } = setup({ kind: "manual" });
    u.result = async () => void u.emit("update-available", { version: "1.1.0", releaseNotes: null });
    await up.check();
    expect(last().status).toEqual({ state: "available", version: "1.1.0", notes: "", manual: true });
    up.handle({ op: "install" });
    expect(u.installs).toEqual([]);
    expect(opened).toEqual(["https://github.com/tiennt235/aven/releases/tag/v1.1.0"]);
  });

  it("blocked installs never check", async () => {
    const { u, up, last } = setup({ kind: "blocked", message: "Move Aven to Applications to get updates." });
    up.start();
    up.handle({ op: "check" });
    await vi.runAllTimersAsync();
    expect(u.checks).toBe(0);
    expect(up.view().status).toEqual({ state: "unsupported", message: "Move Aven to Applications to get updates." });
    expect(last).toBeDefined();
  });

  it("persists the channel and Check automatically", async () => {
    const { u, up, settings, last } = setup();
    up.handle({ op: "setChannel", channel: "stable" });
    expect(u.allowPrerelease).toBe(false);
    expect(settings.get().updateChannel).toBe("stable");
    expect(last().channel).toBe("stable");
    up.start();
    up.handle({ op: "setAuto", auto: false });
    expect(settings.get().autoUpdate).toBe(false);
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect(u.checks).toBe(0);
  });

  it("installs at once when asked to (update gate)", async () => {
    const u = new FakeUpdater();
    new Updater({ updater: u, install: { kind: "inPlace" }, currentVersion: "0.0.1", settings: memSettings(), openExternal: () => {}, onView: () => {}, installWhenReady: true });
    u.emit("update-downloaded", { version: "0.0.2" });
    expect(u.installs).toHaveLength(1);
  });
});

describe("installKind", () => {
  const mac = (execPath: string, writable = true) => installKind({ platform: "darwin", execPath, packaged: true, writable: () => writable });
  it("Linux: AppImage updates in place, anything else (.deb) is manual", () => {
    expect(installKind({ platform: "linux", appImage: "/home/u/Aven.AppImage", execPath: "/tmp/.mount_x/aven", packaged: true })).toEqual({ kind: "inPlace" });
    expect(installKind({ platform: "linux", execPath: "/opt/Aven/aven", packaged: true })).toEqual({ kind: "manual" });
  });
  it("macOS: translocated or read-only copies cannot update", () => {
    expect(mac("/Applications/Aven.app/Contents/MacOS/Aven")).toEqual({ kind: "inPlace" });
    expect(mac("/private/var/folders/x/AppTranslocation/1234/d/Aven.app/Contents/MacOS/Aven").kind).toBe("blocked");
    expect(mac("/Volumes/Aven 1.0.0/Aven.app/Contents/MacOS/Aven", false)).toEqual({ kind: "blocked", message: "Move Aven to Applications to get updates." });
  });
  it("Windows updates in place; development builds never", () => {
    expect(installKind({ platform: "win32", execPath: "C:\\Aven\\Aven.exe", packaged: true })).toEqual({ kind: "inPlace" });
    expect(installKind({ platform: "darwin", execPath: "/x/Electron.app/Contents/MacOS/Electron", packaged: false }).kind).toBe("blocked");
  });
  it("macBundle finds the .app", () => {
    expect(macBundle("/Applications/Aven.app/Contents/MacOS/Aven")).toBe("/Applications/Aven.app");
  });
});

describe("release fallback helpers", () => {
  it("missingUpdateFile reads the tag from electron-updater's 404", () => {
    expect(missingUpdateFile(missingFile("v0.4.3"))).toBe("v0.4.3");
    expect(missingUpdateFile(missingFile("v1.0.0-beta.2", "latest-linux-arm64.yml"))).toBe("v1.0.0-beta.2");
    expect(missingUpdateFile(new Error("net::ERR_INTERNET_DISCONNECTED"))).toBeNull();
    expect(missingUpdateFile(null)).toBeNull();
  });
  it("completeRelease skips the pending tag, drafts, files missing and pre-releases on Stable", () => {
    const list = [
      rel("v0.4.3", ["latest-mac.yml"]),
      rel("v0.4.2", ["latest-mac.yml"], { draft: true }),
      rel("v0.4.1", ["latest.yml"]),
      rel("v0.4.0", ["latest-mac.yml"]),
      rel("v0.3.0", ["latest-mac.yml"], { prerelease: false }),
    ];
    expect(completeRelease(list, "latest-mac.yml", true, "v0.4.3")).toBe("v0.4.0");
    expect(completeRelease(list, "latest-mac.yml", false, "v0.4.3")).toBe("v0.3.0");
    expect(completeRelease(list, "latest-linux.yml", true, "v0.4.3")).toBeNull();
  });
  it("updateFileName matches electron-updater's names", () => {
    expect(updateFileName("darwin", "arm64")).toBe("latest-mac.yml");
    expect(updateFileName("win32", "x64")).toBe("latest.yml");
    expect(updateFileName("linux", "x64")).toBe("latest-linux.yml");
    expect(updateFileName("linux", "arm64")).toBe("latest-linux-arm64.yml");
  });
});

describe("notesText", () => {
  it("turns GitHub's HTML into text", () => {
    expect(notesText("<h2>What&#39;s new</h2><ul><li>A &amp; B</li><li>C</li></ul>")).toBe("What's new\n• A & B\n• C");
    expect(notesText([{ version: "1", note: "<p>x</p>" }, { version: "2", note: null }])).toBe("x");
    expect(notesText(undefined)).toBe("");
  });
});

describe("displayVersion", () => {
  it("shows a packaged app's own version", () => {
    expect(displayVersion({ packaged: true, appVersion: "1.2.3", envVersion: "v9.9.9", packageVersion: "0.0.0" })).toBe("1.2.3");
  });
  it("shows AVEN_VERSION or the package version, marked dev, never Electron's, when unpackaged", () => {
    expect(displayVersion({ packaged: false, appVersion: "45.6.1", envVersion: "v1.4.0-beta.2", packageVersion: "0.0.0" })).toBe("1.4.0-beta.2 (dev)");
    expect(displayVersion({ packaged: false, appVersion: "45.6.1", envVersion: undefined, packageVersion: "0.3.0" })).toBe("0.3.0 (dev)");
    expect(displayVersion({ packaged: false, appVersion: "45.6.1", envVersion: "", packageVersion: "0.3.0" })).toBe("0.3.0 (dev)");
  });
});
