import type { AssistantAction } from "@aven/protocol";
import type { Theme } from "./builtin.js";
import { getThemeState, previewThemeFile, saveThemeFile, schemeOf, setThemeChoice, themeByRef, themeWarnings, type ModeChoice } from "./engine.js";
import type { Scheme, Variant } from "./tokens.js";

/** The theme tools of the assistant (daemon/internal/assistant/themes.go). */
export const isThemeAction = (a: AssistantAction) => a.tool === "apply_theme" || a.tool === "create_theme";

export interface ThemeProposal {
  /** The theme the card previews, resolved against this device's themes. */
  theme?: Theme;
  variant?: Variant;
  scheme?: Scheme;
  /** create_theme: the file as JSON, for the card's collapsible block. */
  json?: string;
  /** Why it cannot run on this device; Run is refused while there are any. */
  errors: string[];
  /** Contrast pairs below AA (it still applies). */
  warnings: string[];
  mode?: ModeChoice;
  accent?: string | null;
  apply: boolean;
}

function params(a: AssistantAction): Record<string, unknown> {
  try {
    return (JSON.parse(a.paramsJson || "{}") ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Reads a theme action against this device: what it would show, and whether it can run. */
export function themeProposal(a: AssistantAction): ThemeProposal {
  const p = params(a);
  const st = getThemeState();
  const mode = p.mode === "system" || p.mode === "light" || p.mode === "dark" ? p.mode : undefined;
  const accent = p.accent === "none" ? null : typeof p.accent === "string" && /^#[0-9a-f]{6}$/i.test(p.accent) ? p.accent : undefined;
  const scheme = (t: Theme) => schemeOf(t, mode ?? st.choice.mode, st.osDark);
  if (a.tool === "apply_theme") {
    const ref = typeof p.theme_id === "string" ? p.theme_id : "";
    const theme = themeByRef(ref) ?? themeByRef(typeof p.theme === "string" ? p.theme : "");
    if (!theme) return { errors: [`This device has no theme "${String(p.theme ?? ref)}".`], warnings: [], apply: true };
    const s = scheme(theme);
    return { theme, scheme: s, variant: theme[s], errors: [], warnings: [], mode, accent, apply: true };
  }
  const file = p.theme;
  const json = JSON.stringify(file ?? {}, null, 2);
  const r = previewThemeFile(file);
  if (!r.theme) return { json, errors: r.errors, warnings: [], apply: p.apply !== false };
  const s = scheme(r.theme);
  return { theme: r.theme, scheme: s, variant: r.theme[s], json, errors: [], warnings: themeWarnings(r.theme), apply: p.apply !== false };
}

/** Run, once the daemon said done: save and apply on this device. Resolves an error text, or null. */
export async function runThemeAction(a: AssistantAction): Promise<string | null> {
  const p = params(a);
  const prop = themeProposal(a);
  if (prop.errors.length) return prop.errors.join(" ");
  if (a.tool === "apply_theme") {
    setThemeChoice({ themeId: prop.theme!.id, ...(prop.mode ? { mode: prop.mode } : {}), ...(prop.accent !== undefined ? { accent: prop.accent } : {}) });
    return null;
  }
  const r = await saveThemeFile(p.theme, prop.apply);
  return r.ok ? null : r.errors.join(" ");
}
