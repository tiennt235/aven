import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, DispatchStatus } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";
import { carried, moveId, moveWorktree, projectDrop, stepId, stepWorktree, worktreeDrop } from "./sidebarOrder.js";
import type { TreeEntry } from "./orchestration/nesting.js";
import { LONG_PRESS_MS } from "./treeDrag.js";

/** A flat tree entry: id, its ancestors nearest first. */
const entry = (id: string, ...ancestors: string[]) => ({ worktree: { id }, depth: ancestors.length, ancestors, children: 0 }) as unknown as TreeEntry;

describe("sidebar order moves", () => {
  it("moves an id before or after another, and refuses a move that changes nothing", () => {
    expect(moveId(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(moveId(["a", "b", "c"], "a", "c", "after")).toEqual(["b", "c", "a"]);
    expect(moveId(["a", "b", "c"], "a", "b", "before")).toBeNull();
    expect(moveId(["a", "b"], "a", "x", "after")).toBeNull();
    expect(stepId(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(stepId(["a", "b", "c"], "a", -1)).toBeNull();
    expect(stepId(["a", "b", "c"], "c", 1)).toBeNull();
  });

  it("moves a worktree among its siblings only, carrying its workers' worktrees", () => {
    // main, coord (with workers w1, w2; w1 with its own worker w1a), solo.
    const tree = [entry("main"), entry("coord"), entry("w1", "coord"), entry("w1a", "w1", "coord"), entry("w2", "coord"), entry("solo")];
    expect(moveWorktree(tree, "coord", "main", "before")).toEqual(["coord", "w1", "w1a", "w2", "main", "solo"]);
    expect(moveWorktree(tree, "w2", "w1", "before")).toEqual(["main", "coord", "w2", "w1", "w1a", "solo"]);
    // Not siblings: a worker's worktree cannot leave its coordinator, nor a top-level one join it.
    expect(moveWorktree(tree, "w2", "main", "before")).toBeNull();
    expect(moveWorktree(tree, "solo", "w1", "after")).toBeNull();
    expect(stepWorktree(tree, "solo", -1)).toEqual(["main", "solo", "coord", "w1", "w1a", "w2"]);
    expect(stepWorktree(tree, "w1", -1)).toBeNull();
    expect([...carried(tree, "w1")]).toEqual(["w1", "w1a"]);
  });

  it("resolves a drop on a nested row to after its top-level sibling's block", () => {
    const tree = [entry("main"), entry("coord"), entry("w1", "coord"), entry("solo")];
    expect(worktreeDrop(tree, "main", "w1", true)).toEqual({ order: ["coord", "w1", "main", "solo"], line: "w1", edge: "after" });
    // solo already sits right after coord's block.
    expect(worktreeDrop(tree, "solo", "w1", true)).toBeNull();
    expect(worktreeDrop(tree, "main", "solo", false)).toEqual({ order: ["coord", "w1", "solo", "main"], line: "solo", edge: "after" });
    expect(worktreeDrop(tree, "solo", "main", true)).toEqual({ order: ["solo", "main", "coord", "w1"], line: "main", edge: "before" });
    // Onto itself, or a row of another level: no drop.
    expect(worktreeDrop(tree, "solo", "solo", true)).toBeNull();
    expect(worktreeDrop(tree, "w1", "main", true)).toBeNull();
    expect(worktreeDrop(tree, "solo", "elsewhere", true)).toBeNull();
    expect(projectDrop(["a", "b"], "b", "a", true)).toEqual({ order: ["b", "a"], line: "a", edge: "before" });
    expect(projectDrop(["a", "b"], "b", "a", false)).toBeNull();
  });
});

// --- In the sidebar ---

const ROW = 26;
const TREE_ROWS = ".nav-row.project, .nav-row.worktree";

/** jsdom has no layout: tree rows are ROW tall, one under another; a project's item spans its rows. */
function layOut() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const tree = this.closest(".tree:not(.nested)");
    if (!tree || !this.matches("li[data-project], li[data-wt], .nav-row")) return new DOMRect(0, 0, 0, 0);
    const rows = [...tree.querySelectorAll(TREE_ROWS)];
    const own = this.matches(".nav-row") ? [this] : [...this.querySelectorAll(TREE_ROWS)];
    const first = rows.indexOf(own[0]!);
    return new DOMRect(0, first * ROW, 220, own.length * ROW);
  });
}

function seeded() {
  const d = new FakeDaemon();
  const at = (n: number) => BigInt(1_700_000_000_000 + n * 1000);
  const alpha = d.addProject({ path: "/home/dev/src/alpha", createdAtUnixMs: at(0) });
  const beta = d.addProject({ path: "/home/dev/src/beta", createdAtUnixMs: at(1) });
  const gamma = d.addProject({ path: "/home/dev/src/gamma", createdAtUnixMs: at(2) });
  const wt = (projectId: string, name: string, n: number) => d.addWorktree({ projectId, path: `/home/dev/aven/workspaces/${name}`, branch: name, createdAtUnixMs: at(n) });
  const one = wt(alpha.id, "one", 10);
  const two = wt(alpha.id, "two", 11);
  const three = wt(alpha.id, "three", 12);
  const other = wt(beta.id, "other", 13);
  return { d, alpha, beta, gamma, one, two, three, other };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  return render(<App connection={conn} />);
}

const projectNames = () => [...sidebar().querySelectorAll(".tree:not(.nested) > li > .project-row .nav-row.project .grow")].map((e) => e.textContent);
const worktreeNames = (project: string) => {
  const li = [...sidebar().querySelectorAll<HTMLElement>("li[data-project]")].find((l) => l.querySelector(".nav-row.project .grow")?.textContent === project)!;
  return [...li.querySelectorAll(".nav-row.worktree .grow")].map((e) => e.textContent);
};
const projectRow = async (name: string) => (await within(sidebar()).findByText(name, { selector: ".nav-row.project span" })).closest("button")!;
const worktreeRow = async (name: string) => (await within(sidebar()).findByText(name, { selector: ".nav-row.worktree span" })).closest("button")!;
const top = (el: HTMLElement) => el.getBoundingClientRect().top;

/** Presses on from, drags to y (a client y in the laid-out tree), and returns before releasing. */
function dragTo(from: HTMLElement, y: number) {
  const y0 = top(from) + 5;
  fireEvent.pointerDown(from, { button: 0, pointerId: 1, clientX: 20, clientY: y0, pointerType: "mouse" });
  fireEvent.pointerMove(window, { pointerId: 1, clientX: 20, clientY: y0 + 10 });
  fireEvent.pointerMove(window, { pointerId: 1, clientX: 20, clientY: y });
}
function release(from: HTMLElement, y: number) {
  fireEvent.pointerUp(window, { pointerId: 1, clientX: 20, clientY: y });
  // The browser's click after the release: it must not toggle or open the row.
  fireEvent.click(from);
}

describe("Reordering the sidebar tree", () => {
  beforeEach(() => layOut());
  afterEach(() => vi.restoreAllMocks());

  it("drags a project to a new place among projects, with a drop line, and the order survives a reload", async () => {
    const { d, gamma, alpha, beta } = seeded();
    const view = start(d);
    const g = await projectRow("gamma");
    expect(projectNames()).toEqual(["alpha", "beta", "gamma"]);

    // Upper half of alpha's item: before alpha.
    const a = await projectRow("alpha");
    dragTo(g, top(a) + 4);
    expect(g.closest("li")!.classList.contains("dragging")).toBe(true);
    expect(a.closest("li")!.classList.contains("drop-before")).toBe(true);
    expect(document.querySelector(".tree-ghost")?.textContent).toBe("gamma");
    release(g, top(a) + 4);

    await waitFor(() => expect(projectNames()).toEqual(["gamma", "alpha", "beta"]));
    expect(d.callsOf("reorderProjects")).toEqual([expect.objectContaining({ projectIds: [gamma.id, alpha.id, beta.id] })]);
    expect(document.querySelector(".drop-before, .drop-after, .dragging, .tree-ghost")).toBeNull();
    // The release was not a click: gamma stays open.
    expect(g.getAttribute("aria-expanded")).toBe("true");

    // Reload: a new window on the same daemon draws the same order.
    view.unmount();
    cleanup();
    start(d);
    await projectRow("gamma");
    await waitFor(() => expect(projectNames()).toEqual(["gamma", "alpha", "beta"]));
    // A project added later goes to the end.
    d.addProject({ path: "/home/dev/src/aardvark" });
    await waitFor(() => expect(projectNames()).toEqual(["gamma", "alpha", "beta", "aardvark"]));
  });

  it("drags a worktree among its project's worktrees", async () => {
    const { d, alpha, one, two, three } = seeded();
    start(d);
    const t = await worktreeRow("three");
    const o = await worktreeRow("one");
    const main = [...d.worktrees.values()].find((w) => w.projectId === alpha.id && w.isMain)!;
    expect(worktreeNames("alpha")).toEqual(["main", "one", "two", "three"]);

    dragTo(t, top(o) + 3);
    expect(o.closest("li")!.classList.contains("drop-before")).toBe(true);
    release(t, top(o) + 3);

    await waitFor(() => expect(worktreeNames("alpha")).toEqual(["main", "three", "one", "two"]));
    expect(d.callsOf("reorderWorktrees")).toEqual([expect.objectContaining({ projectId: alpha.id, worktreeIds: [main.id, three.id, one.id, two.id] })]);
    // The release did not open the worktree.
    expect(screen.queryByRole("heading", { name: "three" })).toBeNull();
  });

  it("cannot drop a worktree into another project", async () => {
    const { d } = seeded();
    start(d);
    const t = await worktreeRow("three");
    const other = await worktreeRow("other");
    dragTo(t, top(other) + 3);
    expect(document.querySelector(".drop-before, .drop-after")).toBeNull();
    release(t, top(other) + 3);
    // Over a project row: no drop either.
    const b = await projectRow("beta");
    dragTo(t, top(b) + 3);
    expect(document.querySelector(".drop-before, .drop-after")).toBeNull();
    release(t, top(b) + 3);
    expect(d.callsOf("reorderWorktrees")).toEqual([]);
    expect(worktreeNames("alpha")).toEqual(["main", "one", "two", "three"]);
    expect(worktreeNames("beta")).toEqual(["main", "other"]);
  });

  it("on touch, a long press starts the drag; moving sooner scrolls instead", async () => {
    const { d, gamma, alpha, beta } = seeded();
    start(d);
    const g = await projectRow("gamma");
    const a = await projectRow("alpha");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const touch = { pointerId: 7, clientX: 20, pointerType: "touch" };
      // A swipe: no drag.
      fireEvent.pointerDown(g, { ...touch, clientY: top(g) + 5 });
      fireEvent.pointerMove(window, { ...touch, clientY: top(g) - 20 });
      act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 50));
      expect(document.querySelector(".dragging")).toBeNull();
      fireEvent.pointerUp(window, { ...touch, clientY: top(g) - 20 });

      // A hold, then a move.
      fireEvent.pointerDown(g, { ...touch, clientY: top(g) + 5 });
      act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 50));
      expect(g.closest("li")!.classList.contains("dragging")).toBe(true);
      fireEvent.pointerMove(window, { ...touch, clientY: top(a) + 4 });
      expect(a.closest("li")!.classList.contains("drop-before")).toBe(true);
      fireEvent.pointerUp(window, { ...touch, clientY: top(a) + 4 });
      act(() => vi.runOnlyPendingTimers());
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(projectNames()).toEqual(["gamma", "alpha", "beta"]));
    expect(d.callsOf("reorderProjects")).toEqual([expect.objectContaining({ projectIds: [gamma.id, alpha.id, beta.id] })]);
  });

  it("Escape cancels a drag", async () => {
    const { d } = seeded();
    start(d);
    const g = await projectRow("gamma");
    const a = await projectRow("alpha");
    dragTo(g, top(a) + 4);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".drop-before, .dragging, .tree-ghost")).toBeNull();
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 20, clientY: top(a) + 4 });
    expect(d.callsOf("reorderProjects")).toEqual([]);
    expect(projectNames()).toEqual(["alpha", "beta", "gamma"]);
  });

  it("moves rows with Alt+Shift+Up/Down and with Move up / Move down in the row menus", async () => {
    const { d, alpha } = seeded();
    start(d);
    const a = await projectRow("alpha");
    a.focus();
    fireEvent.keyDown(a, { key: "ArrowDown", altKey: true, shiftKey: true });
    await waitFor(() => expect(projectNames()).toEqual(["beta", "alpha", "gamma"]));
    expect(document.activeElement).toBe(a);
    expect(within(sidebar()).getByRole("status").textContent).toBe("Moved alpha to position 2 of 3.");

    fireEvent.contextMenu(await projectRow("beta"));
    let menu = screen.getByRole("menu", { name: "Project beta" });
    expect(within(menu).getByRole("menuitem", { name: "Move up" })).toHaveProperty("disabled", true);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Move down" }));
    await waitFor(() => expect(projectNames()).toEqual(["alpha", "beta", "gamma"]));

    fireEvent.contextMenu(await worktreeRow("two"));
    menu = screen.getByRole("menu", { name: "Worktree two" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Move up" }));
    await waitFor(() => expect(worktreeNames("alpha")).toEqual(["main", "two", "one", "three"]));
    expect(d.callsOf("reorderWorktrees").at(-1)).toMatchObject({ projectId: alpha.id });

    const three = await worktreeRow("three");
    fireEvent.contextMenu(three);
    expect(within(screen.getByRole("menu", { name: "Worktree three" })).getByRole("menuitem", { name: "Move down" })).toHaveProperty("disabled", true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    three.focus();
    fireEvent.keyDown(three, { key: "ArrowUp", altKey: true, shiftKey: true });
    await waitFor(() => expect(worktreeNames("alpha")).toEqual(["main", "two", "three", "one"]));
  });

  it("a worker's worktree moves only under its coordinator's, and its coordinator's carries it", async () => {
    const { d, alpha, one, two } = seeded();
    const coord = d.addAgent({ worktreeId: one.id, kind: "claude-code", status: AgentStatus.WORKING });
    const worker = d.addAgent({ worktreeId: two.id, kind: "claude-code", status: AgentStatus.WORKING, parentAgentId: coord.id });
    d.addDispatch({ coordinatorAgentId: coord.id, coordinatorSessionId: coord.sessionId, workerAgentId: worker.id, worktreeId: two.id, taskTitle: "Sub task", status: DispatchStatus.RUNNING });
    start(d);
    await waitFor(() => expect(worktreeNames("alpha")).toEqual(["main", "one", "two", "three"]));
    expect((await worktreeRow("two")).classList.contains("worker-wt")).toBe(true);

    // The worker's only sibling is none: both moves are off.
    fireEvent.contextMenu(await worktreeRow("two"));
    const menu = screen.getByRole("menu", { name: "Worktree two" });
    expect(within(menu).getByRole("menuitem", { name: "Move up" })).toHaveProperty("disabled", true);
    expect(within(menu).getByRole("menuitem", { name: "Move down" })).toHaveProperty("disabled", true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    // Dragging the coordinator's worktree below three: the worker's comes along, still under it.
    const o = await worktreeRow("one");
    const t = await worktreeRow("three");
    dragTo(o, top(t) + 20);
    expect(t.closest("li")!.classList.contains("drop-after")).toBe(true);
    expect((await worktreeRow("two")).closest("li")!.classList.contains("dragging")).toBe(true);
    release(o, top(t) + 20);
    await waitFor(() => expect(worktreeNames("alpha")).toEqual(["main", "three", "one", "two"]));
    const ids = (d.callsOf("reorderWorktrees")[0] as { worktreeIds: string[] }).worktreeIds;
    expect(ids.slice(-2)).toEqual([one.id, two.id]);
    expect(alpha.id).toBeTruthy();
  });
});
