import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openRefusal } from "./hostFiles";

describe("openRefusal", () => {
  const dir = mkdtempSync(join(tmpdir(), "aven-open-"));
  const file = (name: string, mode = 0o644) => {
    const p = join(dir, name);
    writeFileSync(p, "x");
    chmodSync(p, mode);
    return p;
  };

  it("opens documents and media", async () => {
    expect(await openRefusal(file("report.pdf"), "linux")).toBe("");
    expect(await openRefusal(file("Deck.PPTX"), "darwin")).toBe("");
  });

  it("refuses programs, scripts, executables, folders and relative or missing paths", async () => {
    expect(await openRefusal(file("setup.exe"), "win32")).toMatch(/programs/);
    expect(await openRefusal(file("run.SH"), "linux")).toMatch(/programs/);
    // The execute bit is checked on the file itself, and a Windows file system has none to set.
    if (process.platform !== "win32") expect(await openRefusal(file("tool", 0o755), "linux")).toMatch(/executable/);
    // Windows has no execute bit: only the extension counts there.
    expect(await openRefusal(file("notes.txt", 0o755), "win32")).toBe("");
    mkdirSync(join(dir, "Thing.app"));
    expect(await openRefusal(join(dir, "Thing.app"), "darwin")).toMatch(/not a file/);
    expect(await openRefusal("relative.pdf")).toMatch(/absolute/);
    expect(await openRefusal(join(dir, "missing.pdf"))).toMatch(/does not exist/);
    expect(await openRefusal(42)).toMatch(/absolute/);
  });
});
