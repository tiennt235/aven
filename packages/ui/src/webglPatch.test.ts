// @vitest-environment node
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * patches/@xterm__addon-webgl@0.20.0-beta.333.patch hooks the minified texture atlas class by
 * name. An upgrade of the addon must drop or redo the patch; this fails if the installed build
 * is not the patched one or the hooked names moved.
 */
describe("addon-webgl patch", () => {
  const lib = join(dirname(createRequire(import.meta.url).resolve("@xterm/addon-webgl")), "addon-webgl.mjs");
  const src = readFileSync(lib, "utf8");

  it("is applied to the ES module build that Vite bundles", () => {
    expect(src).toContain("queueMicrotask(function () { __avenHookAtlas(e0); });");
    expect(src).toContain("function __avenAttachGlyphCanvas(");
    expect(src).toContain("function __avenGuardFont(");
  });

  it("hooks the texture atlas class, which still has the hooked members", () => {
    expect(src).toMatch(/e0=class i\{constructor\(e,t,r,s\)\{this\._document=e;/);
    const atlas = src.slice(src.indexOf("e0=class i{"));
    expect(atlas).toMatch(/^[^]*?_drawToCache\(e,t,r,s,a,o\)\{/);
    expect(atlas).toContain("this._tmpCanvas.parentElement!==o");
    expect(atlas).toContain("this._tmpCtx.font=`");
  });

  it("writes a defined fragment for an out-of-range atlas page", () => {
    expect(src).toContain("void main() {\n  outColor = vec4(0.0);\n  if (v_texpage == 0) {");
  });
});
