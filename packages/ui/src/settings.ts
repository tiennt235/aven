import { useSyncExternalStore } from "react";

/** User preferences, kept in localStorage on this client. */
export interface Settings {
  /** Where URLs that agents and terminals open go. */
  openUrlsIn: "system" | "aven";
  /** Status bar: this machine's CPU, memory, disk and network. */
  statusBarStats: boolean;
  /** Status bar: Claude Code and Codex subscription usage. */
  statusBarUsage: boolean;
  /** Terminal font family typed by the user; "" uses the native monospace face of this OS. */
  terminalFontFamily: string;
  terminalFontSize: number;
  terminalFontWeight: TerminalFontWeight;
  terminalFontWeightBold: TerminalFontWeight;
  /** 1.0–1.4; 1 keeps box drawing and block glyphs touching. */
  terminalLineHeight: number;
  /**
   * xterm's minimumContrastRatio: text colours are lightened or darkened until they reach this
   * ratio against their background. 1 is off, 4.5 is WCAG AA (VS Code's default), 7 is AAA.
   */
  terminalMinimumContrast: TerminalContrast;
  /** Programming ligatures (WebGL renderer only). */
  terminalLigatures: boolean;
  /**
   * "auto": WebGL on a hardware GPU, else the DOM renderer; "on": WebGL also
   * on a software rasterizer (VMs, remote desktops); "off": always the DOM renderer.
   */
  terminalGpu: TerminalGpu;
  /** An image pasted or a file dropped into a terminal is uploaded to the session's machine and its path pasted. */
  terminalPasteImages: boolean;
  /** × on a running worktree terminal tab asks first (Stop it / Keep running in background / Cancel). */
  confirmCloseRunning: boolean;
  /** The folder new instant sessions start in, on the host; "" is the home folder. */
  instantCwd: string;
}

export type TerminalGpu = "auto" | "on" | "off";

export type TerminalContrast = 1 | 4.5 | 7;

export type TerminalFontWeight = "300" | "normal" | "500" | "600" | "bold";

/** macOS terminals traditionally use 13 px (Terminal.app, iTerm2); other systems render 14 px closer to the same physical size. */
const isMacPlatform = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");

const defaults: Settings = {
  openUrlsIn: "system",
  statusBarStats: true,
  statusBarUsage: true,
  terminalFontFamily: "",
  terminalFontSize: isMacPlatform ? 13 : 14,
  terminalFontWeight: "normal",
  terminalFontWeightBold: "bold",
  terminalLineHeight: 1,
  terminalMinimumContrast: 4.5,
  terminalLigatures: false,
  terminalGpu: "auto",
  terminalPasteImages: true,
  confirmCloseRunning: true,
  instantCwd: "",
};

/** The defaults on this device (tests, and "Reset" in Settings › Terminal). */
export function defaultSettings(): Settings {
  return defaults;
}
const KEY = "aven.settings";
/** Where the instant window kept its folder before it moved into these settings (Settings › Instant sessions). */
export const LEGACY_INSTANT_CWD_KEY = "aven.instant.cwd";
const subs = new Set<() => void>();
let current: Settings = load();

function load(): Settings {
  const loaded = loadStored();
  // Once: the instant window's own key becomes Settings.instantCwd.
  try {
    const legacy = globalThis.localStorage?.getItem(LEGACY_INSTANT_CWD_KEY);
    if (legacy != null) {
      const next = loaded.instantCwd ? loaded : { ...loaded, instantCwd: legacy };
      globalThis.localStorage?.setItem(KEY, JSON.stringify(next));
      globalThis.localStorage?.removeItem(LEGACY_INSTANT_CWD_KEY);
      return next;
    }
  } catch {
    // No storage: nothing to move.
  }
  return loaded;
}

function loadStored(): Settings {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    if (!raw) return defaults;
    // instantClaudeSkipPermissions was a per-device setting for instant Claude Code only; skipping prompts is now each
    // machine's agent setting (get/set_agent_settings, default on). It is dropped here. A device that had turned it
    // off does not turn the machine setting off: that would change agents other clients start on that machine.
    const { instantClaudeSkipPermissions: _gone, ...stored } = JSON.parse(raw) as Partial<Settings> & { instantClaudeSkipPermissions?: boolean };
    // Settings saved before the contrast setting existed hold the old bold default (600) whether
    // or not it was picked: every save writes all keys. They get the new default, Bold (700).
    if (stored.terminalMinimumContrast === undefined && stored.terminalFontWeightBold === "600") delete stored.terminalFontWeightBold;
    return { ...defaults, ...stored };
  } catch {
    return defaults;
  }
}

export function getSettings(): Settings {
  return current;
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  current = { ...current, [key]: value };
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(current));
  } catch {
    // Private mode or no storage: keep it for this run.
  }
  subs.forEach((cb) => cb());
}

/** Tests: back to the defaults. */
export function resetSettings(): void {
  current = defaults;
  subs.forEach((cb) => cb());
}

export function useSettings(): Settings {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    getSettings,
  );
}
