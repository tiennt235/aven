#!/usr/bin/env node
// Renders every product icon from the owner's logo, brand/aven-logo.png, at
// 128px and up, and from the vector mark, brand/aven-mark.svg (a
// reconstruction of it that stays crisp when small), below that. The outputs are
// committed, so builds need no native renderer; rerun after editing the mark:
//   pnpm --filter @aven/web icons
// What each file is: brand/README.md.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Resvg } from "@resvg/resvg-js";

const root = join(import.meta.dirname, "..", "..", "..");
const at = (...p) => join(root, ...p);

/** The field the owner's logo sits on. */
export const FIELD = "#081b15";

const master = readFileSync(at("brand", "aven-mark.svg"), "utf8");

/**
 * The on-light tone: the same mark, its greens deepened so its edges reach
 * about 3:1 on the light themes' sage paper (#eaeee7 surface, #f4f6f2
 * background). Only stop colours change; the white overlays stay.
 */
const ON_LIGHT = {
  "#155238": "#0e4430",
  "#4c8b6b": "#3a7a5a",
  "#58a37e": "#3a8360",
  "#77c89e": "#46926c",
  "#3f7d61": "#2c6a4e",
  "#29604a": "#1f5640",
};
const onLight = Object.entries(ON_LIGHT).reduce((s, [from, to]) => s.replaceAll(`stop-color="${from}"`, `stop-color="${to}"`), master);

/** The mark's drawing without its <svg> wrapper, ids prefixed so two marks can share a document. */
function body(svg, prefix) {
  const inner = svg.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "").replace(/<!--[\s\S]*?-->/g, "");
  return inner
    .replace(/id="([^"]+)"/g, `id="${prefix}$1"`)
    .replace(/url\(#([^)]+)\)/g, `url(#${prefix}$1)`)
    .replace(/href="#([^"]+)"/g, `href="#${prefix}$1"`)
    .replace(/\n\s*/g, "");
}
const VIEWBOX = "-475 -475 950 950";
/**
 * The owner's bitmap, cropped to the same box as the vector's viewBox: in the 2048px file the mark spans 553..1494
 * (942px for the vector's 940 units), so the 950-unit box is 952px centred on 1023.5. Its field is FIELD, so the crop's
 * square edge is invisible on the tiles.
 */
const LOGO = `data:image/png;base64,${readFileSync(at("brand", "aven-logo.png")).toString("base64")}`;
const LOGO_BOX = "547.5 547.5 952 952";
/** Icons this big (in output pixels) use the owner's bitmap; smaller ones, the vector. */
const RASTER_FROM = 128;
/** The mark in a box of `size` at (x, y); `px` is the box's size in output pixels. */
const mark = (x, y, size, px = size, svg = master, prefix = "m") =>
  px >= RASTER_FROM
    ? `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${LOGO_BOX}"><image width="2048" height="2048" href="${LOGO}"/></svg>`
    : `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${VIEWBOX}">${body(svg, prefix)}</svg>`;
const doc = (size, content) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${content}</svg>`;

/** Rounded tile on the field, the mark inside: Windows, Linux, the PWA's "any" icons. */
function tile(size) {
  const inset = size >= 48 ? size * 0.04 : 0;
  const side = size - 2 * inset;
  const m = side * (size <= 32 ? 0.9 : 0.8);
  return doc(size, `<rect x="${inset}" y="${inset}" width="${side}" height="${side}" rx="${side * 0.22}" fill="${FIELD}"/>${mark((size - m) / 2, (size - m) / 2, m)}`);
}

/** Full-bleed field, the mark inside a circle of `safe` of the side: maskable and apple-touch icons. */
function bleed(size, safe) {
  // The mark's corners reach 470/475 of its box from the centre; keep them inside the safe circle.
  const m = (size * safe) / (470 / 475);
  return doc(size, `<rect width="${size}" height="${size}" fill="${FIELD}"/>${mark((size - m) / 2, (size - m) / 2, m)}`);
}

/**
 * macOS (Big Sur grid): on a 1024 canvas an 824 rounded square (radius 185) at 100, transparent margins, a soft shadow
 * below, a hairline light edge so the dark field holds on a dark Dock.
 */
function macos(size) {
  const k = size / 1024;
  const d = "M285 100H739A185 185 0 0 1 924 285V739A185 185 0 0 1 739 924H285A185 185 0 0 1 100 739V285A185 185 0 0 1 285 100Z";
  const m = size <= 64 ? 700 : 620;
  return doc(
    size,
    `<defs><filter id="sh" x="-10%" y="-10%" width="120%" height="130%" color-interpolation-filters="sRGB"><feDropShadow dx="0" dy="10" stdDeviation="10" flood-color="#000" flood-opacity=".3"/></filter></defs>` +
      `<g transform="scale(${k})"><path d="${d}" fill="${FIELD}" filter="url(#sh)"/>` +
      `<path d="${d}" fill="none" stroke="#fff" stroke-opacity=".08" stroke-width="3"/>` +
      `${mark(512 - m / 2, 512 - m / 2, m, m * k)}</g>`,
  );
}

const render = (svg, size) => new Resvg(svg, { fitTo: { mode: "width", value: size } }).render();
const png = (svg, size) => render(svg, size).asPng();
function write(rel, data) {
  const file = at(...rel.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  console.log(`${rel}: ${data.length} bytes`);
}

/** .ico: 32-bit BMP entries below 256 (every Windows reader takes them), PNG at 256. */
function ico(sizes, make) {
  const images = sizes.map((s) => {
    if (s >= 256) return png(make(s), s);
    const r = render(make(s), s);
    const px = r.pixels;
    const header = Buffer.alloc(40);
    header.writeUInt32LE(40, 0);
    header.writeInt32LE(s, 4);
    header.writeInt32LE(s * 2, 8); // XOR bitmap + AND mask
    header.writeUInt16LE(1, 12);
    header.writeUInt16LE(32, 14);
    header.writeUInt32LE(s * s * 4, 20);
    const xor = Buffer.alloc(s * s * 4);
    for (let y = 0; y < s; y++)
      for (let x = 0; x < s; x++) {
        const from = (y * s + x) * 4, to = ((s - 1 - y) * s + x) * 4; // bottom-up rows, BGRA
        xor[to] = px[from + 2];
        xor[to + 1] = px[from + 1];
        xor[to + 2] = px[from];
        xor[to + 3] = px[from + 3];
      }
    const and = Buffer.alloc(Math.ceil(s / 32) * 4 * s); // all zero: alpha decides
    return Buffer.concat([header, xor, and]);
  });
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((s, i) => {
    const e = 6 + i * 16;
    head.writeUInt8(s >= 256 ? 0 : s, e);
    head.writeUInt8(s >= 256 ? 0 : s, e + 1);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(images[i].length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += images[i].length;
  });
  return Buffer.concat([head, ...images]);
}

/** .icns with PNG entries (macOS 10.7+). */
function icns(make) {
  const types = [
    ["icp4", 16], ["icp5", 32], ["icp6", 64], ["ic07", 128], ["ic08", 256], ["ic09", 512], ["ic10", 1024],
    ["ic11", 32], ["ic12", 64], ["ic13", 256], ["ic14", 512],
  ];
  const cache = new Map();
  const chunks = types.map(([type, s]) => {
    if (!cache.has(s)) cache.set(s, png(make(s), s));
    const data = cache.get(s);
    const h = Buffer.alloc(8);
    h.write(type, 0, "ascii");
    h.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([h, data]);
  });
  const total = 8 + chunks.reduce((n, c) => n + c.length, 0);
  const h = Buffer.alloc(8);
  h.write("icns", 0, "ascii");
  h.writeUInt32BE(total, 4);
  return Buffer.concat([h, ...chunks]);
}

// ---- brand ----
write("brand/aven-mark-on-light.svg", onLight.replace("Transparent background.", "Transparent background. On-light tone (apps/web/scripts/icons.mjs ON_LIGHT)."));

// ---- in-app (packages/ui AvenMark) ----
write(
  "packages/ui/src/brand/markSvg.ts",
  `// Generated by apps/web/scripts/icons.mjs from brand/aven-mark.svg: do not edit.\n` +
    `// The mark's drawing (inside its ${VIEWBOX} viewBox); ids start with "@" for AvenMark to make unique.\n` +
    `export const MARK_VIEWBOX = ${JSON.stringify(VIEWBOX)};\n` +
    `export const MARK_DARK = ${JSON.stringify(body(master, "@"))};\n` +
    `export const MARK_LIGHT = ${JSON.stringify(body(onLight, "@"))};\n`,
);

// ---- desktop (electron-builder: build/; the window icon: resources/) ----
write("apps/desktop/build/icon.icns", icns(macos));
write("apps/desktop/build/icon-macos-1024.png", png(macos(1024), 1024));
write("apps/desktop/build/icon.ico", ico([16, 24, 32, 48, 64, 128, 256], tile));
for (const s of [16, 24, 32, 48, 64, 128, 256, 512]) write(`apps/desktop/build/icons/${s}x${s}.png`, png(tile(s), s));
write("apps/desktop/resources/icon.png", png(tile(512), 512));

// ---- web / PWA ----
// favicon.svg: the bare mark, deepened when the browser's chrome is light.
const swaps = Object.entries(ON_LIGHT).map(([from, to]) => `stop[stop-color="${from}"]{stop-color:${to}}`).join("");
write("apps/web/public/favicon.svg", master.replace(/<!--[\s\S]*?-->\s*/, "").replace("<defs>", `<style>@media (prefers-color-scheme: light){${swaps}}</style>\n  <defs>`));
write("apps/web/public/favicon.ico", ico([16, 32, 48], tile));
write("apps/web/public/favicon-32.png", png(tile(32), 32));
write("apps/web/public/icon-192.png", png(tile(192), 192));
write("apps/web/public/icon-512.png", png(tile(512), 512));
// Maskable: Android may cut to a circle of 80% of the side.
write("apps/web/public/icon-maskable-512.png", png(bleed(512, 0.8), 512));
// iOS rounds the corners itself.
write("apps/web/public/apple-touch-icon.png", png(bleed(180, 0.78), 180));
// Telegram bot profile photo (docs/telegram.md): Telegram crops to a circle.
write("brand/aven-telegram-512.png", png(bleed(512, 0.8), 512));
// GitHub social preview (repo Settings › Social preview): 1280x640, the mark centred on the field, no text so the
// render does not depend on installed fonts. 400px tall keeps it clear of the crops some sites make to a square.
{
  const [w, h, m] = [1280, 640, 400];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="${FIELD}"/>${mark((w - m) / 2, (h - m) / 2, m)}</svg>`;
  write("brand/aven-social-1280x640.png", png(svg, w));
}
