import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { AvenClient } from "@aven/protocol";
import { DiffView } from "./DiffView.js";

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
  render(<DiffView client={client} worktreeId="w1" spec={{ path: "src/main.ts", group: "unstaged", staged: false, status: "M" }} seq={0} />);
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
