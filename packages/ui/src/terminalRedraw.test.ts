import { afterEach, describe, expect, it } from "vitest";
import { atlasChanged, registerTerminal, resetAtlasRedrawForTests } from "./terminalRedraw.js";

function fake(onClear?: () => void) {
  return { rows: 3, clears: 0, refreshes: 0, clearTextureAtlas() { this.clears++; onClear?.(); }, refresh() { this.refreshes++; } };
}

const frames = () => new Promise((r) => setTimeout(r, 60));

describe("atlasChanged", () => {
  afterEach(() => resetAtlasRedrawForTests());

  it("repaints every open terminal when the shared atlas reorganizes", async () => {
    const a = fake();
    const b = fake();
    const offA = registerTerminal(a);
    const offB = registerTerminal(b);
    atlasChanged();
    await frames();
    expect([a.clears, a.refreshes, b.clears, b.refreshes]).toEqual([1, 1, 1, 1]);
    offA();
    offB();
  });

  it("ignores the atlas events its own clear fires, and repaints at most twice a second", async () => {
    // A clear that fires the atlas event again, as the WebGL addon does.
    const a = fake(() => atlasChanged());
    const off = registerTerminal(a);
    atlasChanged();
    await frames();
    expect(a.clears).toBe(1);
    // A burst of page merges right after: held by the limit, then one repaint when it ends.
    atlasChanged();
    atlasChanged();
    await frames();
    expect(a.clears).toBe(1);
    await new Promise((r) => setTimeout(r, 600));
    expect(a.clears).toBe(2);
    off();
  });
});
