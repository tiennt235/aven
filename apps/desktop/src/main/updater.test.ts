import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateView } from "../shared/bridge";
import { defaultSettings, type DesktopSettings } from "./settings";
import { CHECK_EVERY_MS, FIRST_CHECK_MS, installKind, macBundle, notesText, Updater, type AutoUpdater, type InstallKind } from "./updater";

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

function setup(install: InstallKind = { kind: "inPlace" }, settings = memSettings()) {
  const u = new FakeUpdater();
  const views: UpdateView[] = [];
  const opened: string[] = [];
  const up = new Updater({ updater: u, install, currentVersion: "1.0.0", settings, openExternal: (x) => opened.push(x), onView: (v) => views.push(v), now: () => 1000 });
  return { u, up, views, opened, settings, last: () => views.at(-1)! };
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

describe("notesText", () => {
  it("turns GitHub's HTML into text", () => {
    expect(notesText("<h2>What&#39;s new</h2><ul><li>A &amp; B</li><li>C</li></ul>")).toBe("What's new\n• A & B\n• C");
    expect(notesText([{ version: "1", note: "<p>x</p>" }, { version: "2", note: null }])).toBe("x");
    expect(notesText(undefined)).toBe("");
  });
});
