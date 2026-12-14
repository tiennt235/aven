import { describe, expect, it } from "vitest";
import { closeGroup, findGroup, focusedTab, groupOf, groups, moveTab, normalize, placeChild, rects, single, splitWith, type Layout, type Node, type Placement } from "./tree.js";

/** The tree as text: [a | b] for a row, (a / b) for a column, a group as its tabs joined by commas. */
function shape(n: Node | Layout): string {
  const x = "root" in n ? n.root : n;
  if (x.kind === "group") return x.tabs.join(",");
  return x.dir === "row" ? `[${x.children.map(shape).join(" | ")}]` : `(${x.children.map(shape).join(" / ")})`;
}

const BIG = { w: 1440, h: 900 };

/** Every child's parent, across grow calls (test keys are unique per test). */
const parents = new Map<string, string>();
/** Adds children in order with the parent map, as useLayout does when they appear. */
function grow(l: Layout, add: [child: string, parent: string][], space = BIG): Layout {
  for (const [c, p] of add) {
    parents.set(c, p);
    const keys = [...groups(l).flatMap((g) => g.tabs), c];
    l = normalize(l, keys, { parentOf: (k) => parents.get(k), space });
  }
  return l;
}

describe("placeChild", () => {
  it("opens the first child right of its parent, without focus", () => {
    const l = placeChild(single(["P"]), "P", "C1", [], BIG);
    expect(shape(l)).toBe("[P | C1]");
    expect(l.focused).toBe("g1");
    expect(focusedTab(l)).toBe("P");
    expect(groupOf(l, "C1")!.active).toBe("C1");
  });

  it("stacks later children below the previous one, equal heights", () => {
    const l = grow(single(["P"]), [
      ["C1", "P"],
      ["C2", "P"],
      ["C3", "P"],
    ]);
    expect(shape(l)).toBe("[P | (C1 / C2 / C3)]");
    const col = l.root.kind === "split" ? l.root.children[1]! : null;
    expect(col?.kind === "split" && col.sizes).toEqual([1 / 3, 1 / 3, 1 / 3]);
    expect(focusedTab(l)).toBe("P");
  });

  it("nests: a child of C1 goes right of C1", () => {
    const l = grow(single(["P"]), [
      ["C1", "P"],
      ["C2", "P"],
      ["G1", "C1"],
    ]);
    expect(shape(l)).toBe("[P | ([C1 | G1] / C2)]");
    // A second grandchild stacks below the first, a third child below C2.
    const m = grow(l, [
      ["G2", "C1"],
      ["C3", "P"],
    ]);
    expect(shape(m)).toBe("[P | ([C1 | (G1 / G2)] / C2 / C3)]");
  });

  it("a grandchild before any sibling: the next sibling goes below C1's whole family", () => {
    let l = grow(single(["P"]), [
      ["C1", "P"],
      ["G1", "C1"],
    ]);
    expect(shape(l)).toBe("[P | C1 | G1]");
    l = grow(l, [["C2", "P"]]);
    expect(shape(l)).toBe("[P | ([C1 | G1] / C2)]");
    // The family keeps its ratios; the new column is split evenly.
    const col = l.root.kind === "split" ? l.root.children[1]! : null;
    expect(col?.kind === "split" && col.sizes).toEqual([0.5, 0.5]);
    const fam = col?.kind === "split" ? col.children[0]! : null;
    expect(fam?.kind === "split" && fam.sizes).toEqual([0.5, 0.5]);
    expect(l.root.kind === "split" && l.root.sizes).toEqual([0.5, 0.5]);
    expect(focusedTab(l)).toBe("P");
  });

  it("a grandchild and great-grandchild before C2: C2 goes below the three", () => {
    let l = grow(single(["P"]), [
      ["C1", "P"],
      ["G1", "C1"],
      ["GG1", "G1"],
    ]);
    expect(shape(l)).toBe("[P | C1 | G1 | GG1]");
    l = grow(l, [["C2", "P"]]);
    expect(shape(l)).toBe("[P | ([C1 | G1 | GG1] / C2)]");
    // Deeper: G2 goes below G1's family (G1 and GG1), not below G1 alone.
    let m = grow(single(["P"]), [
      ["C1", "P"],
      ["G1", "C1"],
      ["GG1", "G1"],
    ]);
    m = grow(m, [["G2", "C1"]]);
    expect(shape(m)).toBe("[P | C1 | ([G1 | GG1] / G2)]");
  });

  it("C2 after the user moved G1 away goes below C1 alone", () => {
    let l = grow(single(["P"]), [
      ["C1", "P"],
      ["G1", "C1"],
    ]);
    // G1 dragged into P's group: [P,G1 | C1].
    l = moveTab(l, "G1", groupOf(l, "P")!.id);
    l = { ...l, focused: groupOf(l, "P")!.id };
    expect(shape(l)).toBe("[P,G1 | C1]");
    expect(shape(grow(l, [["C2", "P"]]))).toBe("[P,G1 | (C1 / C2)]");
    // G1 split below P: C1 stands alone in the row.
    let m = grow(single(["P"]), [
      ["C1", "P"],
      ["G1", "C1"],
    ]);
    m = moveTab(m, "G1", groupOf(m, "P")!.id);
    m = splitWith(m, "G1", groupOf(m, "P")!.id, "bottom");
    expect(shape(m)).toBe("[(P / G1) | C1]");
    expect(shape(grow(m, [["C2", "P"]]))).toBe("[(P / G1) | (C1 / C2)]");
  });

  it("works from a parent that is not alone in its group or its split", () => {
    let l = single(["X", "P"]);
    l = splitWith(l, "P", "g1", "right"); // [X | P], P focused
    l = grow(l, [["C1", "P"]]);
    expect(shape(l)).toBe("[X | P | C1]");
    // A parent stacked in a column gets its child to its own right.
    let m = single(["P", "Q"]);
    m = splitWith(m, "Q", "g1", "bottom");
    m = grow(m, [["C1", "P"]]);
    expect(shape(m)).toBe("([P | C1] / Q)");
  });

  it("closed children: places beside what is left, else right of the parent again", () => {
    let l = grow(single(["P"]), [
      ["C1", "P"],
      ["C2", "P"],
      ["C3", "P"],
    ]);
    // C1 closed: the next one goes below C3.
    l = normalize(l, ["P", "C2", "C3"]);
    expect(shape(l)).toBe("[P | (C2 / C3)]");
    let m = placeChild(l, "P", "C4", ["C1", "C2", "C3"], BIG);
    expect(shape(m)).toBe("[P | (C2 / C3 / C4)]");
    // Every child closed: right of P again.
    m = normalize(l, ["P"]);
    expect(shape(m)).toBe("P");
    expect(shape(placeChild(m, "P", "C4", ["C1", "C2", "C3"], BIG))).toBe("[P | C4]");
  });

  it("a child the user moved away is left alone; the next goes below the last one still in the column", () => {
    let l = grow(single(["P"]), [
      ["C1", "P"],
      ["C2", "P"],
      ["C3", "P"],
    ]);
    // C3 dragged into P's group: C4 goes below C2, the last one in the column.
    l = moveTab(l, "C3", groupOf(l, "P")!.id);
    expect(shape(l)).toBe("[P,C3 | (C1 / C2)]");
    expect(shape(placeChild(l, "P", "C4", ["C1", "C2", "C3"], BIG))).toBe("[P,C3 | (C1 / C2 / C4)]");
    // C2 moved to the top of the column: still below the last child in it.
    let m = grow(single(["P"]), [
      ["C1", "P"],
      ["C2", "P"],
    ]);
    m = splitWith(m, "C2", groupOf(m, "C1")!.id, "top");
    expect(shape(m)).toBe("[P | (C2 / C1)]");
    expect(shape(placeChild(m, "P", "C3", ["C1", "C2"], BIG))).toBe("[P | (C2 / C1 / C3)]");
  });

  it("children moved elsewhere: the column of the first surviving child", () => {
    let l = grow(single(["P"]), [["C1", "P"]]);
    // The user put C1 left of P: [C1 | P]; C2 stacks below C1 there.
    l = closeGroup(l, groupOf(l, "C1")!.id);
    l = splitWith(l, "C1", groupOf(l, "P")!.id, "left");
    l = { ...l, focused: groupOf(l, "P")!.id };
    expect(shape(l)).toBe("[C1 | P]");
    expect(shape(placeChild(l, "P", "C2", ["C1"], BIG))).toBe("[(C1 / C2) | P]");
    // Below P instead: [P / C1]; C2 goes below C1 in that column.
    let m = grow(single(["P"]), [["C1", "P"]]);
    m = closeGroup(m, groupOf(m, "C1")!.id);
    m = splitWith(m, "C1", groupOf(m, "P")!.id, "bottom");
    expect(shape(m)).toBe("(P / C1)");
    expect(shape(placeChild(m, "P", "C2", ["C1"], BIG))).toBe("(P / C1 / C2)");
  });

  it("no room for a group: a tab in the nearest child's group, else the parent's", () => {
    // 300px wide: a split would leave 150px groups.
    const narrowSpace = { w: 300, h: 900 };
    const l = placeChild(single(["P"]), "P", "C1", [], narrowSpace);
    expect(shape(l)).toBe("P,C1");
    expect(focusedTab(l)).toBe("P"); // the parent stays in front
    // 250px tall: a third stacked group would be 83px.
    let m = grow(single(["P"]), [
      ["C1", "P"],
      ["C2", "P"],
    ]);
    m = placeChild(m, "P", "C3", ["C1", "C2"], { w: 1440, h: 250 });
    expect(shape(m)).toBe("[P | (C1 / C2,C3)]");
    expect(groupOf(m, "C3")!.active).toBe("C3"); // in front of an unfocused child group
    expect(m.focused).toBe("g1");
    // A sizes check never refuses a split that keeps every group above the minimum.
    const r = rects(grow(single(["P"]), [["C1", "P"]], { w: 320, h: 96 }));
    expect([...r.values()].every((x) => x.w * 320 >= 160)).toBe(true);
  });

  it("does nothing for a child already placed or a parent not in the layout", () => {
    const l = grow(single(["P"]), [["C1", "P"]]);
    expect(placeChild(l, "P", "C1", [], BIG)).toBe(l);
    expect(placeChild(l, "nope", "C2", [], BIG)).toBe(l);
  });
});

describe("normalize with placement", () => {
  const parentsHere = new Map([
    ["C1", "P"],
    ["C2", "P"],
    ["G1", "C1"],
  ]);
  const place: Placement = { parentOf: (k) => parentsHere.get(k), space: BIG };

  it("a fresh device places every child, parents first", () => {
    const l = normalize(single(), ["P", "C1", "C2", "G1", "plain"], place);
    expect(shape(l)).toBe("[P,plain | ([C1 | G1] / C2)]");
    expect(focusedTab(l)).toBe("plain");
  });

  it("a fresh device: a parent newer than its children (a resumed agent) still goes first, as live", () => {
    // Creation order puts the children first; each still lands where placeChild put it when it opened.
    const live = grow(single(["P"]), [
      ["C1", "P"],
      ["G1", "C1"],
      ["C2", "P"],
    ]);
    const fresh = normalize(single(), ["C1", "G1", "C2", "plain", "P"], place);
    expect(shape(fresh)).toBe("[P,plain | ([C1 | G1] / C2)]");
    expect(shape(fresh).replace(",plain", "")).toBe(shape(live));
  });

  it("a fresh device with no room: the children are tabs, as live", () => {
    const fresh = normalize(single(), ["C1", "C2", "P"], { ...place, space: { w: 300, h: 900 } });
    expect(shape(fresh)).toBe("P,C1,C2");
  });

  it("a parent loop never hangs or drops a tab", () => {
    const loop = new Map([
      ["A", "B"],
      ["B", "A"],
    ]);
    const l = normalize(single(), ["A", "B"], { parentOf: (k) => loop.get(k), space: BIG });
    expect(groups(l).flatMap((g) => g.tabs).sort()).toEqual(["A", "B"]);
  });

  it("a session with a place in the saved layout keeps it", () => {
    const saved = single(["P", "C1"]);
    const l = normalize(saved, ["P", "C1", "C2"], place);
    expect(shape(l)).toBe("[P,C1 | C2]");
  });

  it("tabs without a parent open in the focused group, as before", () => {
    let l = grow(single(["P"]), [["C1", "P"]]);
    l = normalize(l, ["P", "C1", "x"], place);
    expect(shape(l)).toBe("[P,x | C1]");
    expect(findGroup(l, l.focused)!.tabs).toContain("x");
  });

  it("is idempotent", () => {
    const l = normalize(single(), ["P", "C1", "C2", "G1"], place);
    expect(normalize(l, ["P", "C1", "C2", "G1"], place)).toEqual(l);
  });

  it("a parent that is gone: the child opens as a plain tab", () => {
    const l = normalize(single(["x"]), ["x", "C1"], place);
    expect(shape(l)).toBe("x,C1");
  });
});

// Hiding a tab drops it from the live tabs (normalize forgets its place); showing it again places it like a fresh spawn.
describe("hidden tabs shown again", () => {
  const parentsHere = new Map([
    ["C1", "P"],
    ["C2", "P"],
    ["C3", "P"],
  ]);
  const place: Placement = { parentOf: (k) => parentsHere.get(k), space: BIG };
  const spawned = () => normalize(single(["P"]), ["P", "C1", "C2", "C3"], place);

  it("Show all: every child back beside its parent in spawn order, same ratios as a fresh spawn", () => {
    const fresh = spawned();
    const hidden = normalize(fresh, ["P"], place);
    expect(shape(hidden)).toBe("P");
    const back = normalize(hidden, ["P", "C1", "C2", "C3"], place);
    expect(shape(back)).toBe("[P | (C1 / C2 / C3)]");
    expect(back.root.kind === "split" && back.root.sizes).toEqual(fresh.root.kind === "split" && fresh.root.sizes);
    expect(focusedTab(back)).toBe("P");
  });

  it("Show one: right of the parent when no sibling is shown, else below the last one shown", () => {
    let l = normalize(spawned(), ["P"], place);
    l = normalize(l, ["P", "C2"], place);
    expect(shape(l)).toBe("[P | C2]");
    l = normalize(l, ["P", "C1", "C2"], place);
    expect(shape(l)).toBe("[P | (C2 / C1)]");
  });

  it("a parent hidden too comes back first, its children beside it", () => {
    const back = normalize(single(["x"]), ["x", "P", "C1", "C2"], place);
    expect(shape(back)).toBe("[x,P | (C1 / C2)]");
  });

  it("a parent not shown: the focused group", () => {
    const l = normalize(single(["x"]), ["x", "C1", "C2"], place);
    expect(shape(l)).toBe("x,C1,C2");
  });

  it("under the 160x96 minimum: tabs in one group, as at spawn", () => {
    const tight: Placement = { ...place, space: { w: 400, h: 150 } };
    const l = normalize(single(["P"]), ["P", "C1", "C2", "C3"], tight);
    expect(shape(l)).toBe("[P | C1,C2,C3]");
  });
});

// Workers a coordinator started in its own worktree (`--worktree current`) carry its session as their parent, like
// `aven terminal open`; workers in other worktrees never reach this layout.
describe("workers in the coordinator's worktree", () => {
  const coordinator = "s:coord";
  const fromHere = new Map([
    ["s:dev", coordinator], // `aven terminal open` here
    ["s:w-logo", coordinator], // worker started with --worktree current
    ["s:w-quiet", coordinator], // another
  ]);
  const here: Placement = { parentOf: (k) => fromHere.get(k), space: BIG };

  it("opens like any child: right of the coordinator, then stacked below", () => {
    let l = normalize(single([coordinator, "s:shell"]), [coordinator, "s:shell", "s:w-logo"], here);
    expect(shape(l)).toBe("[s:coord,s:shell | s:w-logo]");
    expect(focusedTab(l)).toBe("s:shell");
    l = normalize(l, [coordinator, "s:shell", "s:w-logo", "s:dev", "s:w-quiet"], here);
    expect(shape(l)).toBe("[s:coord,s:shell | (s:w-logo / s:dev / s:w-quiet)]");
  });

  it("keeps its place across a reload and goes when its session does", () => {
    const l = normalize(single([coordinator]), [coordinator, "s:w-logo", "s:w-quiet"], here);
    // Stored and read back (useLayout keeps JSON per device): unchanged while the workers' sessions are listed.
    const back = JSON.parse(JSON.stringify(l)) as Layout;
    expect(shape(normalize(back, [coordinator, "s:w-logo", "s:w-quiet"], here))).toBe("[s:coord | (s:w-logo / s:w-quiet)]");
    // w-logo's session gone: its group goes.
    expect(shape(normalize(back, [coordinator, "s:w-quiet"], here))).toBe("[s:coord | s:w-quiet]");
  });

  it("under the 160x96 minimum: a tab in the coordinator's group", () => {
    const l = normalize(single([coordinator]), [coordinator, "s:w-logo"], { ...here, space: { w: 300, h: 900 } });
    expect(shape(l)).toBe("s:coord,s:w-logo");
    expect(focusedTab(l)).toBe(coordinator);
  });
});
