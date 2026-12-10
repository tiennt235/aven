import { useSyncExternalStore } from "react";
import { BUILTIN_THEMES, DEFAULT_THEME_ID, type Theme } from "./builtin.js";
import { BRAND_HEX } from "../kinds/brandHex.js";
import { contrast, contrastProblems, LAYERS, mix, rgba } from "./contrast.js";
import { ANSI, TOKENS, type Scheme, type Variant } from "./tokens.js";
import { findTheme, parseThemeFile, resolveThemeFile, slug, toThemeFile, type ThemeFile } from "./validate.js";

/**
 * Themes live in the UI, per device: the built-in ones, user theme files,
 * and the choice (theme, mode, accent). The shell stores them: the desktop
 * app in its data folder (and watches its themes folder, so a person or an
 * agent can drop a file there), the web client in localStorage. Nothing of
 * it is in the daemon.
 */
export interface ThemeHost {
  /** The folder user themes are files in, shown in Settings (desktop). */
  folder?: string;
  /** Opens the folder in the system file manager (desktop). */
  openFolder?: () => void;
  /** User theme files: file name (e.g. "dusk.json") and text. */
  list(): Promise<ThemeFileEntry[]>;
  write(file: string, text: string): Promise<void>;
  remove(file: string): Promise<void>;
  /** Called when files change outside the app (or in another window). */
  onChange(cb: () => void): () => void;
  loadChoice(): Promise<string | null>;
  saveChoice(text: string): Promise<void>;
}

export interface ThemeFileEntry {
  file: string;
  text: string;
}

export type ModeChoice = "system" | "light" | "dark";

export interface ThemeChoice {
  themeId: string;
  mode: ModeChoice;
  /** #rrggbb that replaces the theme's accent, or null. */
  accent: string | null;
}

/** A theme file in the themes folder: valid (theme) or not (errors). */
export interface UserTheme {
  id: string;
  file: string;
  name: string;
  theme?: Theme;
  errors: string[];
  /** Contrast pairs below WCAG AA; the theme still applies. */
  warnings: string[];
}

export interface Applied {
  theme: Theme;
  scheme: Scheme;
  variant: Variant;
  /** Set when the accent override was darkened or lightened to stay readable. */
  accentNote?: string;
}

export interface ThemeState {
  choice: ThemeChoice;
  user: UserTheme[];
  osDark: boolean;
  folder?: string;
  canOpenFolder: boolean;
  applied: Applied;
}

const CHOICE_KEY = "aven.theme";
const CACHE_KEY = "aven.theme.applied";
const FILES_KEY = "aven.themes";
const defaultChoice: ThemeChoice = { themeId: DEFAULT_THEME_ID, mode: "system", accent: null };
const HEX = /^#[0-9a-f]{6}$/i;

/** The user theme id of a file: "dusk.json" → "user:dusk". */
export const userThemeId = (file: string) => `user:${file.replace(/\.json$/i, "")}`;

/** A file name the desktop host accepts: lowercase slug plus .json. */
export const themeFileName = (name: string) => `${slug(name)}.json`;

function readChoice(text: string | null | undefined): ThemeChoice {
  try {
    const o = text ? (JSON.parse(text) as Partial<ThemeChoice>) : {};
    return {
      themeId: typeof o.themeId === "string" && o.themeId ? o.themeId : defaultChoice.themeId,
      mode: o.mode === "light" || o.mode === "dark" || o.mode === "system" ? o.mode : "system",
      accent: typeof o.accent === "string" && HEX.test(o.accent) ? o.accent.toLowerCase() : null,
    };
  } catch {
    return defaultChoice;
  }
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** Web client: theme files and the choice in localStorage. */
export function localThemeHost(): ThemeHost {
  const files = (): Record<string, string> => {
    try {
      return (JSON.parse(storage()?.getItem(FILES_KEY) ?? "{}") ?? {}) as Record<string, string>;
    } catch {
      return {};
    }
  };
  const put = (f: Record<string, string>) => storage()?.setItem(FILES_KEY, JSON.stringify(f));
  return {
    list: async () => Object.entries(files()).map(([file, text]) => ({ file, text })),
    write: async (file, text) => put({ ...files(), [file]: text }),
    remove: async (file) => {
      const f = files();
      delete f[file];
      put(f);
    },
    onChange(cb) {
      const h = (e: StorageEvent) => {
        if (e.key === FILES_KEY || e.key === CHOICE_KEY) cb();
      };
      globalThis.addEventListener?.("storage", h);
      return () => globalThis.removeEventListener?.("storage", h);
    },
    loadChoice: async () => storage()?.getItem(CHOICE_KEY) ?? null,
    saveChoice: async (text) => storage()?.setItem(CHOICE_KEY, text),
  };
}

// ---- resolving ----

/** Built-in plus valid user themes, in picker order. */
export function allThemes(s: ThemeState = state): Theme[] {
  return [...BUILTIN_THEMES, ...s.user.flatMap((u) => (u.theme ? [u.theme] : []))];
}

/** Reads theme files; extends may point at a built-in or another user theme. */
export function resolveUserThemes(entries: ThemeFileEntry[]): UserTheme[] {
  const parsed = entries
    .filter((e) => /\.json$/i.test(e.file))
    .sort((a, b) => a.file.localeCompare(b.file))
    .map((e) => ({ e, id: userThemeId(e.file), r: parseThemeFile(e.text) }));
  const done = new Map<string, UserTheme>();
  const known: Theme[] = [...BUILTIN_THEMES];
  // A few passes, so a theme may extend one listed after it.
  for (let pass = 0; pass < 4; pass++) {
    for (const { e, id, r } of parsed) {
      if (done.get(id)?.theme) continue;
      if (!r.ok) {
        done.set(id, { id, file: e.file, name: e.file, errors: r.errors, warnings: [] });
        continue;
      }
      const res = resolveThemeFile(r.file, id, known);
      if (res.ok) {
        known.push(res.theme);
        done.set(id, { id, file: e.file, name: res.theme.name, theme: res.theme, errors: [], warnings: themeWarnings(res.theme) });
      } else done.set(id, { id, file: e.file, name: r.file.name, errors: res.errors, warnings: [] });
    }
  }
  return parsed.map((p) => done.get(p.id)!);
}

/** Contrast problems of each scheme, prefixed with it ("dark: muted-foreground on surface is 3.9:1, needs 4.5:1"). */
export function themeWarnings(t: Theme): string[] {
  return (["light", "dark"] as const).flatMap((s) => (t[s] ? contrastProblems(t[s]!).map((p) => `${s}: ${p}`) : []));
}

/** The scheme a theme shows in: its only one, else the mode, else the OS. */
export function schemeOf(t: Theme, mode: ModeChoice, osDark: boolean): Scheme {
  if (t.mode !== "both") return t.mode;
  if (mode !== "system") return mode;
  return osDark ? "dark" : "light";
}

/**
 * The accent replaced by hex, kept readable: moved toward the foreground
 * until it is 4.5:1 on the three layers and its text color is 4.5:1 on it.
 */
export function withAccent(v: Variant, hex: string): { variant: Variant; note?: string } {
  const want = hex.toLowerCase();
  const onFor = (a: string) => (contrast("#ffffff", a) >= contrast(v.background, a) ? "#ffffff" : v.background);
  const fits = (a: string) => {
    const on = onFor(a);
    const hover = mix(a, v.foreground, 0.18);
    return LAYERS.every((l) => contrast(a, v[l]) >= 4.5) && contrast(on, a) >= 4.5 && contrast(on, hover) >= 4.5;
  };
  let a = want;
  for (let i = 1; i <= 20 && !fits(a); i++) a = mix(want, v.foreground, i * 0.05);
  // No step fit (a color right between the layers and both text colors): keep the theme's accent.
  if (!fits(a)) return { variant: v, note: `${want} cannot be made readable here; using the theme's accent.` };
  const on = onFor(a);
  return {
    variant: { ...v, "aven-accent": a, "aven-accent-hover": mix(a, v.foreground, 0.18), "on-accent": on, "term-cursor": a, "term-selection": rgba(a, 0.26) },
    note: a !== want ? `Adjusted to ${a} so text on and in the accent stays readable (4.5:1).` : undefined,
  };
}

function computeApplied(choice: ThemeChoice, user: UserTheme[], osDark: boolean): Applied {
  const themes = [...BUILTIN_THEMES, ...user.flatMap((u) => (u.theme ? [u.theme] : []))];
  const theme = themes.find((t) => t.id === choice.themeId) ?? BUILTIN_THEMES[0]!;
  const scheme = schemeOf(theme, choice.mode, osDark);
  const base = theme[scheme]!;
  if (!choice.accent) return { theme, scheme, variant: base };
  const { variant, note } = withAccent(base, choice.accent);
  return note ? { theme, scheme, variant, accentNote: note } : { theme, scheme, variant };
}

// ---- CSS ----

/** Custom properties of a variant, plus the values styles.css derives per scheme. */
export function variantCss(v: Variant, scheme: Scheme): string {
  const lines = TOKENS.map((t) => `--${t}: ${v[t]};`);
  for (const a of ANSI) lines.push(`--ansi-${a.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: ${v.ansi[a]};`);
  const dark = scheme === "dark";
  const fg = v.foreground;
  lines.push(
    `--selected: color-mix(in srgb, var(--aven-accent) ${dark ? 12 : 10}%, var(--surface-elevated));`,
    `--focus: color-mix(in srgb, var(--aven-accent) 70%, transparent);`,
    dark ? `--scrim: rgba(0, 0, 0, 0.5);` : `--scrim: ${rgba(mix(fg, "#000000", 0.2), 0.36)};`,
    dark
      ? `--shadow-pop: 0 8px 24px rgba(0, 0, 0, 0.45), 0 0 0 1px ${rgba(fg, 0.04)};`
      : `--shadow-pop: 0 8px 24px ${rgba(fg, 0.14)}, 0 1px 3px ${rgba(fg, 0.06)};`,
    dark
      ? `--shadow-float: 0 18px 48px rgba(0, 0, 0, 0.55), 0 0 0 1px ${rgba(fg, 0.05)};`
      : `--shadow-float: 0 18px 48px ${rgba(fg, 0.22)}, 0 2px 6px ${rgba(fg, 0.08)};`,
    dark ? `--shadow-raise: 0 1px 6px rgba(0, 0, 0, 0.4);` : `--shadow-raise: 0 1px 6px ${rgba(fg, 0.12)};`,
    `color-scheme: ${scheme};`,
    ...brandCss(v),
  );
  return lines.join(" ");
}

/**
 * --brand-<id> for the agent kinds' product marks (kinds/kindIcons.tsx): the brand's own colour where it
 * reaches 3:1 (WCAG non-text contrast) on the background, surface, surface-elevated and surface-hover of this
 * variant, else currentColor, so a mark never washes out in a theme.
 */
export function brandCss(v: Variant): string[] {
  return Object.entries(BRAND_HEX).map(([id, hex]) => {
    const reads = hex !== null && [...LAYERS, "surface-hover" as const].every((l) => contrast(hex, v[l]) >= 3);
    return `--brand-${id}: ${reads ? hex : "currentColor"};`;
  });
}

function writeCss(scheme: Scheme, css: string): void {
  if (typeof document === "undefined") return;
  let el = document.getElementById("aven-theme") as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement("style");
    el.id = "aven-theme";
    document.head.appendChild(el);
  }
  // :root:root outranks the defaults in styles.css and its dark media block.
  const text = `:root:root { ${css} }`;
  if (el.textContent !== text) el.textContent = text;
  document.documentElement.dataset.scheme = scheme;
}

// ---- the store ----

const subs = new Set<() => void>();
let host: ThemeHost | null = null;
let offHost: (() => void) | null = null;
const media = typeof globalThis.matchMedia === "function" ? globalThis.matchMedia("(prefers-color-scheme: dark)") : null;
let state: ThemeState = (() => {
  const choice = readChoice(storage()?.getItem(CHOICE_KEY));
  const osDark = media?.matches ?? false;
  return { choice, user: [], osDark, canOpenFolder: false, applied: computeApplied(choice, [], osDark) };
})();

function apply(): void {
  const { scheme, variant } = state.applied;
  const css = variantCss(variant, scheme);
  writeCss(scheme, css);
  try {
    storage()?.setItem(CACHE_KEY, JSON.stringify({ themeId: state.applied.theme.id, scheme, css }));
  } catch {
    // No storage: the next start paints the default first.
  }
}

function set(patch: Partial<ThemeState>): void {
  const next = { ...state, ...patch };
  const applied = computeApplied(next.choice, next.user, next.osDark);
  const prev = state.applied;
  // Same colors: keep the object, so onThemeChange and memoized previews do not fire.
  const same = applied.theme.id === prev.theme.id && applied.scheme === prev.scheme && applied.accentNote === prev.accentNote && variantCss(applied.variant, applied.scheme) === variantCss(prev.variant, prev.scheme);
  next.applied = same ? { ...prev, theme: applied.theme } : applied;
  if (same && applied.theme === prev.theme) next.applied = prev;
  state = next;
  apply();
  subs.forEach((cb) => cb());
}

// First paint: the last applied theme (a user theme's file is read later).
(() => {
  const s = storage();
  try {
    const c = JSON.parse(s?.getItem(CACHE_KEY) ?? "null") as { themeId?: string; scheme?: Scheme; css?: string } | null;
    if (c?.css && c.scheme && c.themeId === state.choice.themeId && c.themeId.startsWith("user:")) return writeCss(c.scheme, c.css);
  } catch {
    // fall through
  }
  apply();
})();
media?.addEventListener?.("change", (e) => set({ osDark: e.matches }));

export function getThemeState(): ThemeState {
  return state;
}

export function subscribeTheme(cb: () => void): () => void {
  subs.add(cb);
  return () => subs.delete(cb);
}

/** Runs cb after every change of the applied colors (terminals, the editor and the graph repaint). */
export function onThemeChange(cb: () => void): () => void {
  let last = state.applied;
  return subscribeTheme(() => {
    if (state.applied === last) return;
    last = state.applied;
    cb();
  });
}

export function useTheme(): ThemeState {
  return useSyncExternalStore(subscribeTheme, getThemeState);
}

async function reload(): Promise<void> {
  const h = host;
  if (!h) return;
  const [entries, choiceText] = await Promise.all([h.list().catch(() => []), h.loadChoice().catch(() => null)]);
  if (h !== host) return;
  const choice = choiceText ? readChoice(choiceText) : state.choice;
  set({ user: resolveUserThemes(entries), choice });
}

/** Connects the shell's storage (desktop: data folder; default: localStorage). Returns a disconnect. */
export function connectThemeHost(h: ThemeHost = localThemeHost()): () => void {
  offHost?.();
  host = h;
  state = { ...state, folder: h.folder, canOpenFolder: Boolean(h.openFolder) };
  const off = h.onChange(() => void reload());
  offHost = () => {
    off();
    if (host === h) host = null;
  };
  void reload();
  return offHost;
}

export function openThemesFolder(): void {
  host?.openFolder?.();
}

/** Changes theme, mode or accent; saved on this device. */
export function setThemeChoice(patch: Partial<ThemeChoice>): void {
  const choice = { ...state.choice, ...patch };
  if (choice.accent !== null && !HEX.test(choice.accent)) choice.accent = null;
  set({ choice });
  const text = JSON.stringify(choice);
  try {
    storage()?.setItem(CHOICE_KEY, text);
  } catch {
    // keep it for this run
  }
  if (host) void host.saveChoice(text).catch(() => {});
}

export type SaveResult = { ok: true; id: string; warnings: string[] } | { ok: false; errors: string[] };

/**
 * Checks a theme file and saves it as a user theme (replacing one of the
 * same name). apply also makes it the current theme.
 */
export async function saveThemeFile(input: unknown, apply = false): Promise<SaveResult> {
  const p = parseThemeFile(input);
  if (!p.ok) return p;
  const file = themeFileName(p.file.name);
  const id = userThemeId(file);
  if (BUILTIN_THEMES.some((t) => t.name.toLowerCase() === p.file.name.toLowerCase())) {
    return { ok: false, errors: [`"${p.file.name}" is a built-in theme's name; choose another name.`] };
  }
  const r = resolveThemeFile(p.file, id, allThemes());
  if (!r.ok) return r;
  const h = host ?? (connectThemeHost(), host!);
  const text = JSON.stringify(p.file, null, 2) + "\n";
  await h.write(file, text);
  const entries = await h.list().catch(() => [{ file, text }]);
  set({ user: resolveUserThemes(entries.some((e) => e.file === file) ? entries : [...entries, { file, text }]) });
  if (apply) setThemeChoice({ themeId: id });
  return { ok: true, id, warnings: themeWarnings(r.theme) };
}

export async function deleteUserTheme(id: string): Promise<void> {
  const u = state.user.find((t) => t.id === id);
  if (!u || !host) return;
  await host.remove(u.file);
  if (state.choice.themeId === id) setThemeChoice({ themeId: DEFAULT_THEME_ID });
  set({ user: state.user.filter((t) => t.id !== id) });
}

/** The current theme as a file (with the accent override folded in), for Export. */
export function exportCurrentTheme(): { fileName: string; text: string } {
  const { theme } = state.applied;
  const t: Theme = state.choice.accent
    ? {
        ...theme,
        name: `${theme.name} (custom accent)`,
        light: theme.light ? withAccent(theme.light, state.choice.accent).variant : undefined,
        dark: theme.dark ? withAccent(theme.dark, state.choice.accent).variant : undefined,
      }
    : theme;
  return { fileName: themeFileName(t.name), text: JSON.stringify(toThemeFile(t), null, 2) + "\n" };
}

/** A theme by id or name among every known one. */
export function themeByRef(ref: string): Theme | undefined {
  return findTheme(allThemes(), ref);
}

/** The assistant's view (get_theme): the current theme in full, the choice and every theme's name. */
export function themeContext(): string {
  const { theme, scheme } = state.applied;
  return JSON.stringify({
    current: { id: theme.id, scheme, ...toThemeFile(theme) },
    choice: state.choice,
    themes: allThemes().map((t) => ({ id: t.id, name: t.name, mode: t.mode, builtin: t.builtin })),
  });
}

/** Resolves a proposed file for a preview, without saving it. */
export function previewThemeFile(input: unknown): { theme?: Theme; errors: string[] } {
  const p = parseThemeFile(input);
  if (!p.ok) return { errors: p.errors };
  const r = resolveThemeFile(p.file, "preview", allThemes());
  return r.ok ? { theme: r.theme, errors: [] } : { errors: r.errors };
}

/** Tests: forget the host, user themes and choice. */
export function resetThemes(): void {
  offHost?.();
  offHost = null;
  host = null;
  storage()?.removeItem(CHOICE_KEY);
  storage()?.removeItem(FILES_KEY);
  set({ choice: defaultChoice, user: [], folder: undefined, canOpenFolder: false });
}

export type { ThemeFile };
