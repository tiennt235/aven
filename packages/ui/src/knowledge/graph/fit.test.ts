import { describe, expect, it } from "vitest";
import { placeLabels } from "./draw.js";
import { fitView } from "./fit.js";
import type { SimNode } from "./layout.js";

const node = (id: string, x: number, y: number, label = id): SimNode =>
  ({ id, x, y, r: 4, node: { id, kind: "note", label, degree: 1 } }) as unknown as SimNode;

/** Screen boxes of the dots and their labels (labels drawn 3px under the dot, 15px tall). */
function boxes(nodes: SimNode[], v: { x: number; y: number; k: number }, w: (n: SimNode) => number) {
  return nodes.map((n) => {
    const sx = n.x * v.k + v.x;
    const sy = n.y * v.k + v.y;
    const half = Math.max(n.r * v.k, w(n) / 2);
    return { left: sx - half, right: sx + half, top: sy - n.r * v.k, bottom: sy + n.r * v.k + 3 + 15 };
  });
}

describe("fitView", () => {
  // A lopsided local graph: the centre on the left, its neighbours to the right, one long label on the far left.
  const centre = node("aven", 0, 0);
  const nodes = [centre, node("a", -40, -10, "Backoff and jitter"), node("b", 60, -50), node("c", 90, 20, "Login redirect loop"), node("d", 70, 60)];
  const width = (n: SimNode) => n.node.label.length * 7;
  const all = () => new Map(nodes.map((n) => [n.id, width(n)]));
  const none = () => new Map<string, number>();

  for (const w of [232, 292]) {
    it(`keeps every dot and label inside a ${w}px canvas`, () => {
      const v = fitView({ nodes, width: w, height: 220, labels: all, centre })!;
      for (const b of boxes(nodes, v, width)) {
        expect(b.left).toBeGreaterThanOrEqual(0);
        expect(b.right).toBeLessThanOrEqual(w);
        expect(b.top).toBeGreaterThanOrEqual(0);
        expect(b.bottom).toBeLessThanOrEqual(220);
      }
    });
  }

  it("moves the centre node towards the middle as far as the frame allows", () => {
    const plain = fitView({ nodes, width: 292, height: 220, labels: all })!;
    const centred = fitView({ nodes, width: 292, height: 220, labels: all, centre })!;
    expect(Math.abs(centred.x - 146)).toBeLessThanOrEqual(Math.abs(plain.x - 146));
    // Shrinking the labels leaves room: the centre lands in the middle.
    const roomy = fitView({ nodes, width: 292, height: 220, labels: none, centre, maxK: 1 })!;
    expect(roomy.x).toBeCloseTo(146);
    expect(roomy.y).toBeCloseTo(110);
  });

  it("does not blow a small graph up past maxK, and gives up on an empty one", () => {
    expect(fitView({ nodes: [node("x", 0, 0), node("y", 10, 0)], width: 800, height: 600, labels: none })!.k).toBe(2);
    expect(fitView({ nodes: [], width: 800, height: 600, labels: none })).toBeNull();
  });

});

describe("placeLabels", () => {
  const measure = { measureText: (t: string) => ({ width: t.length * 7 }) };
  const scene = (nodes: SimNode[], selected: string | null) => ({ nodes, active: null, focus: selected ? new Set(nodes.map((n) => n.id)) : null, selected, matches: new Set<string>(), width: 300 });

  it("always draws the selected node's label and skips labels that would overlap one already placed", () => {
    const nodes = [node("a", 0, 0, "Centre note"), node("b", 4, 0, "Overlapping label"), node("c", 0, 60, "Clear below")];
    const ids = placeLabels(scene(nodes, "a"), 1, measure).map((l) => l.n.id);
    expect(ids).toEqual(["a", "c"]);
    // Zoomed in, the two dots are far enough apart for both labels.
    expect(placeLabels(scene(nodes, "a"), 40, measure).map((l) => l.n.id).sort()).toEqual(["a", "b", "c"]);
  });

  it("cuts a label to the canvas width", () => {
    const [l] = placeLabels({ ...scene([node("a", 0, 0, "A rather long note title that will not fit")], "a"), width: 120 }, 1, measure);
    expect(l!.w).toBeLessThanOrEqual(112);
    expect(l!.text.endsWith("…")).toBe(true);
  });
});
