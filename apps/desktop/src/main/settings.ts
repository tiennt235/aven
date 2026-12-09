import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { UpdateChannel } from "../shared/bridge";

/**
 * Settings the main process needs before any window loads (the renderer
 * keeps its own preferences in localStorage, see packages/ui settings.ts).
 */
export interface DesktopSettings {
  /** Pre-releases while every release is one; Stable skips them. */
  updateChannel: UpdateChannel;
  /** Check for updates on launch and every 4 hours. */
  autoUpdate: boolean;
}

export const defaultSettings: DesktopSettings = { updateChannel: "prerelease", autoUpdate: true };

/** A JSON file in the app's userData folder. Unknown or broken values fall back to the defaults. */
export class SettingsFile {
  private current: DesktopSettings;

  constructor(private readonly path: string) {
    this.current = load(path);
  }

  get(): DesktopSettings {
    return this.current;
  }

  set(patch: Partial<DesktopSettings>): DesktopSettings {
    this.current = sanitize({ ...this.current, ...patch });
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      // Write then rename, so a crash never leaves half a file.
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.current, null, 2) + "\n");
      renameSync(tmp, this.path);
    } catch {
      // Read-only profile: keep the change for this run.
    }
    return this.current;
  }
}

function load(path: string): DesktopSettings {
  try {
    return sanitize(JSON.parse(readFileSync(path, "utf8")) as Partial<DesktopSettings>);
  } catch {
    return defaultSettings;
  }
}

function sanitize(v: Partial<DesktopSettings> | null): DesktopSettings {
  const o = v && typeof v === "object" ? v : {};
  return {
    updateChannel: o.updateChannel === "stable" || o.updateChannel === "prerelease" ? o.updateChannel : defaultSettings.updateChannel,
    autoUpdate: typeof o.autoUpdate === "boolean" ? o.autoUpdate : defaultSettings.autoUpdate,
  };
}
