// Dev harness, not shipped: plain xterm.js with VS Code's terminal defaults
// (vscode xtermTerminal.ts + terminalConfiguration.ts), the same theme colors as
// the Aven terminal, and the upstream (unpatched) WebGL addon when built with
// AVEN_WEBGL_UNPATCHED=1. For side-by-side render checks against terminal.html.
import { Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import "../../styles.css";
import { terminalFontStack } from "../../fonts.js";
import { defaultSettings } from "../../settings.js";
import { getThemeState, setThemeChoice } from "../../theme/engine.js";
import { claudeCodeScreen } from "./tui.js";

const params = new URLSearchParams(location.search);
setThemeChoice({ themeId: params.get("theme") ?? "aven-green", mode: (params.get("mode") ?? "dark") as "light" | "dark" });
const css = getComputedStyle(document.documentElement);
const v = (n: string) => css.getPropertyValue(n).trim() || undefined;
const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
const t = new Terminal({
  allowProposedApi: true,
  fontFamily: params.get("family") ?? terminalFontStack(""),
  fontSize: defaultSettings().terminalFontSize,
  fontWeight: "normal",
  fontWeightBold: "bold",
  letterSpacing: 0,
  lineHeight: 1,
  minimumContrastRatio: 4.5,
  drawBoldTextInBrightColors: true,
  rescaleOverlappingGlyphs: true,
  scrollback: 1000,
  smoothScrollDuration: 0,
  theme: {
    background: v("--term-bg"),
    foreground: v("--term-fg"),
    cursor: v("--term-cursor"),
    ...Object.fromEntries(names.flatMap((n) => [[n, v(`--ansi-${n}`)], [`bright${n[0]!.toUpperCase()}${n.slice(1)}`, v(`--ansi-bright-${n}`)]])),
  },
});
const el = document.getElementById("term")!;
t.open(el);
t.loadAddon(new Unicode11Addon());
t.unicode.activeVersion = "11";
t.loadAddon(new WebglAddon({ customGlyphs: true }));
t.resize(100, 30);
Object.assign(window, { vscodeTerm: t, ready: false });
void document.fonts.ready.then(() => {
  t.options.fontFamily = `${t.options.fontFamily}`;
  t.write(claudeCodeScreen(getThemeState().applied.scheme !== "light"), () => Object.assign(window, { ready: true }));
});
