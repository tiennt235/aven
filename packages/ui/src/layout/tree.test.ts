import { describe, expect, it } from "vitest";
import {
  activate,
  canMoveToward,
  closeGroup,
  dropZone,
  equalize,
  findSplit,
  focusedTab,
  groupOf,
  groups,
  insertIndex,
  moveTab,
  moveToward,
  neighbor,
  normalize,
  parseLayout,
  rects,
  resize,
  sameLayout,
  single,
  splitWith,
  type Layout,
  type Split,
} from "./tree.js";

const ids = (l: Layout) => groups(l).map((g) => g.tabs);
/** a | b, then c under b: [a] | ([b] / [c]). */
function nested(): Layout {
  let l = single(["a", "b", "c"]);
  l = splitWith(l, "b", "g1", "right");
  l = splitWith(l, "c", groupOf(l, "b")!.id, "bottom");
  return l;
}

describe("layout tree", () => {
  it("starts as one group with the last tab in front", () => {
    const l = single(["a", "b"]);
    expect(l.root).toEqual({ kind: "group", id: "g1", tabs: ["a", "b"], active: "b" });
    expect(focusedTab(l)).toBe("b");
  });

  it("splits a tab to each side of its own group", () => {
    const r = splitWith(single(["a", "b"]), "b", "g1", "right");
    expect(r.root).toMatchObject({ kind: "split", dir: "row", sizes: [0.5, 0.5] });
    expect(ids(r)).toEqual([["a"], ["b"]]);
    expect(focusedTab(r)).toBe("b");
    expect(groupOf(r, "b")!.id).toBe(r.focused);

    const l = splitWith(single(["a", "b"]), "b", "g1", "left");
    expect(ids(l)).toEqual([["b"], ["a"]]);
    const t = splitWith(single(["a", "b"]), "b", "g1", "top");
    expect(t.root).toMatchObject({ dir: "column" });
    expect(ids(t)).toEqual([["b"], ["a"]]);
    const b = splitWith(single(["a", "b"]), "b", "g1", "bottom");
    expect(ids(b)).toEqual([["a"], ["b"]]);
  });

  it("does not split a group by its only tab", () => {
    const l = single(["a"]);
    expect(splitWith(l, "a", "g1", "right")).toBe(l);
  });

  it("adds a sibling inside a split of the same direction, halving the target", () => {
    let l = splitWith(single(["a", "b", "c"]), "c", "g1", "right");
    l = splitWith(l, "b", "g1", "right");
    const root = l.root as Split;
    expect(root.children).toHaveLength(3);
    expect(root.sizes).toEqual([0.25, 0.25, 0.5]);
    expect(ids(l)).toEqual([["a"], ["b"], ["c"]]);
  });

  it("nests to any depth and keeps the tree when splitting across", () => {
    const l = nested();
    expect(ids(l)).toEqual([["a"], ["b"], ["c"]]);
    const root = l.root as Split;
    expect(root.dir).toBe("row");
    expect(root.children[1]).toMatchObject({ kind: "split", dir: "column" });
    // Three deep: d joins c's group, then splits to c's right.
    let d = normalize(l, ["a", "b", "c", "d"]);
    d = moveTab(d, "d", groupOf(d, "c")!.id);
    d = splitWith(d, "d", groupOf(d, "c")!.id, "right");
    const inner = ((d.root as Split).children[1] as Split).children[1] as Split;
    expect(inner).toMatchObject({ kind: "split", dir: "row" });
    expect(ids(d)).toEqual([["a"], ["b"], ["c"], ["d"]]);
  });

  it("moves a tab into another group at an index, removing the emptied group and collapsing its split", () => {
    let l = splitWith(single(["a", "b", "c"]), "c", "g1", "right");
    l = moveTab(l, "a", groupOf(l, "c")!.id, 0);
    expect(ids(l)).toEqual([["b"], ["a", "c"]]);
    expect(focusedTab(l)).toBe("a");
    l = moveTab(l, "b", groupOf(l, "c")!.id, 1);
    expect(l.root.kind).toBe("group");
    expect(ids(l)).toEqual([["a", "b", "c"]]);
  });

  it("reorders within a group", () => {
    const l = single(["a", "b", "c"]);
    expect(ids(moveTab(l, "a", "g1", 3))).toEqual([["b", "c", "a"]]);
    expect(ids(moveTab(l, "c", "g1", 0))).toEqual([["c", "a", "b"]]);
    expect(ids(moveTab(l, "a", "g1", 2))).toEqual([["b", "a", "c"]]);
  });

  it("flattens a split that ends up inside a parent of the same direction", () => {
    // [a] | ([b] / [c]); moving b away leaves c alone in the column, which collapses into the row.
    const l = moveTab(nested(), "b", "g1");
    expect(l.root).toMatchObject({ kind: "split", dir: "row" });
    expect((l.root as Split).children.every((c) => c.kind === "group")).toBe(true);
    expect(ids(l)).toEqual([["a", "b"], ["c"]]);
  });

  it("normalizes: drops gone tabs, keeps a neighbour in front, adds new tabs to the focused group", () => {
    let l = single(["a", "b", "c"]);
    l = activate(l, "b");
    const n = normalize(l, ["a", "c", "d"]);
    expect(ids(n)).toEqual([["a", "c", "d"]]);
    expect(focusedTab(n)).toBe("c");
    expect(sameLayout(normalize(n, ["a", "c", "d"]), n)).toBe(true);
  });

  it("normalizes: an emptied group goes and focus moves to the nearest group", () => {
    const l = nested();
    expect(focusedTab(l)).toBe("c");
    const n = normalize(l, ["a", "b"]);
    expect(ids(n)).toEqual([["a"], ["b"]]);
    expect(focusedTab(n)).toBe("b");
    const none = normalize(l, []);
    expect(none.root).toMatchObject({ kind: "group", tabs: [], active: null });
    expect(groups(none)).toHaveLength(1);
  });

  it("normalizes: a key in two groups stays in the first", () => {
    const l: Layout = {
      root: { kind: "split", id: "n1", dir: "row", sizes: [0.5, 0.5], children: [{ kind: "group", id: "g1", tabs: ["a"], active: "a" }, { kind: "group", id: "g2", tabs: ["a", "b"], active: "a" }] },
      focused: "g2",
    };
    const n = normalize(l, ["a", "b"]);
    expect(ids(n)).toEqual([["a"], ["b"]]);
    expect(groupOf(n, "b")!.active).toBe("b");
  });

  it("activates a tab and focuses its group", () => {
    const l = activate(nested(), "a");
    expect(focusedTab(l)).toBe("a");
    expect(l.focused).toBe("g1");
  });

  it("finds neighbours by geometry", () => {
    const l = nested();
    const [a, b, c] = groups(l).map((g) => g.id);
    expect(neighbor(l, a!, "right")!.id).toBe(b);
    expect(neighbor(l, b!, "down")!.id).toBe(c);
    expect(neighbor(l, c!, "up")!.id).toBe(b);
    expect(neighbor(l, c!, "left")!.id).toBe(a);
    expect(neighbor(l, a!, "left")).toBeUndefined();
    expect(neighbor(l, a!, "up")).toBeUndefined();
    const r = rects(l);
    expect(r.get(c!)).toEqual({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
  });

  it("moves toward a direction: into the neighbour, or a new group when there is none", () => {
    const l = nested();
    expect(ids(moveToward(l, "a", "right"))).toEqual([["b", "a"], ["c"]]);
    const two = single(["a", "b"]);
    expect(ids(moveToward(two, "b", "down"))).toEqual([["a"], ["b"]]);
    expect(canMoveToward(single(["a"]), "a", "left")).toBe(false);
    expect(canMoveToward(l, "a", "right")).toBe(true);
    expect(canMoveToward(l, "a", "left")).toBe(false);
  });

  it("closes a group by merging its tabs into the group beside it", () => {
    const l = nested();
    const c = closeGroup(l, groupOf(l, "c")!.id);
    expect(ids(c)).toEqual([["a"], ["b", "c"]]);
    expect(focusedTab(c)).toBe("c");
    const a = closeGroup(l, "g1");
    expect(ids(a)).toEqual([["b", "a"], ["c"]]);
    const one = single(["a"]);
    expect(closeGroup(one, "g1")).toBe(one);
  });

  it("resizes with a minimum, and equalizes", () => {
    const l = splitWith(single(["a", "b"]), "b", "g1", "right");
    const id = l.root.id;
    expect((resize(l, id, 0, 0.2).root as Split).sizes).toEqual([0.7, 0.30000000000000004]);
    expect((resize(l, id, 0, 0.9, 0.15).root as Split).sizes[0]).toBeCloseTo(0.85);
    expect((resize(l, id, 0, -0.9, 0.15).root as Split).sizes[0]).toBeCloseTo(0.15);
    expect((equalize(resize(l, id, 0, 0.2), id).root as Split).sizes).toEqual([0.5, 0.5]);
    expect(findSplit(l, id)).toBe(l.root);
  });

  it("picks the drop zone from the pointer: outer quarter edges, else the centre", () => {
    const r = { left: 0, top: 0, width: 400, height: 200 };
    expect(dropZone(r, 200, 100)).toBe("center");
    expect(dropZone(r, 20, 100)).toBe("left");
    expect(dropZone(r, 390, 100)).toBe("right");
    expect(dropZone(r, 200, 10)).toBe("top");
    expect(dropZone(r, 200, 190)).toBe("bottom");
    // A corner goes to the nearer edge, by fraction.
    expect(dropZone(r, 10, 40)).toBe("left");
    expect(dropZone(r, 60, 5)).toBe("top");
  });

  it("finds the insertion index in a strip", () => {
    expect(insertIndex([50, 150, 250], 10)).toBe(0);
    expect(insertIndex([50, 150, 250], 100)).toBe(1);
    expect(insertIndex([50, 150, 250], 300)).toBe(3);
  });

  it("parses stored layouts and refuses broken ones", () => {
    const l = nested();
    expect(parseLayout(JSON.parse(JSON.stringify(l)))).toEqual(l);
    expect(parseLayout(null)).toBeNull();
    expect(parseLayout({ root: { kind: "group", id: "g1", tabs: [1] , active: null }, focused: "g1" })).toBeNull();
    expect(parseLayout({ root: { kind: "split", id: "n1", dir: "diag", children: [], sizes: [] }, focused: "g1" })).toBeNull();
    // Duplicate ids are refused.
    expect(parseLayout({ root: { kind: "split", id: "g1", dir: "row", sizes: [0.5, 0.5], children: [{ kind: "group", id: "g1", tabs: ["a"], active: "a" }, { kind: "group", id: "g2", tabs: ["b"], active: "b" }] }, focused: "g1" })).toBeNull();
    // An empty stored group collapses away.
    const p = parseLayout({ root: { kind: "split", id: "n1", dir: "row", sizes: [0.5, 0.5], children: [{ kind: "group", id: "g1", tabs: [], active: null }, { kind: "group", id: "g2", tabs: ["b"], active: "x" }] }, focused: "g1" })!;
    expect(p.root).toEqual({ kind: "group", id: "g2", tabs: ["b"], active: "b" });
    expect(p.focused).toBe("g2");
  });
});
