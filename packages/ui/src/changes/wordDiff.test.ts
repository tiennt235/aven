// @vitest-environment node
import { describe, expect, it } from "vitest";
import { BUILTIN_THEMES } from "../theme/builtin.js";
import { contrast, mix } from "../theme/contrast.js";
import { parseDiff } from "./diff.js";
import { MAX_LINE, tokenize, wordDiff, wordHighlights, type Span } from "./wordDiff.js";

const marked = (text: string, s: readonly Span[]) => s.map(([a, b]) => text.slice(a, b));

describe("tokenize", () => {
  it("splits words, runs of spaces and single punctuation, losing nothing", () => {
    const line = "  foo_bar(x1, 'é') => y;";
    expect(tokenize(line)).toEqual(["  ", "foo_bar", "(", "x1", ",", " ", "'", "é", "'", ")", " ", "=", ">", " ", "y", ";"]);
    expect(tokenize(line).join("")).toBe(line);
    expect(tokenize("")).toEqual([]);
  });
});

describe("wordDiff", () => {
  it("marks the changed word on each side", () => {
    const a = "const total = price * qty;";
    const b = "const total = price * quantity;";
    const d = wordDiff(a, b)!;
    expect(marked(a, d.a)).toEqual(["qty"]);
    expect(marked(b, d.b)).toEqual(["quantity"]);
  });

  it("marks an insertion on one side only", () => {
    const d = wordDiff("call(a)", "call(a, b)")!;
    expect(d.a).toEqual([]);
    expect(marked("call(a, b)", d.b)).toEqual([", b"]);
  });

  it("trims spaces from the edges of a mark, but keeps a change of spaces alone", () => {
    const b = "sign({ sub: id, role: r }, KEY)";
    expect(marked(b, wordDiff("sign({ sub: id }, KEY)", b)!.b)).toEqual([", role: r"]);
    const d = wordDiff("if (a  &&  b) go();", "if (a && b) go();")!;
    expect(marked("if (a  &&  b) go();", d.a)).toEqual(["  ", "  "]);
  });

  it("joins changes split only by spaces into one range", () => {
    const a = "return one two three;";
    const b = "return uno dos three;";
    expect(marked(a, wordDiff(a, b)!.a)).toEqual(["one two"]);
    // Two changes with a kept word between stay apart.
    const c = "let a = b + c;";
    const e = "let x = b + y;";
    expect(marked(e, wordDiff(c, e)!.b)).toEqual(["x", "y"]);
  });

  it("skips pairs that share too little, so unrelated lines do not light up", () => {
    expect(wordDiff("import { foo } from './foo';", "  return reduce(values, sum);")).toBeNull();
    expect(wordDiff("alpha beta gamma delta", "alpha zeta eta theta iota")).toBeNull();
  });

  it("skips equal lines, long lines and lines changed end to end", () => {
    expect(wordDiff("same", "same")).toBeNull();
    const long = "x ".repeat(MAX_LINE / 2 + 1);
    expect(wordDiff(long, long + "y")).toBeNull();
    expect(wordDiff("foo", "bar")).toBeNull();
    expect(wordDiff("   ", "  ")).toBeNull();
  });

  it("does not count indentation as shared text", () => {
    expect(wordDiff("        a", "        b")).toBeNull();
  });
});

describe("wordHighlights", () => {
  const lines = (body: string[]) => parseDiff(["@@ -1,9 +1,9 @@", ...body, ""].join("\n")).lines;

  it("pairs a removed run with the added run after it, in order, and pairs the overlap of unequal runs", () => {
    const l = lines([" keep", "-let a = 1;", "-let b = 2;", "-let c = 3;", "+let a = 10;", "+let b = 20;", " keep"]);
    const h = wordHighlights(l);
    // 0 hunk, 1 keep, 2-4 removed, 5-6 added: c has no partner.
    expect([...h.keys()].sort()).toEqual([2, 3, 5, 6]);
    expect(marked(l[2]!.text, h.get(2)!)).toEqual(["1"]);
    expect(marked(l[5]!.text, h.get(5)!)).toEqual(["10"]);
    expect(marked(l[6]!.text, h.get(6)!)).toEqual(["20"]);
  });

  it("does not pair across context, and an added run alone gets nothing", () => {
    const l = lines(["-let a = 1;", " middle", "+let a = 2;", "+let z = 9;"]);
    expect(wordHighlights(l).size).toBe(0);
  });

  it("pairs across a \\ No newline note", () => {
    const l = lines(["-end = 1", "\\ No newline at end of file", "+end = 2"]);
    const h = wordHighlights(l);
    expect(marked(l[1]!.text, h.get(1)!)).toEqual(["1"]);
    expect(marked(l[3]!.text, h.get(3)!)).toEqual(["2"]);
  });

  it("gives combined (merge) diffs none", () => {
    expect(wordHighlights(lines(["-let a = 1;", "+let a = 2;"]), true).size).toBe(0);
  });

  it("stays fast on a large change", () => {
    const body: string[] = [];
    for (let i = 0; i < 2000; i++) body.push(`-  const value${i} = compute(${i}, options.alpha, options.beta);`);
    for (let i = 0; i < 2000; i++) body.push(`+  const value${i} = compute(${i * 2}, options.alpha, options.gamma);`);
    const t = performance.now();
    expect(wordHighlights(lines(body)).size).toBe(4000);
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

const hc = BUILTIN_THEMES.find((t) => t.id === "high-contrast")!;

/** changes.css: the strong tints are color-mix(state N%, --term-bg); the diff text is --foreground. */
describe.each(BUILTIN_THEMES.flatMap((t) => (["light", "dark"] as const).filter((s) => t[s]).map((s) => [`${t.name} ${s}`, t[s]!] as const)))("word tints, %s", (_n, v) => {
  it("keep diff text readable on the strong add and remove tints", () => {
    const min = v === hc.light || v === hc.dark ? 7 : 4.5;
    expect(contrast(v.foreground, mix(v["term-bg"], v.success, 0.42))).toBeGreaterThanOrEqual(min);
    expect(contrast(v.foreground, mix(v["term-bg"], v.danger, 0.40))).toBeGreaterThanOrEqual(min);
  });
});
