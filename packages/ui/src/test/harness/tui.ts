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
