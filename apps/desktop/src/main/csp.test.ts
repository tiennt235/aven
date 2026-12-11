import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The page's Content-Security-Policy meta tag, as directive → sources. */
function csp(): Map<string, string[]> {
  const html = readFileSync(new URL("../renderer/index.html", import.meta.url), "utf8");
  const m = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
  if (!m) throw new Error("no CSP meta tag");
  return new Map(m[1]!.split(";").map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k!, v]));
}

const sources = (p: Map<string, string[]>, d: string) => p.get(d) ?? p.get("default-src") ?? [];

// The file viewer and the Changes panel draw files from blob: URLs (images,
// SVG through <img>, audio and video); the web client's CSP once left blob:
// out of img-src, so every image showed broken there.
describe("CSP", () => {
  it("lets the file viewer show images and play media from blob: URLs, and nothing from the network", () => {
    const p = csp();
    expect(sources(p, "img-src")).toContain("blob:");
    expect(sources(p, "media-src")).toContain("blob:");
    expect(sources(p, "default-src")).toEqual(["'self'"]);
    for (const d of ["img-src", "media-src", "frame-src", "object-src", "font-src", "script-src"]) {
      expect(sources(p, d).filter((s) => /^(https?:|\*|data:.*script)/.test(s))).toEqual([]);
    }
    // Scripts stay same-origin only: no blob: or inline scripts.
    expect(sources(p, "script-src")).toEqual(["'self'"]);
  });
});
