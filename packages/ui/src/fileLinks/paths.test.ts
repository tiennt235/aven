import { describe, expect, it } from "vitest";
import { findPaths, hrefPath, locate, pathShaped, pickLinks } from "./paths.js";

/** The links in text when only `exist` is on disk: "link text → path:line:col-end". */
const links = (text: string, exist: string[], whole = false) =>
  pickLinks(findPaths(text, whole), (p) => (exist.includes(p) ? p : null)).map((c) => {
    const at = c.line ? `:${c.line}${c.column ? `:${c.column}` : ""}${c.endLine ? `-${c.endLine}` : ""}` : "";
    return `${text.slice(c.start, c.end)} → ${c.hit}${at}`;
  });

describe("finding file paths in text", () => {
  it("reads every way a path and its line are written", () => {
    const f = "src/a.ts";
    expect(links("see src/a.ts for it", [f])).toEqual(["src/a.ts → src/a.ts"]);
    expect(links("src/a.ts:42 and src/a.ts:42:7", [f])).toEqual(["src/a.ts:42 → src/a.ts:42", "src/a.ts:42:7 → src/a.ts:42:7"]);
    expect(links("src/a.ts:42-60", [f])).toEqual(["src/a.ts:42-60 → src/a.ts:42-60"]);
    expect(links("src/a.ts#L42, src/a.ts#L42-L60", [f])).toEqual(["src/a.ts#L42 → src/a.ts:42", "src/a.ts#L42-L60 → src/a.ts:42-60"]);
    expect(links("src/a.ts(59,17): error TS2304", [f])).toEqual(["src/a.ts(59,17) → src/a.ts:59:17"]);
    expect(links('File "src/a.ts", line 12, in main', [f])).toEqual(["src/a.ts → src/a.ts:12"]);
    expect(links("src/a.ts:42:const x = 1", [f])).toEqual(["src/a.ts:42 → src/a.ts:42"]);
    expect(links("src/a.ts:const x = 1", [f])).toEqual(["src/a.ts → src/a.ts"]);
    expect(links("at /w/x/a.go:3, ~/.zshrc and ../b.ts", ["/w/x/a.go", "~/.zshrc", "../b.ts"])).toEqual(["/w/x/a.go:3 → /w/x/a.go:3", "~/.zshrc → ~/.zshrc", "../b.ts → ../b.ts"]);
  });

  it("leaves out the punctuation and brackets around it", () => {
    const f = "src/a.ts";
    for (const t of ["(src/a.ts)", "Update(src/a.ts)", "[src/a.ts]", "**src/a.ts**", "`src/a.ts`.", "“src/a.ts”,", "src/a.ts!", "is it src/a.ts?", "--config=src/a.ts", "@src/a.ts", "│ src/a.ts │", "⎿ src/a.ts"]) {
      expect(links(t, [f]), t).toEqual(["src/a.ts → src/a.ts"]);
    }
    expect(links("look in src/chat/.", ["src/chat/"])).toEqual(["src/chat/ → src/chat/"]);
  });

  it("keeps brackets, spaces and accents that belong to the name", () => {
    expect(links("edit app/[slug]/page.tsx now", ["app/", "app/[slug]/page.tsx"])).toEqual(["app/[slug]/page.tsx → app/[slug]/page.tsx"]);
    expect(links("edit (group)/page.tsx now", ["(group)/page.tsx"])).toEqual(["(group)/page.tsx → (group)/page.tsx"]);
    const v = "docs/ghi chú phát hành.md";
    expect(links(`Notes are in "${v}"; it's done`, [v])).toEqual([`${v} → ${v}`]);
    expect(links(v, [v], true)).toEqual([`${v} → ${v}`]);
    // Spaces only inside quotes, or when the text as a whole is the path.
    expect(links(`see ${v} there`, [v])).toEqual([]);
    expect(links("cat 'src/a.ts and more'", ["src/a.ts"])).toEqual(["src/a.ts → src/a.ts"]);
  });

  it("does not ask about what cannot be a file, and leaves URLs alone", () => {
    const asked = (t: string) => findPaths(t).map((c) => c.path);
    expect(asked("1/2 or 3/4/2026, version v1.2.3, e.g. this, //comment, src/**/*.ts")).toEqual([]);
    expect(asked("https://x.dev/src/a.ts http://localhost:3000/b.ts ssh://h/p.ts")).toEqual([]);
    expect(pathShaped("Makefile") && pathShaped(".gitignore") && pathShaped("ChatView.tsx") && pathShaped("vite.config.ts")).toBe(true);
    expect(pathShaped("word") || pathShaped("Hello.") || pathShaped("...") || pathShaped("/")).toBe(false);
  });

  it("stays quick on a long line", () => {
    const t = "a/b(".repeat(5000);
    const from = performance.now();
    findPaths(t);
    findPaths("'x ".repeat(5000));
    expect(performance.now() - from).toBeLessThan(1000);
  });
});

describe("markdown link targets", () => {
  it("reads relative, file: and percent-encoded ones, not other schemes", () => {
    expect(hrefPath("src/a.ts#L4")).toMatchObject({ path: "src/a.ts", line: 4 });
    expect(hrefPath("file:///w/a.ts")).toMatchObject({ path: "/w/a.ts" });
    expect(hrefPath("docs/a%20b.md")).toMatchObject({ path: "docs/a b.md" });
    for (const h of ["https://x.dev/a.ts", "mailto:a@b.co", "#top", "vscode://file/a.ts", "javascript:alert(1)"]) expect(hrefPath(h), h).toBeNull();
  });
});

describe("finding an edit in the file", () => {
  const text = "one\r\ntwo\r\nthree\r\nfour\r\n";
  it("is the added lines, else the longest of them, else nowhere", () => {
    expect(locate(text, "two\nthree")).toEqual({ line: 2, endLine: 3 });
    expect(locate(text, "gone\nthree")).toEqual({ line: 3, endLine: 3 });
    expect(locate(text, "gone")).toBeNull();
    expect(locate(text, "  \n")).toBeNull();
  });
});
