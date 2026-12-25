import { useSyncExternalStore } from "react";
import { faceHasWeight, terminalFontStack } from "./fonts.js";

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
  /** Programs may put text on the clipboard with OSC 52 (Claude Code's mouse selection, vim or tmux over SSH); never read it. */
  terminalProgramCopy: boolean;
  /**
   * Closing a tab whose shell or agent still runs (worktree tabs, instant sessions): "ask" shows
   * CloseRunningDialog; "stop" stops it; "keep" hides the tab and the session keeps running.
   */
  closeRunningTab: CloseRunningTab;
  /** The folder new instant sessions start in, on the host; "" is the home folder. */
  instantCwd: string;
  /** Notifications: also announce sessions an agent opened finishing (off: only their questions and errors). */
  notifyChildFinished: boolean;
  /** Notifications the desktop app sends to macOS (osNotify/): the main switch, then which events. */
  osNotify: boolean;
  /** An agent needs input or failed. */
  osNotifyAttention: boolean;
  /** An agent finished its turn. */
  osNotifyFinished: boolean;
  /** Checks failing or changes requested on a PR. */
  osNotifyPrs: boolean;
  /** Which of them play the system's sound. */
  osNotifySound: OsNotifySound;
  /** The unread count on the Dock icon. */
  dockBadge: boolean;
}

export type OsNotifySound = "attention" | "all" | "never";

export type CloseRunningTab = "ask" | "stop" | "keep";

export type TerminalGpu = "auto" | "on" | "off";

export type TerminalContrast = 1 | 4.5 | 7;

export type TerminalFontWeight = "300" | "normal" | "500" | "600" | "bold" | "800";

/** Below this devicePixelRatio a display is 1x (most external monitors): glyphs get few pixels and macOS has no subpixel AA. */
export const LOW_DPI = 1.5;

/** What the display-dependent defaults are computed from. */
export interface DisplayInfo {
  /** window.devicePixelRatio. */
  dpr: number;
  mac: boolean;
  /** The terminal face draws a real Medium (500); else the weight step is skipped. */
  medium: boolean;
  /** The face draws heavier at 800 than at 700 (JetBrains Mono, SF Mono Heavy). */
  heavy?: boolean;
  /** A phone: a touch screen whose short side is at most 500px. */
  phone?: boolean;
}

/** The terminal settings whose default depends on the display. */
export type DisplayDefaults = Pick<Settings, "terminalFontSize" | "terminalFontWeight" | "terminalFontWeightBold" | "terminalLineHeight">;

/**
 * Defaults for the display the window is on. macOS: 14px and line height 1.1 at every ratio
 * (13px SF Mono read a size smaller than other terminals); elsewhere 14px, with line height 1.1
 * on 1x displays. On 1x displays regular text is Medium (500) when the face has it: thin grey
 * strokes lose the most there, with no subpixel AA on macOS. Bold then moves to 800 where the face
 * has it, so it stays as far from regular as 700 is from 400; else bold is 700. Phones: 15px, read
 * at arm's length on a small screen (about 41 columns on a 390px iPhone).
 */
export function displayDefaults(d: DisplayInfo): DisplayDefaults {
  const low = d.dpr < LOW_DPI;
  return {
    terminalFontSize: d.phone ? PHONE_FONT_SIZE : 14,
    terminalFontWeight: low && d.medium ? "500" : "normal",
    terminalFontWeightBold: low && d.medium && d.heavy ? "800" : "bold",
    terminalLineHeight: d.mac || low ? 1.1 : 1,
  };
}

/** The terminal's default font size on a phone. */
export const PHONE_FONT_SIZE = 15;

/** A touch screen whose short side is at most 500px. */
function isPhone(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(pointer: coarse)").matches && Math.min(window.screen?.width ?? 0, window.screen?.height ?? 0) > 0 && Math.min(window.screen.width, window.screen.height) <= 500;
}

const isMacPlatform = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");

const base: Settings = {
  openUrlsIn: "system",
  statusBarStats: true,
  statusBarUsage: true,
  terminalFontFamily: "",
  terminalFontSize: 14,
  terminalFontWeight: "normal",
  terminalFontWeightBold: "bold",
  terminalLineHeight: 1,
  terminalMinimumContrast: 4.5,
  terminalLigatures: false,
  terminalGpu: "auto",
  terminalPasteImages: true,
  terminalProgramCopy: true,
  closeRunningTab: "ask",
  instantCwd: "",
  notifyChildFinished: false,
  osNotify: true,
  osNotifyAttention: true,
  osNotifyFinished: true,
  osNotifyPrs: true,
  osNotifySound: "attention",
  dockBadge: true,
};

const KEY = "aven.settings";
/**
 * Saved objects hold only what the user set, marked with this format number. Older saves wrote
 * every key on each change, so a default and a choice look the same there (see loadStored).
 */
const FORMAT = 2;
/** Where the instant window kept its folder before it moved into these settings (Settings › Instant sessions). */
export const LEGACY_INSTANT_CWD_KEY = "aven.instant.cwd";
const subs = new Set<() => void>();

function readDisplay(family: string): DisplayInfo {
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  // Only 1x uses the answer; skip the canvas check elsewhere.
  const low = dpr < LOW_DPI;
  const stack = terminalFontStack(family);
  return { dpr, mac: isMacPlatform, medium: low && faceHasWeight(stack, "500"), heavy: low && faceHasWeight(stack, "800", "700"), phone: isPhone() };
}

/** Only the values the user set; everything else follows the defaults. */
let stored: Partial<Settings> = load();
let display: DisplayInfo = readDisplay(stored.terminalFontFamily ?? "");
let defaults: Settings = { ...base, ...displayDefaults(display) };
let current: Settings = { ...defaults, ...stored };

/** The defaults on this device and display (tests, "Reset" and the "Default:" hints in Settings › Terminal). */
export function defaultSettings(): Settings {
  return defaults;
}

/** Whether the user set this key (otherwise it follows the default). */
export function isUserSet(key: keyof Settings): boolean {
  return key in stored;
}

function recompute(): void {
  defaults = { ...base, ...displayDefaults(display) };
  current = { ...defaults, ...stored };
  subs.forEach((cb) => cb());
}

/**
 * Reads the display again: the window moved to another monitor (devicePixelRatio changed),
 * fonts finished loading, or the font family changed. User-set values are untouched.
 */
export function refreshDisplay(): void {
  const next = readDisplay(stored.terminalFontFamily ?? "");
  if (next.dpr === display.dpr && next.mac === display.mac && next.medium === display.medium && next.heavy === display.heavy && next.phone === display.phone) return;
  display = next;
  recompute();
}

/** Follows devicePixelRatio (the window moving between a Retina and a 1x display) and font loads. */
function watchDisplay(): void {
  if (typeof window === "undefined" || !window.matchMedia) return;
  let query: MediaQueryList | undefined;
  const arm = () => {
    query?.removeEventListener?.("change", onChange);
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    query?.addEventListener?.("change", onChange);
  };
  const onChange = () => {
    arm();
    refreshDisplay();
  };
  arm();
  // Listen only: asking for a font load here, before any terminal opens, would change when the
  // terminal's own load (onFontsLoaded in TerminalPane) settles its first measure.
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  void fonts?.ready.then(refreshDisplay);
  fonts?.addEventListener?.("loadingdone", refreshDisplay);
}
watchDisplay();

function load(): Partial<Settings> {
  const loaded = loadStored();
  // Once: the instant window's own key becomes Settings.instantCwd.
  try {
    const legacy = globalThis.localStorage?.getItem(LEGACY_INSTANT_CWD_KEY);
    if (legacy != null) {
      const next = loaded.instantCwd ? loaded : { ...loaded, instantCwd: legacy };
      save(next);
      globalThis.localStorage?.removeItem(LEGACY_INSTANT_CWD_KEY);
      return next;
    }
  } catch {
    // No storage: nothing to move.
  }
  return loaded;
}

function save(values: Partial<Settings>): void {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify({ ...values, format: FORMAT }));
  } catch {
    // Private mode or no storage: keep it for this run.
  }
}

function loadStored(): Partial<Settings> {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    if (!raw) return {};
    // instantClaudeSkipPermissions was a per-device setting for instant Claude Code only; skipping prompts is now each
    // machine's agent setting (get/set_agent_settings, default on). It is dropped here. A device that had turned it
    // off does not turn the machine setting off: that would change agents other clients start on that machine.
    const {
      instantClaudeSkipPermissions: _gone,
      confirmCloseRunning,
      format,
      ...stored
    } = JSON.parse(raw) as Partial<Settings> & { instantClaudeSkipPermissions?: boolean; confirmCloseRunning?: boolean; format?: number };
    // "Ask before closing a running terminal" turned off became closeRunningTab "stop" (it stopped at once).
    if (confirmCloseRunning === false && stored.closeRunningTab === undefined) stored.closeRunningTab = "stop";
    if (format === FORMAT) return stored;
    // Older saves wrote every key on each change, so a value equal to the default of its time is
    // taken as never set: it follows the display-aware default now. (Someone who did pick 13 on a
    // Mac gets 14; one choice in Settings › Terminal sets it back.)
    // Settings saved before the contrast setting existed hold the old bold default (600) whether
    // or not it was picked. They get the new default, Bold (700).
    if (stored.terminalMinimumContrast === undefined && stored.terminalFontWeightBold === "600") delete stored.terminalFontWeightBold;
    const old: Partial<Settings> = { terminalFontSize: isMacPlatform ? 13 : 14, terminalFontWeight: "normal", terminalFontWeightBold: "bold", terminalLineHeight: 1 };
    for (const k of Object.keys(old) as (keyof typeof old)[]) if (stored[k] === old[k]) delete stored[k];
    return stored;
  } catch {
    return {};
  }
}

export function getSettings(): Settings {
  return current;
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  stored = { ...stored, [key]: value };
  save(stored);
  if (key === "terminalFontFamily") display = readDisplay(String(value));
  recompute();
}

/** Back to the default for these keys: they follow the display again (Settings › Terminal › Reset to defaults). */
export function resetToDefaults(keys: readonly (keyof Settings)[]): void {
  const next = { ...stored };
  for (const k of keys) delete next[k];
  stored = next;
  save(stored);
  display = readDisplay(stored.terminalFontFamily ?? "");
  recompute();
}

/** Tests: back to the defaults. */
export function resetSettings(): void {
  stored = {};
  display = readDisplay("");
  recompute();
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
