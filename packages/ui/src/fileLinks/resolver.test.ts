import { describe, expect, it, vi } from "vitest";
import { Terminal, type ILink } from "@xterm/xterm";
import { AvenError, ErrorCode, FileKind, type AvenClient } from "@aven/protocol";
import { htmlPaths, linkHtml } from "./html.js";
import { PathResolver } from "./resolver.js";
import { fileLinkProvider } from "./terminal.js";

/** A client that knows these files; every call it got. */
function fake(files: string[]) {
  const calls: string[][] = [];
  const client = {
    resolvePaths: vi.fn(async (_root: string, _cwd: string, paths: string[]) => {
      calls.push(paths);
      return paths.map((p) => (files.includes(p) ? { path: `/w/${p}`, kind: p.endsWith("/") ? FileKind.DIR : FileKind.FILE } : { path: "", kind: 0 }));
    }),
  };
  return { files, calls, client, resolver: new PathResolver(client as unknown as AvenClient, "/w", "/w") };
}

describe("asking which paths exist", () => {
  it("sends one call for many, once each, and tells subscribers", async () => {
    const f = fake(["a.ts"]);
    const heard = vi.fn();
    f.resolver.subscribe(heard);
    f.resolver.want(["a.ts", "b.ts"]);
    const got = await f.resolver.resolve(["a.ts", "c.ts"]);
    expect(f.calls).toEqual([["a.ts", "b.ts", "c.ts"]]);
    expect(got.get("a.ts")).toEqual({ path: "/w/a.ts", dir: false });
    expect(got.get("c.ts")).toBeNull();
    expect(heard).toHaveBeenCalledTimes(1);
    f.resolver.want(["a.ts", "b.ts", "c.ts"]);
    await new Promise((r) => setTimeout(r, 40));
    expect(f.calls).toHaveLength(1);
  });

  it("asks for an accented name in both Unicode forms", async () => {
    const f = fake(["chú.md".normalize("NFD")]);
    expect((await f.resolver.resolve(["chú.md".normalize("NFC")])).get("chú.md".normalize("NFC"))?.dir).toBe(false);
  });

  it("keeps what it knew while the daemon is away, and gives up on one without the call", async () => {
    const f = fake(["a.ts"]);
    await f.resolver.resolve(["a.ts"]);
    f.client.resolvePaths.mockRejectedValueOnce(new Error("closed"));
    expect((await f.resolver.resolve(["b.ts"])).get("b.ts")).toBeNull();
    expect(f.resolver.peek("a.ts")?.path).toBe("/w/a.ts");
    f.client.resolvePaths.mockRejectedValueOnce(new AvenError(ErrorCode.UNIMPLEMENTED, "unknown call"));
    await f.resolver.resolve(["c.ts"]);
    const n = f.client.resolvePaths.mock.calls.length;
    await f.resolver.resolve(["d.ts"]);
    expect(f.client.resolvePaths.mock.calls.length).toBe(n);
  });
});

describe("links in rendered markdown", () => {
  const html =
    '<p>In <code>src/a b.ts</code>, <a href="src/a.ts#L4">the trim</a>, src/a.ts:9 and src/gone.ts. <a href="https://x.dev/src/a.ts">src/a.ts</a></p><pre><code>src/a.ts</code></pre><span data-file="0">x</span>';
  it("wraps what exists in text, code and link targets; not fenced code or web links", () => {
    expect(htmlPaths(html)).toEqual(expect.arrayContaining(["src/a b.ts", "src/a.ts", "src/gone.ts"]));
    const known = ["src/a b.ts", "src/a.ts"];
    const r = linkHtml(html, (p) => (known.includes(p) ? { path: `/w/${p}`, dir: false } : null));
    const doc = new DOMParser().parseFromString(r.html, "text/html");
    const got = [...doc.querySelectorAll("[data-file]")].map((e) => [e.textContent, r.targets[Number(e.getAttribute("data-file"))]!.path, r.targets[Number(e.getAttribute("data-file"))]!.line ?? 0]);
    expect(got).toEqual([
      ["src/a b.ts", "/w/src/a b.ts", 0],
      ["the trim", "/w/src/a.ts", 4],
      ["src/a.ts:9", "/w/src/a.ts", 9],
    ]);
    expect(doc.querySelector("pre .file-link, a .file-link")).toBeNull();
  });
});

describe("links in the terminal buffer", () => {
  it("underlines a path that exists, across wrapped rows, and nothing else", async () => {
    const t = new Terminal({ cols: 20, rows: 10, allowProposedApi: true });
    await new Promise<void>((r) => t.write("日 packages/ui/src/files.ts:42 no/such.ts\r\nplain", r));
    const f = fake(["packages/ui/src/files.ts"]);
    const activate = vi.fn();
    const at = (row: number, r: PathResolver | null = f.resolver) => new Promise<ILink[] | undefined>((done) => fileLinkProvider(t, () => r, activate).provideLinks(row, done));
    const [link, ...rest] = (await at(1))!;
    expect(rest).toEqual([]);
    expect(link!.text).toBe("packages/ui/src/files.ts:42");
    expect(link!.range).toEqual({ start: { x: 4, y: 1 }, end: { x: 10, y: 2 } });
    link!.activate(new MouseEvent("click"), link!.text);
    expect(activate.mock.calls[0]![0]).toMatchObject({ path: "/w/packages/ui/src/files.ts", line: 42 });
    expect(await at(4)).toBeUndefined();
    expect(await at(1, null)).toBeUndefined();
    t.dispose();
  });
});
