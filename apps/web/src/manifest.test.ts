import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const pub = join(root, "public");

/** Width and height from a PNG's IHDR chunk. */
function pngSize(file: string): [number, number] {
  const b = readFileSync(file);
  expect(b.subarray(1, 4).toString()).toBe("PNG");
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

describe("PWA assets", () => {
  const manifest = JSON.parse(readFileSync(join(pub, "manifest.webmanifest"), "utf8")) as {
    start_url: string;
    display: string;
    icons: { src: string; sizes: string; type: string; purpose: string }[];
  };

  it("declares installable icons that exist at their sizes", () => {
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
    const png = manifest.icons.filter((i) => i.type === "image/png");
    expect(png.map((i) => `${i.sizes} ${i.purpose}`)).toEqual(["192x192 any", "512x512 any", "512x512 maskable"]);
    for (const icon of manifest.icons) {
      const file = join(pub, icon.src);
      expect(existsSync(file), icon.src).toBe(true);
      if (icon.type === "image/png") expect(pngSize(file).join("x")).toBe(icon.sizes);
    }
  });

  it("links the manifest and a 180px apple-touch-icon from index.html", () => {
    const html = readFileSync(join(root, "index.html"), "utf8");
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(html).toContain('name="viewport"');
    const m = html.match(/rel="apple-touch-icon" href="([^"]+)"/);
    expect(pngSize(join(pub, m![1]!))).toEqual([180, 180]);
  });
});

describe("favicons", () => {
  it("favicon.ico holds 16, 32 and 48 px images", () => {
    const b = readFileSync(join(pub, "favicon.ico"));
    expect(b.readUInt16LE(2)).toBe(1);
    const n = b.readUInt16LE(4);
    expect(Array.from({ length: n }, (_, i) => b.readUInt8(6 + i * 16))).toEqual([16, 32, 48]);
  });

  it("links the SVG mark, the ico and a 32px PNG", () => {
    const html = readFileSync(join(root, "index.html"), "utf8");
    expect(html).toContain('href="/favicon.svg" type="image/svg+xml"');
    expect(html).toContain('href="/favicon.ico"');
    expect(pngSize(join(pub, "favicon-32.png"))).toEqual([32, 32]);
  });
});
