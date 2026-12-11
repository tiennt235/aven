/**
 * Terminal font stack: the native monospace face of this OS first (what
 * Terminal.app, Windows Terminal and GNOME Terminal draw with, hinted for the
 * screen), then the bundled JetBrains Mono (styles.css @font-face, Latin +
 * Vietnamese) so a machine with none of them still gets a fixed face, then
 * other common faces, then fonts that cover the symbols agent CLIs print
 * (bullets, check marks, arrows, box-drawing, powerline / Nerd Font glyphs).
 * Glyphs a face lacks fall back per glyph down the list.
 * `ui-monospace` is left out: canvas (which xterm measures and draws with)
 * only knows it on macOS, and "SF Mono" / Menlo cover that case.
 */
export type FontPlatform = "mac" | "windows" | "linux";

export const BUNDLED_FONT = "JetBrains Mono";

const native: Record<FontPlatform, string[]> = {
  mac: ['"SF Mono"', "Menlo", "Monaco"],
  windows: ['"Cascadia Mono"', "Consolas"],
  linux: ['"DejaVu Sans Mono"', '"Ubuntu Mono"', '"Noto Sans Mono"', '"Liberation Mono"'],
};

const others = [
  '"SF Mono"',
  "Menlo",
  "Monaco",
  '"Cascadia Mono"',
  '"Cascadia Code"',
  "Consolas",
  '"DejaVu Sans Mono"',
  '"Ubuntu Mono"',
  '"Noto Sans Mono"',
  '"Liberation Mono"',
  '"Source Code Pro"',
  '"Fira Code"',
  "Hack",
];

const symbols = [
  '"Symbols Nerd Font Mono"',
  '"Apple Symbols"',
  '"Segoe UI Symbol"',
  '"Noto Sans Symbols 2"',
  '"Noto Sans Symbols"',
  '"Noto Color Emoji"',
  '"Apple Color Emoji"',
  '"Segoe UI Emoji"',
];

export function fontPlatform(platform = globalThis.navigator?.platform ?? ""): FontPlatform {
  if (/Mac|iPhone|iPad/.test(platform)) return "mac";
  if (/Win/.test(platform)) return "windows";
  return "linux";
}

/** Quotes a family name for a CSS font list unless it is already quoted or generic. */
export function quoteFamily(name: string): string {
  const n = name.trim();
  if (!n || /^["']/.test(n) || /^(monospace|serif|sans-serif|ui-monospace)$/.test(n)) return n;
  return `"${n.replace(/"/g, "")}"`;
}

/**
 * The full stack for xterm's fontFamily. `family` is the user's choice ("" =
 * native first); it may itself be a comma-separated list.
 */
export function terminalFontStack(family = "", platform: FontPlatform = fontPlatform()): string {
  const chosen = family
    .split(",")
    .map(quoteFamily)
    .filter(Boolean);
  const list = [...chosen, ...native[platform], `"${BUNDLED_FONT}"`, ...others];
  const seen = new Set<string>();
  const unique = list.filter((f) => {
    const k = f.replace(/["']/g, "").toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // The generic monospace always resolves to some fixed-width font. It must
  // come before the symbol fonts: some of those also carry proportional
  // Latin glyphs and would otherwise take over all text (wide cells) on a
  // machine that has none of the faces above. Glyphs it lacks still fall
  // through to the symbol fonts after it.
  return [...unique, "monospace", ...symbols, "monospace"].join(", ");
}

/** Suggestions for Settings › Terminal › Font family. */
export function fontSuggestions(platform: FontPlatform = fontPlatform()): string[] {
  return [...native[platform].map((f) => f.replace(/"/g, "")), BUNDLED_FONT, "Fira Code", "Cascadia Code", "Source Code Pro"];
}

/**
 * The first family in a stack this page can draw with, found the way a
 * browser would: a face is there when text set in it measures differently
 * from both generic fallbacks. The bundled face counts once loaded. Null
 * where canvas is missing (tests).
 */
export function resolvedFont(stack: string): string | null {
  if (typeof document === "undefined") return null;
  const ctx = document.createElement("canvas").getContext?.("2d");
  if (!ctx) return null;
  const sample = "mmmmmmmmmmlli1WQ@";
  const width = (font: string) => {
    ctx.font = `32px ${font}`;
    return ctx.measureText(sample).width;
  };
  const base = { serif: width("serif"), sans: width("sans-serif") };
  for (const f of stack.split(",").map((s) => s.trim())) {
    if (f === "monospace") return "monospace";
    const name = f.replace(/["']/g, "");
    if (name === BUNDLED_FONT) {
      if (document.fonts?.check?.(`13px "${BUNDLED_FONT}"`) && [...(document.fonts as unknown as Iterable<FontFace>)].some((ff) => ff.family.replace(/"/g, "") === BUNDLED_FONT && ff.status === "loaded"))
        return name;
      continue;
    }
    if (width(`${f}, serif`) !== base.serif || width(`${f}, sans-serif`) !== base.sans) return name;
  }
  return null;
}

/**
 * What a terminal's glyphs depend on in its font stack: the face it
 * resolves to, and whether every face in it that needs loading has loaded
 * (document.fonts.check). Another font on the page loading leaves this as
 * it was, so the terminal need not re-measure or redraw for it.
 */
export function fontState(stack: string, size: number): string {
  if (typeof document === "undefined") return "";
  let ready = "";
  try {
    ready = String(document.fonts?.check?.(`${size}px ${stack}`) ?? "");
  } catch {
    // An unparsable stack: only the resolved face counts.
  }
  return `${resolvedFont(stack) ?? ""}|${ready}`;
}

/**
 * Calls cb when web/system fonts finish loading (document.fonts.ready and
 * any later loads), so the terminal can re-measure its cells. Returns an
 * unsubscribe function.
 */
export function onFontsLoaded(cb: () => void): () => void {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts) return () => {};
  let live = true;
  // Canvas text never triggers a web font load: ask for the bundled face so
  // "loadingdone" fires and the terminal re-measures with it (it is the
  // fallback for any glyph the native face lacks, and a choice in Settings).
  // The sample text names every subset (Latin, box drawing, symbols).
  void fonts.load?.(`13px "${BUNDLED_FONT}"`, "a─❯").catch(() => {});
  void fonts.ready.then(() => live && cb());
  const loaded = () => live && cb();
  fonts.addEventListener?.("loadingdone", loaded);
  return () => {
    live = false;
    fonts.removeEventListener?.("loadingdone", loaded);
  };
}

const weightCache = new Map<string, boolean>();

/**
 * Whether text in this stack draws heavier at `weight` than at `than` (400 by default): true
 * when the face it resolves to has that weight (a static Medium cut, or a
 * variable face whose range covers it). Browsers do not synthesise 500 or 600,
 * so a face without the weight draws the nearest one it has and the two match. False
 * where canvas pixels cannot be read (tests). Cached per stack and font state.
 */
export function faceHasWeight(stack: string, weight: string, than = "400"): boolean {
  // No font loading API: not a browser that draws text (jsdom).
  if (typeof document === "undefined" || !document.fonts) return false;
  const key = `${stack}|${weight}|${than}|${fontState(stack, 13)}`;
  const known = weightCache.get(key);
  if (known !== undefined) return known;
  let has = false;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 40;
    const ctx = canvas.getContext?.("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
    if (ctx && typeof ctx.getImageData === "function") {
      const ink = (w: string) => {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.font = `${w} 28px ${stack}`;
        ctx.fillStyle = "#000";
        ctx.textBaseline = "top";
        ctx.fillText("mwMW@#lil", 2, 4);
        const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let sum = 0;
        for (let i = 3; i < d.length; i += 4) sum += d[i]!;
        return sum;
      };
      const base = ink(than);
      // A heavier cut covers more pixels; 2% keeps antialiasing noise out.
      has = base > 0 && ink(weight) > base * 1.02;
    }
  } catch {
    has = false;
  }
  weightCache.set(key, has);
  return has;
}
