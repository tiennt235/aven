#!/usr/bin/env node
// Renders the PWA's PNG icons from the SVG sources in public/. The PNGs
// are committed, so builds need no native renderer; rerun after editing
// an SVG:  pnpm --filter @aven/web icons
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";

const pub = join(import.meta.dirname, "..", "public");
const icons = [
  // [source svg, output png, size]
  ["icon.svg", "icon-192.png", 192],
  ["icon.svg", "icon-512.png", 512],
  // Full-bleed artwork: Android masks it, iOS rounds the corners itself.
  ["icon-maskable.svg", "icon-maskable-512.png", 512],
  ["icon-maskable.svg", "apple-touch-icon.png", 180],
];

for (const [src, out, size] of icons) {
  const svg = readFileSync(join(pub, src));
  const png = new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();
  writeFileSync(join(pub, out), png);
  console.log(`${out}: ${size}x${size}, ${png.length} bytes`);
}
