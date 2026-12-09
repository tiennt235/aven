import { describe, expect, it } from "vitest";
import { displaySafe, pasteSafe } from "./paste.js";

describe("pasteSafe", () => {
  it("leaves plain text, tabs and newlines alone", () => {
    expect(pasteSafe("a\tb\nc ü ✓")).toEqual({ text: "a\tb\nc ü ✓", removed: "" });
  });

  it("removes every paste marker, nested ones included", () => {
    const r = pasteSafe("a\x1b[200~b\x1b[201~c\x1b[20\x1b[201~1~d\x1b[201~");
    expect(r.text).toBe("abcd");
    expect(r.text).not.toContain("\x1b");
    expect(r.removed).toBe("5 paste markers"); // the nested one counts twice: it forms again once the inner one goes
  });

  it("drops escape sequences and control characters but tab and newline", () => {
    const r = pasteSafe("\x1b[31mred\x1b[0m\r\nline\rover\x07\x08\x00\x7f\x9b\x10!\x1b]0;title\x07end\x1b");
    expect(r.text).toBe("red\nlineover!end");
    expect(r.removed).toBe("3 escape sequences, 8 control characters (CR, BEL, BS, NUL, DEL, U+009B, U+0010, ESC)");
  });

  it("never leaves an ESC behind", () => {
    for (const s of ["\x1b", "\x1b[", "\x1b[20\x1b[0m1~x", "\x1b\x1b[201~[201~", "\x1b]unterminated"]) {
      expect(pasteSafe(s).text, JSON.stringify(s)).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    }
  });
});

describe("displaySafe", () => {
  it("drops control characters and sequences and keeps a label on one line", () => {
    expect(displaySafe("ci /\x07 test\x1b[31m red\x1b[0m")).toBe("ci / test red");
    expect(displaySafe(" build\r\n\tlinux\u0085 ")).toBe("build linux");
    expect(displaySafe("Fix the login redirect loop")).toBe("Fix the login redirect loop");
  });
});
