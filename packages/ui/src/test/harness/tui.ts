// A Claude Code-like screen: synchronized output, cursor-addressed redraws,
// 256 and truecolor, bold/dim/italic, box drawing, emoji and CJK (wide cells).
const ESC = "\x1b[";
const at = (row: number, col: number) => `${ESC}${row};${col}H`;
const rgb = (r: number, g: number, b: number) => `${ESC}38;2;${r};${g};${b}m`;
const reset = `${ESC}0m`;
const spinner = ["✻", "✽", "✶", "✳", "✢", "·"];
const verbs = ["Thinking", "Reading", "Planning", "Editing", "Testing", "Writing"];

export function tuiFrame(n: number, cols = 96): string {
  const w = Math.min(cols, 96) - 2;
  const line = "─".repeat(w);
  const out: string[] = [`${ESC}?2026h`, `${ESC}?25l`];
  out.push(at(1, 1), rgb(215, 119, 87), `╭${line}╮`, reset);
  out.push(at(2, 1), rgb(215, 119, 87), "│", reset, ` ${ESC}1m✻ Welcome to Claude Code${reset}  ${ESC}2m/help for help, /status for setup${reset}`, at(2, w + 2), rgb(215, 119, 87), "│", reset);
  out.push(at(3, 1), rgb(215, 119, 87), `╰${line}╯`, reset);
  const rows = [
    `${ESC}38;5;45m⏺${reset} Read ${ESC}1mpackages/ui/src/TerminalPane.tsx${reset} ${ESC}2m(423 lines)${reset}`,
    `  ⎿  ${ESC}32m✓ 12 tests passed${reset}  ${ESC}31m✗ 0 failed${reset}  ${ESC}33m⚠ 1 warning${reset}`,
    `${ESC}38;5;45m⏺${reset} Update(${ESC}3mfonts.ts${reset}) 🚀 中文字符 テスト 한국어 ✅ 🎉 ❯ → ← ↑ ↓ • ◆ ▶`,
    `${ESC}48;5;22m${ESC}38;5;194m+  const atlas = t.clearTextureAtlas(); // ${n}${" ".repeat(30)}${reset}`,
    `${ESC}48;5;52m${ESC}38;5;224m-  fit.current();${" ".repeat(48)}${reset}`,
    `┌──────────┬──────────┬──────────┐`,
    `│ ${ESC}1mfile${reset}     │ ${ESC}1madded${reset}    │ ${ESC}1mremoved${reset}  │`,
    `├──────────┼──────────┼──────────┤`,
    `│ a.ts     │ ${ESC}32m+${(n * 7) % 100}${reset}      │ ${ESC}31m-${(n * 3) % 50}${reset}      │`,
    `└──────────┴──────────┴──────────┘`,
    `░▒▓█ ▁▂▃▄▅▆▇█ ${rgb(120, 200, 255)}gradient ${rgb(255, 120, 200)}colors ${rgb(200, 255, 120)}everywhere${reset} `,
  ];
  rows.forEach((r, i) => out.push(at(5 + i, 1), `${ESC}2K`, r));
  const s = spinner[n % spinner.length];
  out.push(at(18, 1), `${ESC}2K`, rgb(215, 119, 87), `${s} ${verbs[n % verbs.length]}… `, reset, `${ESC}2m(${n}s · ↑ ${n * 31} tokens · esc to interrupt)${reset}`);
  out.push(at(20, 1), rgb(120, 120, 120), `╭${line}╮`, reset);
  out.push(at(21, 1), rgb(120, 120, 120), "│", reset, ` > ${"type here ".repeat(n % 4)}`, `${ESC}K`, at(21, w + 2), rgb(120, 120, 120), "│", reset);
  out.push(at(22, 1), rgb(120, 120, 120), `╰${line}╯`, reset);
  out.push(at(23, 1), `${ESC}2K  ${ESC}2m? for shortcuts${reset}`, at(21, 5 + 10 * (n % 4)), `${ESC}?25h`, `${ESC}?2026l`);
  return out.join("");
}

/**
 * A full screen of random glyphs in random truecolor fg/bg: each distinct
 * glyph+color pair takes an atlas slot, so a few of these fill the WebGL
 * texture atlas and make it merge pages.
 */
export function colorStorm(seed: number, cols = 120, rows = 30): string {
  let x = seed * 2654435761 || 1;
  const rnd = () => ((x = (x ^ (x << 13)) >>> 0), (x = (x ^ (x >>> 17)) >>> 0), (x = (x ^ (x << 5)) >>> 0), x / 4294967296);
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789@#$%&*+=?<>{}[]";
  const out: string[] = [`${ESC}?2026h`, `${ESC}H`];
  for (let r = 0; r < rows; r++) {
    out.push(at(r + 1, 1));
    for (let c = 0; c < cols; c++) {
      const fg = `${ESC}38;2;${(rnd() * 256) | 0};${(rnd() * 256) | 0};${(rnd() * 256) | 0}m`;
      const bg = rnd() < 0.5 ? `${ESC}48;2;${(rnd() * 256) | 0};${(rnd() * 256) | 0};${(rnd() * 256) | 0}m` : `${ESC}49m`;
      out.push(fg, bg, chars[(rnd() * chars.length) | 0]!);
    }
  }
  out.push(reset, `${ESC}?2026l`);
  return out.join("");
}

/**
 * A still Claude Code screen, rebuilt from its TUI (not a byte capture): the welcome box, a tool
 * call with its dim result, a diff, the spinner line, the bordered prompt box with its dim
 * placeholder, and the footer with "bypass permissions on". Colors are Claude Code's own
 * truecolor theme (dark or light), as it draws them whatever the terminal's theme is.
 */
export function claudeCodeScreen(dark = true, cols = 100): string {
  const c = dark
    ? { claude: [215, 119, 87], text: [255, 255, 255], inactive: [153, 153, 153], subtle: [80, 80, 80], border: [136, 136, 136], error: [255, 107, 128], success: [78, 186, 101], permission: [177, 185, 249], warning: [255, 193, 7], addBg: [34, 92, 43], delBg: [122, 41, 54] }
    : { claude: [215, 119, 87], text: [0, 0, 0], inactive: [102, 102, 102], subtle: [175, 175, 175], border: [153, 153, 153], error: [171, 43, 63], success: [44, 122, 57], permission: [87, 105, 247], warning: [150, 108, 30], addBg: [105, 219, 124], delBg: [255, 168, 180] };
  const fg = (k: keyof typeof c) => rgb(...(c[k] as [number, number, number]));
  const bg = (k: keyof typeof c) => `${ESC}48;2;${c[k].join(";")}m`;
  const w = cols - 2;
  const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - [...s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")].length));
  const box = (s: string) => `${fg("claude")}│${reset}${pad(s, 50)}${fg("claude")}│${reset}`;
  const rows: string[] = [
    `${fg("claude")}╭${"─".repeat(50)}╮${reset}`,
    box(` ${fg("claude")}✻${reset} Welcome to ${ESC}1mClaude Code${reset}!`),
    box(""),
    box(`   ${fg("inactive")}${ESC}3m/help for help, /status for your current setup${reset}`),
    box(""),
    box(`   ${fg("inactive")}cwd: /home/dev/src/aven${reset}`),
    `${fg("claude")}╰${"─".repeat(50)}╯${reset}`,
    "",
    `${fg("inactive")}> make the terminal text sharper${reset}`,
    "",
    `${fg("success")}⏺${reset} ${ESC}1mRead${reset}(packages/ui/src/TerminalPane.tsx)`,
    `  ⎿  ${fg("inactive")}Read ${ESC}1m634${ESC}22m lines (ctrl+r to expand)${reset}`,
    "",
    `${fg("success")}⏺${reset} ${ESC}1mUpdate${reset}(packages/ui/src/settings.ts)`,
    `  ⎿  ${fg("inactive")}Updated ${ESC}1msettings.ts${ESC}22m with 2 additions and 1 removal${reset}`,
    `      ${fg("subtle")}44${reset}  ${bg("delBg")}${fg("text")}-  terminalFontWeightBold: "600",${" ".repeat(20)}${reset}`,
    `      ${fg("subtle")}44${reset}  ${bg("addBg")}${fg("text")}+  terminalFontWeightBold: "bold",${" ".repeat(19)}${reset}`,
    `      ${fg("subtle")}45${reset}     terminalLineHeight: 1,`,
    "",
    `${fg("text")}⏺${reset} Done. Bold is ${ESC}1mreal bold${reset} now; dim hints keep ${ESC}2m4.5:1 contrast${reset}.`,
    "",
    // Prose as agents print it: the terminal's default foreground, then ANSI white (Claude Code's ANSI themes).
    "The terminal reads the theme's colors once per change. On a 1x display the defaults",
    `are 14px with line height 1.1, and ${ESC}1mregular text is Medium${reset} when the face has it.`,
    `${ESC}37mANSI white body text: the same paragraph as a CLI that draws with color 7.${reset}`,
    "",
    `${fg("claude")}✶ Compiling… ${reset}${fg("inactive")}(12s · ${fg("text")}↑ 1.2k tokens${fg("inactive")} · esc to interrupt)${reset}`,
    "",
    `${fg("border")}╭${"─".repeat(w)}╮${reset}`,
    `${fg("border")}│${reset} > ${fg("inactive")}${pad("Try \"refactor TerminalPane.tsx\"", w - 3)}${reset}${fg("border")}│${reset}`,
    `${fg("border")}╰${"─".repeat(w)}╯${reset}`,
    `  ${fg("error")}⏵⏵ bypass permissions on${reset}${fg("inactive")} (shift+tab to cycle)${reset}${" ".repeat(w - 66)}${fg("warning")}◯ IDE disconnected${reset}`,
    `  ${fg("inactive")}? for shortcuts${reset}${" ".repeat(w - 45)}${fg("permission")}Context left until auto-compact: 12%${reset}`,
  ];
  return `${ESC}?25l${ESC}2J${ESC}H` + rows.map((r, i) => at(i + 1, 1) + r).join("") + at(25, 5);
}
