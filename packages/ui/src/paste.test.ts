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

describe("hidden Unicode", () => {
  it("drops bidi controls and counts them", () => {
    // The classic Trojan Source line: RLO ... LRI ... PDI hides what the code does.
    const r = pasteSafe("access‮ level⁦ admin⁩ ‎‏؜‪‫‬‭⁧⁨ok");
    expect(r.text).toBe("access level admin ok");
    expect(r.removed).toBe("12 hidden Unicode characters (bidi control)");
    expect(pasteSafe("a‮b‮c").removed).toBe("2 hidden Unicode characters (bidi control)");
  });

  it("drops zero-width and invisible characters", () => {
    const r = pasteSafe("﻿de​ploy⁠ ⁡⁢⁣⁤ma­in᠎ x‌y a‍b");
    expect(r.text).toBe("deploy main xy ab");
    expect(r.removed).toBe("11 hidden Unicode characters (zero-width, soft hyphen)");
  });

  it("names control characters and hidden Unicode apart", () => {
    expect(pasteSafe("a\x07b​c").removed).toBe("1 control character (BEL), 1 hidden Unicode character (zero-width)");
  });

  it("keeps ZWJ inside emoji sequences only", () => {
    for (const e of ["👩‍💻", "👨‍👩‍👧‍👦", "👨🏽‍💻", "❤️‍🔥", "🏳️‍🌈", "🧑🏿‍🤝‍🧑🏻"]) {
      expect(pasteSafe(`ship ${e} it`), e).toEqual({ text: `ship ${e} it`, removed: "" });
    }
    expect(pasteSafe("a‍💻 👩‍b ‍").text).toBe("a💻 👩b ");
    // A hidden character between the emoji goes; the joiner it hid then joins them.
    expect(pasteSafe("👩​‍💻").text).toBe("👩‍💻");
  });

  it("keeps ZWNJ in Persian and Hindi words, nowhere else", () => {
    for (const w of ["می‌خواهم", "क्‌ष", "نامه‌ها"]) {
      expect(pasteSafe(w), w).toEqual({ text: w, removed: "" });
    }
    expect(pasteSafe("ad‌min a‌م").text).toBe("admin aم");
  });

  it("leaves normal text alone", () => {
    for (const s of [
      "Sửa lỗi đăng nhập", // precomposed
      "Sửa lỗi đăng nhập", // decomposed: combining diacritics
      "修复登录重定向 ログイン修正 로그인 수정",
      "✔️ ☑️ ⚠️ 1️⃣ #️⃣", // VS16 and keycaps
      "👍🏻 👋🏿 🙌🏽", // skin tones
      "🇻🇳 🏴󠁧󠁢󠁳󠁣󠁴󠁿", // flags, tag sequence
      "עברית ومرحبا", // right-to-left text without any control
    ]) {
      expect(pasteSafe(s), s).toEqual({ text: s, removed: "" });
      expect(displaySafe(s), s).toBe(s);
    }
  });

  it("displaySafe drops them too", () => {
    expect(displaySafe("Fix‮​ login⁦")).toBe("Fix login");
  });

  it("can keep them, for a path that must stay as it is", () => {
    expect(pasteSafe("/tmp/ma­in​\x07", { hidden: false })).toEqual({ text: "/tmp/ma­in​", removed: "1 control character (BEL)" });
  });
});
