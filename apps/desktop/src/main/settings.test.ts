import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings, SettingsFile } from "./settings";

describe("SettingsFile", () => {
  const dir = mkdtempSync(join(tmpdir(), "aven-settings-"));
  afterEach(() => rmSync(join(dir, "s"), { recursive: true, force: true }));
  const path = join(dir, "s", "settings.json");

  it("starts from the defaults and persists changes", () => {
    expect(new SettingsFile(path).get()).toEqual(defaultSettings);
    new SettingsFile(path).set({ updateChannel: "stable", autoUpdate: false });
    expect(new SettingsFile(path).get()).toEqual({ updateChannel: "stable", autoUpdate: false });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ updateChannel: "stable", autoUpdate: false });
  });

  it("ignores a broken file and unknown values", () => {
    new SettingsFile(path).set({});
    writeFileSync(path, "{not json");
    expect(new SettingsFile(path).get()).toEqual(defaultSettings);
    writeFileSync(path, JSON.stringify({ updateChannel: "nightly", autoUpdate: "yes" }));
    expect(new SettingsFile(path).get()).toEqual(defaultSettings);
  });
});
