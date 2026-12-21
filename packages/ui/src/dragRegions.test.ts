// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * macOS Electron takes window drag regions from CSS alone: a menu, dialog or toast drawn over a
 * drag region (the sidebar, a title bar) loses its clicks to the window drag unless it is
 * no-drag itself. jsdom cannot see this; the rule must stay.
 */
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

describe("drag regions", () => {
  it("every floating layer opts out of the window drag", () => {
    const rule = /([^{}]+)\{\s*-webkit-app-region:\s*no-drag;\s*\}/g;
    const noDrag = new Set([...css.matchAll(rule)].flatMap((m) => m[1]!.split(",").map((s) => s.trim())));
    for (const layer of [".menu", ".modal-backdrop", ".toasts"]) expect(noDrag, layer).toContain(layer);
  });

  it("the sidebar's project tree is no-drag, so its rows can be dragged to reorder them", () => {
    const rule = /([^{}]+)\{\s*-webkit-app-region:\s*no-drag;\s*\}/g;
    const noDrag = new Set([...css.matchAll(rule)].flatMap((m) => m[1]!.split(",").map((s) => s.trim())));
    for (const part of [".sidebar .tree", ".sidebar button", ".projects-flyout"]) expect(noDrag, part).toContain(part);
  });

  it("the sidebar is a drag region, so the rule above matters", () => {
    expect(css).toMatch(/\.sidebar \{[^}]*-webkit-app-region: drag;/);
  });
});
