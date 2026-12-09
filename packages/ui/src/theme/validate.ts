import { BUILTIN_THEMES, type Theme } from "./builtin.js";
import { ANSI, TOKENS, type AnsiName, type Scheme, type Token, type Variant } from "./tokens.js";

/**
 * A theme file (docs/themes.md, theme.schema.json): the semantic tokens of
 * styles.css without "--", per scheme, plus the terminal's ANSI colors.
 *
 *   { "name": "Dusk", "mode": "dark", "extends": "Harbor",
 *     "dark": { "aven-accent": "#e0a17f", "ansi": { "red": "#ff8080" } } }
 *
 * Without extends every token of each scheme the mode names is required;
 * with it, missing tokens come from that theme (its matching scheme).
 */
export interface ThemeFile {
  $schema?: string;
  name: string;
  description?: string;
  mode: Scheme | "both";
  extends?: string;
  light?: Partial<Record<Token, string>> & { ansi?: Partial<Record<AnsiName, string>> };
  dark?: Partial<Record<Token, string>> & { ansi?: Partial<Record<AnsiName, string>> };
}

export type ParseResult = { ok: true; file: ThemeFile } | { ok: false; errors: string[] };

const HEX = /^#[0-9a-f]{6}$/i;
const HEXA = /^#[0-9a-f]{8}$/i;
const RGBA = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\)$/i;
const TOP = new Set(["$schema", "name", "description", "mode", "extends", "light", "dark"]);
const tokenSet = new Set<string>(TOKENS);
const ansiSet = new Set<string>(ANSI);

/** Checks a theme file's shape and values; every problem is listed, by its JSON path. */
export function parseThemeFile(input: unknown): ParseResult {
  const errors: string[] = [];
  let raw = input;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch (e) {
      return { ok: false, errors: [`Not JSON: ${(e as Error).message}`] };
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: ["A theme is a JSON object."] };
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!TOP.has(k)) errors.push(`Unknown key "${k}". Allowed: ${[...TOP].join(", ")}.`);
  const name = o.name;
  if (typeof name !== "string" || !name.trim()) errors.push(`"name" is required: a short name such as "Dusk".`);
  else if (name.trim().length > 60) errors.push(`"name" is ${name.trim().length} characters; at most 60.`);
  if (o.description !== undefined && (typeof o.description !== "string" || o.description.length > 200)) errors.push(`"description" is text of at most 200 characters.`);
  const mode = o.mode;
  if (mode !== "light" && mode !== "dark" && mode !== "both") errors.push(`"mode" is "light", "dark" or "both", not ${JSON.stringify(mode)}.`);
  if (o.extends !== undefined && (typeof o.extends !== "string" || !o.extends.trim())) errors.push(`"extends" is the name or id of another theme.`);
  const schemes: Scheme[] = mode === "both" ? ["light", "dark"] : mode === "light" || mode === "dark" ? [mode] : [];
  for (const s of ["light", "dark"] as const) {
    const val = o[s];
    if (val === undefined) {
      if (schemes.includes(s)) errors.push(`"${s}" is required for mode "${String(mode)}".`);
      continue;
    }
    if (!schemes.includes(s) && schemes.length) errors.push(`"${s}" is given but mode is "${String(mode)}"; remove it or set mode to "both".`);
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      errors.push(`"${s}" is an object of tokens.`);
      continue;
    }
    for (const [k, c] of Object.entries(val as Record<string, unknown>)) {
      if (k === "ansi") {
        if (!c || typeof c !== "object" || Array.isArray(c)) {
          errors.push(`${s}.ansi is an object of the 16 terminal colors.`);
          continue;
        }
        for (const [a, ac] of Object.entries(c as Record<string, unknown>)) {
          if (!ansiSet.has(a)) errors.push(`${s}.ansi.${a} is not a terminal color. Known: ${ANSI.join(", ")}.`);
          else if (typeof ac !== "string" || !HEX.test(ac)) errors.push(`${s}.ansi.${a}: ${JSON.stringify(ac)} is not a #rrggbb color.`);
        }
        continue;
      }
      if (!tokenSet.has(k)) {
        errors.push(`${s}.${k} is not a token. Known: ${TOKENS.join(", ")}, ansi.`);
        continue;
      }
      const ok = typeof c === "string" && (HEX.test(c) || (k === "term-selection" && (HEXA.test(c) || RGBA.test(c))));
      if (!ok) errors.push(`${s}.${k}: ${JSON.stringify(c)} is not a ${k === "term-selection" ? "#rrggbb, #rrggbbaa or rgba()" : "#rrggbb"} color.`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, file: { ...(o as unknown as ThemeFile), name: (name as string).trim() } };
}

/** A slug for ids and file names: "Solarized Dark" → "solarized-dark". */
export function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "theme"
  );
}

/** Finds a theme by id or by name (case ignored). */
export function findTheme(themes: readonly Theme[], ref: string): Theme | undefined {
  const r = ref.trim().toLowerCase();
  return themes.find((t) => t.id.toLowerCase() === r) ?? themes.find((t) => t.name.toLowerCase() === r) ?? themes.find((t) => slug(t.name) === slug(ref));
}

export type ResolveResult = { ok: true; theme: Theme } | { ok: false; errors: string[] };

/**
 * A checked file as a complete theme: extends filled in, every token of
 * each scheme present. ANSI colors default to the base's (extends) or
 * Aven Green's of the same scheme.
 */
export function resolveThemeFile(file: ThemeFile, id: string, known: readonly Theme[] = BUILTIN_THEMES): ResolveResult {
  const errors: string[] = [];
  let base: Theme | undefined;
  if (file.extends) {
    base = findTheme(
      known.filter((t) => t.id !== id),
      file.extends,
    );
    if (!base) errors.push(`"extends": no theme named "${file.extends}". Known: ${known.map((t) => t.name).join(", ")}.`);
  }
  const fallback = BUILTIN_THEMES[0]!;
  const schemes: Scheme[] = file.mode === "both" ? ["light", "dark"] : [file.mode];
  const out: Partial<Record<Scheme, Variant>> = {};
  for (const s of schemes) {
    const own = file[s] ?? {};
    const from = base?.[s];
    if (base && !from) errors.push(`"extends": ${base.name} has no ${s} colors, so "${s}" must list every token.`);
    const { ansi: ownAnsi, ...colors } = own;
    const merged = { ...(from ?? {}), ...colors } as Partial<Record<Token, string>>;
    const missing = TOKENS.filter((t) => !merged[t]);
    if (missing.length && (!base || from)) errors.push(`"${s}" is missing ${missing.join(", ")}.`);
    const ansi = { ...(from?.ansi ?? fallback[s]?.ansi ?? fallback.dark!.ansi), ...(ownAnsi ?? {}) } as Record<AnsiName, string>;
    out[s] = { ...(merged as Record<Token, string>), ansi };
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, theme: { id, name: file.name, description: file.description ?? "", mode: file.mode, ...out, builtin: false } };
}

/** A theme as a file, every token spelled out (Export). */
export function toThemeFile(t: Theme): ThemeFile {
  const f: ThemeFile = { name: t.name, mode: t.mode };
  if (t.description) f.description = t.description;
  if (t.light) f.light = { ...t.light };
  if (t.dark) f.dark = { ...t.dark };
  return f;
}
