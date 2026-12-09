import { useSyncExternalStore } from "react";

/** User preferences, kept in localStorage on this client. */
export interface Settings {
  /** Where URLs that agents and terminals open go. */
  openUrlsIn: "system" | "aven";
  /** Instant Claude Code sessions start with --dangerously-skip-permissions. */
  instantClaudeSkipPermissions: boolean;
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
  /** Programming ligatures (WebGL renderer only). */
  terminalLigatures: boolean;
  /**
   * "auto": WebGL on a hardware GPU, else the DOM renderer; "on": WebGL also
   * on a software rasterizer (VMs, remote desktops); "off": always the DOM renderer.
   */
  terminalGpu: TerminalGpu;
  /** × on a running worktree terminal tab asks first (Stop it / Keep running in background / Cancel). */
  confirmCloseRunning: boolean;
}

export type TerminalGpu = "auto" | "on" | "off";

export type TerminalFontWeight = "300" | "normal" | "500" | "600" | "bold";

/** macOS terminals traditionally use 13 px (Terminal.app, iTerm2); other systems render 14 px closer to the same physical size. */
const isMacPlatform = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");

const defaults: Settings = {
  openUrlsIn: "system",
  instantClaudeSkipPermissions: true,
  statusBarStats: true,
  statusBarUsage: true,
  terminalFontFamily: "",
  terminalFontSize: isMacPlatform ? 13 : 14,
  terminalFontWeight: "normal",
  terminalFontWeightBold: "600",
  terminalLineHeight: 1,
  terminalLigatures: false,
  terminalGpu: "auto",
  confirmCloseRunning: true,
};

/** The defaults on this device (tests, and "Reset" in Settings › Terminal). */
export function defaultSettings(): Settings {
  return defaults;
}
const KEY = "aven.settings";
const subs = new Set<() => void>();
let current: Settings = load();

function load(): Settings {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    return raw ? { ...defaults, ...(JSON.parse(raw) as Partial<Settings>) } : defaults;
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
