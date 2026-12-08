/**
 * Terminal font stack: a good monospace face per OS first, then fonts that
 * cover the symbols agent CLIs print (bullets, check marks, arrows,
 * box-drawing, powerline / Nerd Font glyphs). JetBrains Mono is bundled
 * (styles.css @font-face, Latin + Vietnamese), so every machine gets the same
 * cells; glyphs it lacks fall back per glyph down the list.
 * `ui-monospace` is left out: canvas (which xterm measures and draws with)
 * only knows it on macOS, and "SF Mono" / Menlo cover that case.
 */
export const terminalFontFamily = [
  '"JetBrains Mono"',
  '"SF Mono"',
  "Menlo",
  "Monaco",
  '"Cascadia Mono"',
  '"Cascadia Code"',
  "Consolas",
  '"Ubuntu Mono"',
  '"DejaVu Sans Mono"',
  '"Liberation Mono"',
  '"Noto Sans Mono"',
  '"Source Code Pro"',
  '"Fira Code"',
  "Hack",
  // The generic monospace always resolves to some fixed-width font. It must
  // come before the symbol fonts: some of those also carry proportional
  // Latin glyphs and would otherwise take over all text (wide cells) on a
  // machine that has none of the faces above. Glyphs it lacks still fall
  // through to the symbol fonts below.
  "monospace",
  // Symbol fallbacks.
  '"Symbols Nerd Font Mono"',
  '"Apple Symbols"',
  '"Segoe UI Symbol"',
  '"Noto Sans Symbols 2"',
  '"Noto Sans Symbols"',
  '"Noto Color Emoji"',
  '"Apple Color Emoji"',
  '"Segoe UI Emoji"',
  "monospace",
].join(", ");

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
  // "loadingdone" fires and the terminal re-measures with it.
  void fonts.load?.('13px "JetBrains Mono"').catch(() => {});
  void fonts.ready.then(() => live && cb());
  const loaded = () => live && cb();
  fonts.addEventListener?.("loadingdone", loaded);
  return () => {
    live = false;
    fonts.removeEventListener?.("loadingdone", loaded);
  };
}
