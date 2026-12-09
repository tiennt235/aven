import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ThemeFiles } from "./themes";

describe("ThemeFiles", () => {
  let dir: string;
  let files: ThemeFiles;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aven-themes-"));
    files = new ThemeFiles(join(dir, "themes"), join(dir, "theme.json"));
  });
  afterEach(() => {
    files.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists, writes and removes theme files, and keeps the choice", () => {
    expect(files.list()).toEqual([]);
    files.write("dusk.json", '{"name":"Dusk"}');
    writeFileSync(join(dir, "themes", "notes.txt"), "not a theme");
    expect(files.list()).toEqual([{ file: "dusk.json", text: '{"name":"Dusk"}' }]);
    files.remove("dusk.json");
    expect(files.list()).toEqual([]);
    expect(files.loadChoice()).toBeNull();
    files.saveChoice('{"themeId":"clay"}');
    expect(readFileSync(join(dir, "theme.json"), "utf8")).toBe('{"themeId":"clay"}');
  });

  it("refuses names with paths in them", () => {
    expect(() => files.write("../evil.json", "{}")).toThrow(/not a theme file name/);
    expect(() => files.write("Dusk Theme.json", "{}")).toThrow(/not a theme file name/);
    expect(() => files.remove("../theme.json")).toThrow(/not a theme file/);
  });

  it("reports changes in the folder", async () => {
    files.list();
    let n = 0;
    files.watch(() => n++);
    // macOS FSEvents can miss a write made right after the watch starts, and
    // delivers late on a loaded runner: write again until one is reported.
    for (let i = 0; i < 50 && n === 0; i++) {
      writeFileSync(join(dir, "themes", "agent.json"), `{"i":${i}}`);
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(n).toBeGreaterThan(0);
  });
});
