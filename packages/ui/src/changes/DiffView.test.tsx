import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { AvenClient } from "@aven/protocol";
import { DiffView } from "./DiffView.js";
import { formatSize } from "../files.js";
import { fixture } from "../test/fixtures.js";

beforeAll(() => {
  let n = 0;
  URL.createObjectURL = () => `blob:test/${++n}`;
  URL.revokeObjectURL = () => {};
});

const DIFF = [
  "diff --git a/src/main.ts b/src/main.ts",
  "--- a/src/main.ts",
  "+++ b/src/main.ts",
  "@@ -1,4 +1,4 @@",
  " export {};",
  "-const total = price * qty;",
  "+const total = price * quantity;",
  "-import { foo } from './foo';",
  "+  return reduce(values, sum);",
  "",
].join("\n");

function view(text: string) {
  const client = { gitDiff: async () => ({ path: "src/main.ts", text, binary: false, truncated: false }) } as unknown as AvenClient;
  render(<DiffView client={client} worktreeId="w1" worktreePath="/r" spec={{ path: "src/main.ts", group: "unstaged", staged: false, status: "M" }} seq={0} />);
  return screen.findByRole("region", { name: "Changes in src/main.ts, unstaged" });
}

describe("DiffView word highlights", () => {
  it("marks the changed words of a paired line and leaves unrelated pairs plain", async () => {
    const v = await view(DIFF);
    await within(v).findByText("quantity");
    const rows = [...v.querySelectorAll("tbody tr.diff-line")];
    const words = (r: Element) => [...r.querySelectorAll(".diff-word")].map((w) => w.textContent);
    expect(rows.map(words)).toEqual([[], ["qty"], ["quantity"], [], []]);
    // The marks are inline spans inside the text cell: the cell's text, and so a copy, is the plain line.
    expect(rows[2]!.querySelector(".diff-text")!.textContent).toBe("const total = price * quantity;");
    expect(rows[2]!.querySelector(".diff-text")!.children.length).toBe(1);
  });
});

describe("DiffView binary files", () => {
  const icon = fixture("icon-512.png");
  const old = fixture("icon-512-old.png");
  const bin = (p: string) => `diff --git a/${p} b/${p}\nBinary files a/${p} and b/${p} differ\n`;
  /** A client whose work tree holds `work` and whose git holds `git` (`${rev}:${path}`). */
  function client(path: string, work: Record<string, Uint8Array>, git: Record<string, Uint8Array>) {
    const calls: string[] = [];
    const c = {
      gitDiff: async () => ({ path, text: bin(path), binary: true, truncated: false }),
      statPath: async (p: string) => ({ path: p, size: BigInt(work[p]?.length ?? 0) }),
      readFile: async ({ path: p }: { path: string }) => {
        calls.push(`work ${p}`);
        const d = work[p]!;
        return { data: d, totalSize: BigInt(d.length), eof: true };
      },
      readGitFile: async ({ path: p, rev }: { path: string; rev: string }) => {
        calls.push(`git ${rev}:${p}`);
        const d = git[`${rev}:${p}`];
        if (!d) throw new Error(`${p} is not in ${rev || "the index"}`);
        return { data: d, totalSize: BigInt(d.length), eof: true };
      },
    } as unknown as AvenClient;
    return { c, calls };
  }
  const show = (c: AvenClient, spec: Parameters<typeof DiffView>[0]["spec"], onOpenFile?: () => void) =>
    render(<DiffView client={c} worktreeId="w1" worktreePath="/r" spec={spec} seq={0} onOpenFile={onOpenFile} />);

  // The owner's case: an untracked icon showed "Binary file. Git shows no text diff for it. Open it from Files to see it."
  it("shows an untracked image inline, not a notice", async () => {
    const { c, calls } = client("build/icons/512x512.png", { "/r/build/icons/512x512.png": icon }, {});
    show(c, { path: "build/icons/512x512.png", group: "untracked", staged: false, status: "?" });
    const img = (await screen.findByRole("img", { name: "512x512.png, added" })) as HTMLImageElement;
    expect(img.src).toMatch(/^blob:/);
    expect(screen.getByText("Added")).toBeTruthy();
    expect(screen.queryByText(/Open it from Files/)).toBeNull();
    expect(calls).toEqual(["work /r/build/icons/512x512.png"]);
  });

  it("shows a modified image as Before (the index) and After (the work tree)", async () => {
    const { c, calls } = client("a/icon.png", { "/r/a/icon.png": icon }, { ":a/icon.png": old });
    show(c, { path: "a/icon.png", group: "unstaged", staged: false, status: "M" });
    expect(await screen.findByRole("img", { name: "icon.png, before" })).toBeTruthy();
    expect(await screen.findByRole("img", { name: "icon.png, after" })).toBeTruthy();
    expect(await screen.findByText(`+${formatSize(icon.length - old.length)}`)).toBeTruthy();
    expect(calls.sort()).toEqual(["git :a/icon.png", "work /r/a/icon.png"]);
  });

  it("reads a staged change from HEAD and the index, and a staged deletion from HEAD alone", async () => {
    let { c, calls } = client("a/icon.png", {}, { "HEAD:a/old.png": old, ":a/icon.png": icon });
    const v = show(c, { path: "a/icon.png", origPath: "a/old.png", group: "staged", staged: true, status: "R" });
    expect(await screen.findByRole("img", { name: "icon.png, after" })).toBeTruthy();
    expect(calls.sort()).toEqual(["git :a/icon.png", "git HEAD:a/old.png"]);
    v.unmount();
    ({ c, calls } = client("a/gone.png", {}, { "HEAD:a/gone.png": old }));
    show(c, { path: "a/gone.png", group: "staged", staged: true, status: "D" });
    expect(await screen.findByRole("img", { name: "gone.png, deleted" })).toBeTruthy();
    expect(calls).toEqual(["git HEAD:a/gone.png"]);
  });

  it("says when the old version cannot be read (an older daemon) and still shows the new one", async () => {
    const { c } = client("a/icon.png", { "/r/a/icon.png": icon }, {});
    show(c, { path: "a/icon.png", group: "unstaged", staged: false, status: "M" });
    expect(await screen.findByText(/This version could not be read: a\/icon.png is not in the index/)).toBeTruthy();
    expect(await screen.findByRole("img", { name: "icon.png, after" })).toBeTruthy();
  });

  it("gives other binary files their type, size and Open, which opens the file viewer", async () => {
    const font = fixture("Inter.woff2");
    const { c } = client("fonts/Inter.woff2", { "/r/fonts/Inter.woff2": font }, {});
    const open = vi.fn();
    show(c, { path: "fonts/Inter.woff2", group: "untracked", staged: false, status: "?" }, open);
    expect(await screen.findByText("WOFF2 font · 64 B")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(open).toHaveBeenCalledOnce();
  });
});
