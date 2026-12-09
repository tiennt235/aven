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
  /** × on a running worktree terminal tab asks first (Stop it / Keep running in background / Cancel). */
  confirmCloseRunning: boolean;
}

const defaults: Settings = { openUrlsIn: "system", instantClaudeSkipPermissions: true, statusBarStats: true, statusBarUsage: true, confirmCloseRunning: true };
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
