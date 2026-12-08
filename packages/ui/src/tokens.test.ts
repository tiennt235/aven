// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * WCAG 2.1 contrast of the color tokens in styles.css, in both themes.
 * Text tokens need 4.5:1 on every layer they sit on; control edges 3:1.
 */
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

/** Hex tokens of one `:root { ... }` block; var() references are resolved against it. */
function tokens(block: string, base: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = { ...base };
  const raw: Record<string, string> = {};
  for (const m of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) raw[m[1]!] = m[2]!.trim();
  for (const [k, v] of Object.entries(raw)) if (/^#[0-9a-f]{6}$/i.test(v)) out[k] = v;
  for (const [k, v] of Object.entries(raw)) {
    const ref = /^var\((--[\w-]+)\)$/.exec(v);
    if (ref && out[ref[1]!]) out[k] = out[ref[1]!]!;
  }
  return out;
}

const lightBlock = /:root \{([\s\S]*?)\n\}/.exec(css)![1]!;
const darkBlock = /@media \(prefers-color-scheme: dark\) \{\s*:root \{([\s\S]*?)\n  \}/.exec(css)![1]!;
const light = tokens(lightBlock);
const dark = tokens(darkBlock, light);
// The dark block does not redefine aliases such as --attention: var(--warning); resolve them again.
for (const m of lightBlock.matchAll(/(--[\w-]+):\s*var\((--[\w-]+)\);/g)) if (dark[m[2]!] && !darkBlock.includes(`${m[1]}:`)) dark[m[1]!] = dark[m[2]!]!;

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

const layers = ["--background", "--surface", "--surface-elevated"];
const text = [
  "--foreground",
  "--muted-foreground",
  "--subtle-foreground",
  "--aven-accent",
  "--success",
  "--warning",
  "--danger",
  "--info",
  "--attention",
  "--merged",
  "--status-running",
  "--status-waiting",
  "--status-completed",
  "--status-failed",
  "--status-idle",
];
/** Text on a colored fill. */
const fills: [string, string][] = [
  ["--on-accent", "--aven-accent"],
  ["--on-accent", "--aven-accent-hover"],
  ["--on-danger", "--danger"],
  ["--on-attention", "--attention"],
  ["--attention", "--attention-bg"],
  ["--foreground", "--attention-bg"],
  ["--foreground", "--surface-hover"],
  ["--muted-foreground", "--surface-hover"],
  ["--term-fg", "--term-bg"],
];

describe.each([
  ["light", light],
  ["dark", dark],
])("%s theme tokens", (_name, t) => {
  const get = (k: string) => {
    expect(t[k], `${k} is a hex color`).toMatch(/^#[0-9a-f]{6}$/i);
    return t[k]!;
  };

  it.each(text.flatMap((f) => layers.map((b) => [f, b])))("%s on %s is at least 4.5:1", (f, b) => {
    expect(contrast(get(f), get(b))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(fills)("%s on %s is at least 4.5:1", (f, b) => {
    expect(contrast(get(f), get(b))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(layers)("--control-border on %s is at least 3:1", (b) => {
    expect(contrast(get("--control-border"), get(b))).toBeGreaterThanOrEqual(3);
  });
});
