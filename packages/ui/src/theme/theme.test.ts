import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_THEMES } from "./builtin.js";
import { contrast } from "./contrast.js";
import {
  brandCss,
  connectThemeHost,
  deleteUserTheme,
  exportCurrentTheme,
  getThemeState,
  onThemeChange,
  resetThemes,
  saveThemeFile,
  setThemeChoice,
  themeContext,
  withAccent,
  type ThemeHost,
} from "./engine.js";
import { parseThemeFile, resolveThemeFile } from "./validate.js";

/** A ThemeHost over a map, like the desktop's themes folder. */
function memoryHost(files: Record<string, string> = {}): ThemeHost & { files: Record<string, string>; changed(): void; choice: string | null } {
  let cb: () => void = () => {};
  const h = {
    files,
    choice: null as string | null,
    folder: "/data/themes",
    openFolder: () => {},
    list: async () => Object.entries(h.files).map(([file, text]) => ({ file, text })),
    write: async (file: string, text: string) => void (h.files[file] = text),
    remove: async (file: string) => void delete h.files[file],
    onChange: (f: () => void) => ((cb = f), () => (cb = () => {})),
    loadChoice: async () => h.choice,
    saveChoice: async (t: string) => void (h.choice = t),
    changed: () => cb(),
  };
  return h;
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const css = () => document.getElementById("aven-theme")?.textContent ?? "";

afterEach(() => resetThemes());

describe("theme files", () => {
  it("rejects unknown keys, tokens and bad colors with their paths", () => {
    const r = parseThemeFile({ name: "X", mode: "dark", colour: 1, dark: { background: "black", sufrace: "#000000", ansi: { pink: "#ff00ff", red: "red" } } });
    expect(r.ok).toBe(false);
    const errors = r.ok ? [] : r.errors;
    expect(errors).toContain(`Unknown key "colour". Allowed: $schema, name, description, mode, extends, light, dark.`);
    expect(errors).toContain(`dark.background: "black" is not a #rrggbb color.`);
    expect(errors.some((e) => e.startsWith("dark.sufrace is not a token."))).toBe(true);
    expect(errors.some((e) => e.startsWith("dark.ansi.pink is not a terminal color."))).toBe(true);
    expect(errors).toContain(`dark.ansi.red: "red" is not a #rrggbb color.`);
  });

  it("needs the schemes its mode names, and nothing else", () => {
    expect(parseThemeFile({ name: "X", mode: "both", dark: {} })).toEqual({ ok: false, errors: [`"light" is required for mode "both".`] });
    const r = parseThemeFile({ name: "X", mode: "light", light: {}, dark: {} });
    expect(r.ok ? [] : r.errors).toEqual([`"dark" is given but mode is "light"; remove it or set mode to "both".`]);
    expect(parseThemeFile("{nope").ok).toBe(false);
  });

  it("lists missing tokens without extends, and fills them from extends", () => {
    const f = parseThemeFile({ name: "Dusk", mode: "dark", dark: { "aven-accent": "#e0a17f" } });
    if (!f.ok) throw new Error(f.errors.join());
    const bare = resolveThemeFile(f.file, "user:dusk");
    expect(bare.ok ? "" : bare.errors[0]).toMatch(/^"dark" is missing background, surface/);
    const ext = resolveThemeFile({ ...f.file, extends: "Harbor" }, "user:dusk");
    if (!ext.ok) throw new Error(ext.errors.join());
    const harbor = BUILTIN_THEMES.find((t) => t.id === "harbor")!.dark!;
    expect(ext.theme.dark!.background).toBe(harbor.background);
    expect(ext.theme.dark!["aven-accent"]).toBe("#e0a17f");
    expect(ext.theme.dark!.ansi.red).toBe(harbor.ansi.red);
    expect(resolveThemeFile({ ...f.file, extends: "Nope" }, "user:dusk").ok).toBe(false);
    // Paper has no dark colors to extend.
    const paper = resolveThemeFile({ ...f.file, extends: "Paper" }, "user:dusk");
    expect(paper.ok ? "" : paper.errors[0]).toBe(`"extends": Paper has no dark colors, so "dark" must list every token.`);
  });
});

describe("applying", () => {
  it("writes the chosen theme's tokens and terminal colors, and follows the mode", () => {
    setThemeChoice({ themeId: "harbor", mode: "light" });
    expect(css()).toContain("--background: #f3f6fa;");
    expect(css()).toContain("--ansi-bright-red: #c4473c;");
    expect(document.documentElement.dataset.scheme).toBe("light");
    setThemeChoice({ mode: "dark" });
    expect(css()).toContain("--background: #0f141b;");
    expect(css()).toContain("color-scheme: dark;");
    // A light-only theme ignores Dark.
    setThemeChoice({ themeId: "paper" });
    expect(getThemeState().applied.scheme).toBe("light");
  });

  it("tells terminals when the colors change", () => {
    let n = 0;
    const off = onThemeChange(() => n++);
    setThemeChoice({ themeId: "clay" });
    setThemeChoice({ themeId: "clay" });
    expect(n).toBe(1);
    off();
  });

  it("keeps an accent override readable", () => {
    const dark = BUILTIN_THEMES[0]!.dark!;
    // A dark blue on moss charcoal is too dark: it is lightened toward the foreground.
    const r = withAccent(dark, "#1d3a8a");
    expect(r.note).toMatch(/^Adjusted to #[0-9a-f]{6}/);
    for (const l of ["background", "surface", "surface-elevated"] as const) expect(contrast(r.variant["aven-accent"], r.variant[l])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(r.variant["on-accent"], r.variant["aven-accent"])).toBeGreaterThanOrEqual(4.5);
    expect(withAccent(dark, "#e0a17f").note).toBeUndefined();
    setThemeChoice({ themeId: "aven-green", mode: "dark", accent: "#e0a17f" });
    expect(css()).toContain("--aven-accent: #e0a17f;");
  });
});

describe("user themes", () => {
  it("reads the host's folder, saves, applies, exports and deletes", async () => {
    const host = memoryHost({ "broken.json": "{", "dusk.json": JSON.stringify({ name: "Dusk", mode: "dark", extends: "Harbor", dark: { "aven-accent": "#e0a17f" } }) });
    connectThemeHost(host);
    await flush();
    const user = getThemeState().user;
    expect(user.map((u) => [u.id, u.theme?.name ?? null, u.errors.length > 0])).toEqual([
      ["user:broken", null, true],
      ["user:dusk", "Dusk", false],
    ]);
    // A file dropped into the folder (by a person or an agent) shows up.
    host.files["low.json"] = JSON.stringify({ name: "Low", mode: "dark", extends: "Dusk", dark: { "muted-foreground": "#555555" } });
    host.changed();
    await flush();
    const low = getThemeState().user.find((u) => u.id === "user:low")!;
    expect(low.theme?.dark?.["aven-accent"]).toBe("#e0a17f");
    expect(low.warnings[0]).toMatch(/^dark: muted-foreground on background is/);

    const saved = await saveThemeFile({ name: "Solarized Dark", mode: "dark", extends: "Graphite", dark: { background: "#002b36" } }, true);
    expect(saved).toMatchObject({ ok: true, id: "user:solarized-dark" });
    expect(host.files["solarized-dark.json"]).toContain('"background": "#002b36"');
    expect(getThemeState().choice.themeId).toBe("user:solarized-dark");
    expect(JSON.parse(host.choice!)).toMatchObject({ themeId: "user:solarized-dark" });
    expect(JSON.parse(exportCurrentTheme().text)).toMatchObject({ name: "Solarized Dark", mode: "dark", dark: { background: "#002b36" } });
    expect(JSON.parse(themeContext()).themes.map((t: { id: string }) => t.id)).toContain("user:solarized-dark");

    expect(await saveThemeFile({ name: "Paper", mode: "light", extends: "Paper", light: {} })).toEqual({ ok: false, errors: [`"Paper" is a built-in theme's name; choose another name.`] });

    await deleteUserTheme("user:solarized-dark");
    expect(host.files["solarized-dark.json"]).toBeUndefined();
    expect(getThemeState().choice.themeId).toBe("aven-green");
  });
});

describe("brand marks", () => {
  it("use the brand's colour only where it reaches 3:1 on every layer, else the text colour", () => {
    for (const t of BUILTIN_THEMES) {
      for (const v of [t.light, t.dark]) {
        if (!v) continue;
        const css = brandCss(v).join(" ");
        // OpenAI's mark is monochrome everywhere.
        expect(css).toContain("--brand-openai: currentColor;");
        for (const [id, hex] of [["claude", "#D97757"], ["gemini", "#8E75B2"]] as const) {
          const reads = (["background", "surface", "surface-elevated", "surface-hover"] as const).every((l) => contrast(hex, v[l]) >= 3);
          expect(css).toContain(`--brand-${id}: ${reads ? hex : "currentColor"};`);
        }
      }
    }
    // The default dark theme shows both colours.
    const dark = brandCss(BUILTIN_THEMES[0]!.dark!).join(" ");
    expect(dark).toContain("--brand-claude: #D97757;");
    expect(dark).toContain("--brand-gemini: #8E75B2;");
  });
});
