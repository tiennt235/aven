/** WCAG 2.1 relative luminance and contrast of #rrggbb colors. */
export function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

const hex2 = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0");
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

/** a mixed toward b by t (0..1), in sRGB. */
export function mix(a: string, b: string, t: number): string {
  const [x, y] = [rgb(a), rgb(b)];
  return `#${x.map((c, i) => hex2(c + (y[i]! - c) * t)).join("")}`;
}

export function rgba(hex: string, alpha: number): string {
  const [r, g, b] = rgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** The text pairs a theme must meet, as [text, layer, minimum]. */
export const TEXT_TOKENS = ["foreground", "muted-foreground", "subtle-foreground", "aven-accent", "success", "warning", "danger", "info", "merged"] as const;
export const LAYERS = ["background", "surface", "surface-elevated"] as const;
export const FILL_PAIRS = [
  ["on-accent", "aven-accent"],
  ["on-accent", "aven-accent-hover"],
  ["on-danger", "danger"],
  ["on-attention", "warning"],
  ["warning", "attention-bg"],
  ["foreground", "attention-bg"],
  ["foreground", "surface-hover"],
  ["muted-foreground", "surface-hover"],
  ["term-fg", "term-bg"],
] as const;

/** Every contrast pair below its minimum, as readable lines ("muted-foreground on surface is 3.9:1, needs 4.5:1"). */
export function contrastProblems(c: Partial<Record<string, unknown>>): string[] {
  const out: string[] = [];
  const check = (f: string, b: string, min: number) => {
    const x = c[f];
    const y = c[b];
    if (typeof x !== "string" || typeof y !== "string" || !/^#[0-9a-f]{6}$/i.test(x) || !/^#[0-9a-f]{6}$/i.test(y)) return;
    const r = contrast(x, y);
    if (r < min) out.push(`${f} on ${b} is ${r.toFixed(2)}:1, needs ${min}:1`);
  };
  for (const t of TEXT_TOKENS) for (const l of LAYERS) check(t, l, 4.5);
  for (const [f, b] of FILL_PAIRS) check(f, b, 4.5);
  for (const l of LAYERS) check("control-border", l, 3);
  return out;
}
