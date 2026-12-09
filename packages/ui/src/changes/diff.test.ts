import { describe, expect, it } from "vitest";
import { parseDiff } from "./diff.js";

describe("parseDiff", () => {
  it("numbers old and new lines across hunks and counts changes", () => {
    const d = parseDiff(
      [
        "diff --git a/a.txt b/a.txt",
        "index 1..2 100644",
        "--- a/a.txt",
        "+++ b/a.txt",
        "@@ -1,3 +1,4 @@ function x()",
        " one",
        "-two",
        "+TWO",
        "+2b",
        " three",
        "@@ -10,1 +11,1 @@",
        "-ten",
        "+TEN",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
    expect(d.added).toBe(3);
    expect(d.removed).toBe(2);
    expect(d.facts).toEqual([]);
    expect(d.lines.map((l) => [l.kind, l.old, l.new, l.text])).toEqual([
      ["hunk", 1, 1, "function x()"],
      ["context", 1, 1, "one"],
      ["del", 2, undefined, "two"],
      ["add", undefined, 2, "TWO"],
      ["add", undefined, 3, "2b"],
      ["context", 3, 4, "three"],
      ["hunk", 10, 11, ""],
      ["del", 10, undefined, "ten"],
      ["add", undefined, 11, "TEN"],
      ["note", undefined, undefined, "No newline at end of file"],
    ]);
  });

  it("reads file facts from the header", () => {
    const d = parseDiff("diff --git a/x b/y\nsimilarity index 90%\nrename from x\nrename to y\n");
    expect(d.facts).toEqual(["90% similar", "Renamed from x"]);
    expect(parseDiff("diff --git a/n b/n\nnew file mode 100644\n--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+hi\n").facts).toEqual(["New file"]);
  });

  it("reads a combined (conflict) diff with two prefix columns", () => {
    const d = parseDiff("diff --cc README.md\n@@@ -1,1 -1,1 +1,5 @@@\n++<<<<<<< HEAD\n +ours\n++=======\n+ theirs\n++>>>>>>> other\n");
    expect(d.combined).toBe(true);
    expect(d.added).toBe(5);
    expect(d.lines[1]).toMatchObject({ kind: "add", prefix: "++", text: "<<<<<<< HEAD", new: 1 });
  });
});
