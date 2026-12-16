import { describe, expect, it } from "vitest";
import { plainGlyphs } from "./terminalGlyphs.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

describe("plainGlyphs", () => {
  it("shows Claude Code's ⏺ as a plain ●, leaves everything else", () => {
    const f = plainGlyphs();
    expect(dec.decode(f(enc.encode("⏺ I've saved it\r\n● already plain, ─── lines, 中文 ✻")))).toBe("● I've saved it\r\n● already plain, ─── lines, 中文 ✻");
  });

  it("joins a ⏺ split across chunks", () => {
    const bytes = enc.encode("a⏺b");
    for (let cut = 1; cut < bytes.length; cut++) {
      const f = plainGlyphs();
      const out = dec.decode(f(bytes.subarray(0, cut)), { stream: true }) + dec.decode(f(bytes.subarray(cut)));
      expect(out, `cut at ${cut}`).toBe("a●b");
    }
  });

  it("does not copy a chunk without ⏺, and passes a lone 0xe2 lead byte that is something else", () => {
    const f = plainGlyphs();
    const plain = enc.encode("plain text");
    expect(f(plain)).toBe(plain);
    expect(dec.decode(f(enc.encode("x─")))).toBe("x─");
  });
});
