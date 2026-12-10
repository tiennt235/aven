import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { findUrls, linksOnRow, logicalLine, trimUrl } from "./terminalUrls.js";

const urls = (text: string) => findUrls(text).map((f) => f.url);

describe("finding URLs in terminal text", () => {
  it("finds http, https and mailto links", () => {
    expect(urls("Local: http://localhost:5173/ and https://example.com/a?b=1#c")).toEqual(["http://localhost:5173/", "https://example.com/a?b=1#c"]);
    expect(urls("write to mailto:dev@example.com today")).toEqual(["mailto:dev@example.com"]);
  });

  it("leaves out punctuation that ends the sentence", () => {
    expect(urls("See https://example.com/docs.")).toEqual(["https://example.com/docs"]);
    expect(urls("(see https://example.com/a)")).toEqual(["https://example.com/a"]);
    expect(urls("https://a.dev/x, https://b.dev/y; and 'https://c.dev/z'!")).toEqual(["https://a.dev/x", "https://b.dev/y", "https://c.dev/z"]);
    expect(urls('"https://example.com/q?x=1":')).toEqual(["https://example.com/q?x=1"]);
    expect(urls("<https://example.com/angle>")).toEqual(["https://example.com/angle"]);
  });

  it("keeps brackets that belong to the URL", () => {
    expect(urls("https://en.wikipedia.org/wiki/Foo_(bar)")).toEqual(["https://en.wikipedia.org/wiki/Foo_(bar)"]);
    expect(urls("(https://en.wikipedia.org/wiki/Foo_(bar))")).toEqual(["https://en.wikipedia.org/wiki/Foo_(bar)"]);
    expect(trimUrl("https://x.dev/a[1]")).toBe("https://x.dev/a[1]");
    expect(trimUrl("https://x.dev/a]")).toBe("https://x.dev/a");
  });

  it("ignores other schemes and bare schemes", () => {
    expect(urls("file:///etc/passwd vscode://file/x javascript:alert(1) ftp://host/x")).toEqual([]);
    expect(urls("xhttp://example.com https:// http://.")).toEqual([]);
  });

  it("gives positions in the text", () => {
    expect(findUrls("go to https://x.dev/a.")).toEqual([{ url: "https://x.dev/a", start: 6, end: 21 }]);
  });
});

/** A terminal with the text written (xterm parses asynchronously). */
async function termWith(cols: number, text: string): Promise<Terminal> {
  const t = new Terminal({ cols, rows: 10, allowProposedApi: true });
  await new Promise<void>((r) => t.write(text, r));
  return t;
}

describe("links in the terminal buffer", () => {
  it("joins a URL the terminal wrapped across rows into one link", async () => {
    const url = "https://example.com/a/very/long/path/that/wraps";
    const t = await termWith(20, `see ${url}.\r\nnext`);
    const line = logicalLine(t.buffer.active, 1);
    expect(line.text).toBe(`see ${url}.`);
    const expected = { url, range: { start: { x: 5, y: 1 }, end: { x: 11, y: 3 } } };
    // Every row the URL covers reports the same link.
    for (const row of [0, 1, 2]) expect(linksOnRow(t.buffer.active, row)).toEqual([expected]);
    expect(linksOnRow(t.buffer.active, 3)).toEqual([]);
    t.dispose();
  });

  it("maps wide characters to their cells", async () => {
    const t = await termWith(40, "日本 http://localhost:3000/");
    // 日 and 本 take two cells each, then a space: the URL starts at x 6.
    expect(linksOnRow(t.buffer.active, 0)).toEqual([{ url: "http://localhost:3000/", range: { start: { x: 6, y: 1 }, end: { x: 27, y: 1 } } }]);
    t.dispose();
  });

  it("keeps separate lines separate", async () => {
    const t = await termWith(40, "https://a.dev/x\r\nhttps://b.dev/y");
    expect(linksOnRow(t.buffer.active, 0).map((l) => l.url)).toEqual(["https://a.dev/x"]);
    expect(linksOnRow(t.buffer.active, 1).map((l) => l.url)).toEqual(["https://b.dev/y"]);
    t.dispose();
  });
});
