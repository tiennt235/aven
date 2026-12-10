// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formatKeys, shortcutGroups, shortcuts, shortcutsMarkdown } from "./shortcuts.js";

describe("shortcuts", () => {
  it("is the table DESIGN.md documents", () => {
    const design = readFileSync(new URL("../../../DESIGN.md", import.meta.url), "utf8");
    const start = design.indexOf("| Keys | Action |");
    const table = design.slice(start, design.indexOf("\n\n", start));
    // Regenerate with shortcutsMarkdown() when a shortcut changes.
    expect(table).toBe(shortcutsMarkdown());
  });

  it("writes keys for each platform", () => {
    expect(formatKeys("Mod+K", false)).toBe("Ctrl+K");
    expect(formatKeys("Mod+K", true)).toBe("⌘K");
    expect(formatKeys("Mod+Shift+`", true)).toBe("⇧⌘`");
    expect(formatKeys("Mod+Alt+B", true)).toBe("⌥⌘B");
    expect(formatKeys("Mod+1 … 4", true)).toBe("⌘1 … 4");
    expect(formatKeys("Alt+Up", false)).toBe("Alt+Up");
    expect(formatKeys("Mod+\\", true)).toBe("⌘\\");
    expect(formatKeys("Mod+Alt+Shift+Left", true)).toBe("⌥⇧⌘Left");
    expect(formatKeys("Mod+Shift+\\", false)).toBe("Ctrl+Shift+\\");
  });

  it("puts every shortcut in a known group", () => {
    expect(shortcuts.every((s) => shortcutGroups.includes(s.group))).toBe(true);
  });
});
