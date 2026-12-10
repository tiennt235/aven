import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "./App.js";
import { groupShortcut } from "./layout/keys.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";

function seeded() {
  const d = new FakeDaemon();
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const one = d.addSession({ worktreeId: wt.id, title: "one" });
  const two = d.addSession({ worktreeId: wt.id, title: "two" });
  const three = d.addSession({ worktreeId: wt.id, title: "three" });
  return { d, wt, one, two, three };
}

async function openWorktree(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  const r = render(<App connection={conn} />);
  fireEvent.click(await within(sidebar()).findByText("fix-login"));
  await screen.findByRole("tab", { name: /three/ });
  return r;
}

const strips = () => screen.getAllByRole("tablist", { name: /^Terminals/ });
const tabNames = () => strips().map((s) => within(s).queryAllByRole("tab").map((t) => t.textContent));
const tab = (name: RegExp) => screen.getByRole("tab", { name });
const attaches = (d: FakeDaemon) => d.callsOf("attachSession").length;

function menuOn(name: RegExp) {
  fireEvent.contextMenu(tab(name).closest(".tab")!, { clientX: 40, clientY: 40 });
  return screen.getByRole("menu", { name: /tab$/ });
}

/** Lays out each group's strip and body at fixed rectangles (jsdom has no layout). */
function placeGroups(rects: Record<string, { strip: DOMRect; body: DOMRect }>) {
  for (const el of document.querySelectorAll<HTMLElement>("[data-group]")) {
    const r = rects[el.dataset.group!];
    if (!r) continue;
    el.querySelector<HTMLElement>("[data-role=bar]")!.getBoundingClientRect = () => r.strip;
    el.querySelector<HTMLElement>("[data-role=body]")!.getBoundingClientRect = () => r.body;
    el.querySelectorAll<HTMLElement>("[data-tab]").forEach((t, i) => {
      t.getBoundingClientRect = () => new DOMRect(r.strip.left + 8 + i * 100, r.strip.top, 100, 32);
    });
  }
}

function drag(from: HTMLElement, to: { x: number; y: number }) {
  fireEvent.pointerDown(from, { button: 0, pointerId: 1, clientX: 20, clientY: 16, pointerType: "mouse" });
  fireEvent.pointerMove(window, { pointerId: 1, clientX: 40, clientY: 30 });
  fireEvent.pointerMove(window, { pointerId: 1, clientX: to.x, clientY: to.y });
  fireEvent.pointerUp(window, { pointerId: 1, clientX: to.x, clientY: to.y });
}

describe("Split panes", () => {
  it("splits right and down from the tab menu, moves between groups, and never re-attaches a terminal", async () => {
    const { d } = seeded();
    await openWorktree(d);
    await waitFor(() => expect(attaches(d)).toBe(3));
    const created = d.callsOf("createSession").length;

    fireEvent.click(within(menuOn(/three/)).getByRole("menuitem", { name: /Split right/ }));
    await waitFor(() => expect(strips()).toHaveLength(2));
    expect(tabNames()).toEqual([["one", "two"], ["three"]]);
    expect(strips().map((s) => s.getAttribute("aria-label"))).toEqual(["Terminals, group 1 of 2", "Terminals, group 2 of 2"]);
    expect(screen.getAllByRole("separator", { name: "Resize groups side by side" })).toHaveLength(1);

    fireEvent.click(within(menuOn(/two/)).getByRole("menuitem", { name: /Split down/ }));
    await waitFor(() => expect(strips()).toHaveLength(3));
    expect(tabNames()).toEqual([["one"], ["two"], ["three"]]);
    // A group's only tab cannot split it, and the left column has no group further left.
    const m = menuOn(/one/);
    expect(within(m).getByRole("menuitem", { name: /Split right/ })).toHaveProperty("disabled", true);
    expect(within(m).getByRole("menuitem", { name: "Move to group left" })).toHaveProperty("disabled", true);
    fireEvent.click(within(m).getByRole("menuitem", { name: "Move to group right" }));
    await waitFor(() => expect(strips()).toHaveLength(2));
    // Left column one / two, then three: "one" went into "three" on its right; its emptied group collapsed.
    expect(tabNames()).toEqual([["two"], ["three", "one"]]);

    // Every terminal kept its xterm and stream: no new attach, no new session.
    expect(attaches(d)).toBe(3);
    expect(d.callsOf("createSession")).toHaveLength(created);
    expect(document.querySelectorAll(".terminal-pane")).toHaveLength(3);
  });

  it("closes a group by merging its tabs into the group beside it", async () => {
    const { d } = seeded();
    await openWorktree(d);
    fireEvent.click(within(menuOn(/three/)).getByRole("menuitem", { name: /Split right/ }));
    await waitFor(() => expect(strips()).toHaveLength(2));
    fireEvent.click(within(menuOn(/three/)).getByRole("menuitem", { name: "Close group" }));
    await waitFor(() => expect(strips()).toHaveLength(1));
    expect(tabNames()).toEqual([["one", "two", "three"]]);
    expect(within(menuOn(/one/)).getByRole("menuitem", { name: "Close group" })).toHaveProperty("disabled", true);
  });

  it("drags a tab onto a group's edge to split, onto another strip to move with a marker, and within a strip to reorder", async () => {
    const { d } = seeded();
    await openWorktree(d);
    const g1 = document.querySelector<HTMLElement>("[data-group]")!.dataset.group!;
    placeGroups({ [g1]: { strip: new DOMRect(0, 0, 800, 32), body: new DOMRect(0, 32, 800, 600) } });

    // Right edge of the only group: a preview of the right half, then a split.
    const label = tab(/three/);
    fireEvent.pointerDown(label, { button: 0, pointerId: 1, clientX: 220, clientY: 16, pointerType: "mouse" });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 740, clientY: 300 });
    expect(document.querySelector(".drop-preview.right")).toBeTruthy();
    expect(document.querySelector(".tab-ghost")?.textContent).toContain("three");
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 740, clientY: 300 });
    await waitFor(() => expect(strips()).toHaveLength(2));
    expect(tabNames()).toEqual([["one", "two"], ["three"]]);
    expect(document.querySelector(".tab-ghost")).toBeNull();

    // Onto the other strip, before "three": an insertion marker, then a move.
    const [a, b] = [...document.querySelectorAll<HTMLElement>("[data-group]")].map((el) => el.dataset.group!);
    placeGroups({
      [a!]: { strip: new DOMRect(0, 0, 400, 32), body: new DOMRect(0, 32, 400, 600) },
      [b!]: { strip: new DOMRect(401, 0, 400, 32), body: new DOMRect(401, 32, 400, 600) },
    });
    fireEvent.pointerDown(tab(/one/), { button: 0, pointerId: 2, clientX: 20, clientY: 16, pointerType: "mouse" });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 415, clientY: 16 });
    expect(document.querySelector(".drop-marker")).toBeTruthy();
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 415, clientY: 16 });
    await waitFor(() => expect(tabNames()).toEqual([["two"], ["one", "three"]]));

    // Within a strip: "one" to after "three".
    const [, c] = [...document.querySelectorAll<HTMLElement>("[data-group]")].map((el) => el.dataset.group!);
    placeGroups({ [c!]: { strip: new DOMRect(401, 0, 400, 32), body: new DOMRect(401, 32, 400, 600) } });
    drag(tab(/^one/), { x: 700, y: 16 });
    await waitFor(() => expect(tabNames()).toEqual([["two"], ["three", "one"]]));
    // The click that ended the drag did not count; Escape cancels a drag.
    fireEvent.pointerDown(tab(/two/), { button: 0, pointerId: 3, clientX: 20, clientY: 16, pointerType: "mouse" });
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 600, clientY: 300 });
    expect(document.querySelector(".tab-ghost")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".tab-ghost")).toBeNull();
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 600, clientY: 300 });
    expect(tabNames()).toEqual([["two"], ["three", "one"]]);
    expect(attaches(d)).toBe(3);
  });

  it("a short press stays a click", async () => {
    const { d } = seeded();
    await openWorktree(d);
    const one = tab(/one/);
    fireEvent.pointerDown(one, { button: 0, pointerId: 1, clientX: 20, clientY: 16, pointerType: "mouse" });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 22, clientY: 17 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 22, clientY: 17 });
    fireEvent.click(one);
    expect(one.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".tab-ghost")).toBeNull();
  });

  it("splits with Ctrl+\\, moves focus with Ctrl+Alt+arrows and the tab with Ctrl+Alt+Shift+arrows", async () => {
    const { d } = seeded();
    await openWorktree(d);
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    fireEvent.keyDown(document.body, { key: "\\", code: "Backslash", ctrlKey: true });
    await waitFor(() => expect(strips()).toHaveLength(2));
    expect(tabNames()).toEqual([["one", "two"], ["three"]]);
    const focused = () => document.querySelector(".tab-group.focused [role=tab][aria-selected=true]")?.textContent;
    expect(focused()).toBe("three");

    act(() => (document.activeElement as HTMLElement | null)?.blur());
    fireEvent.keyDown(document.body, { key: "ArrowLeft", ctrlKey: true, altKey: true });
    await waitFor(() => expect(focused()).toBe("two"));
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    fireEvent.keyDown(document.body, { key: "ArrowDown", ctrlKey: true, altKey: true, shiftKey: true });
    await waitFor(() => expect(strips()).toHaveLength(3));
    expect(tabNames()).toEqual([["one"], ["two"], ["three"]]);
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    fireEvent.keyDown(document.body, { key: "|", code: "Backslash", ctrlKey: true, shiftKey: true });
    // The focused group ("two", alone) cannot split by its only tab.
    expect(strips()).toHaveLength(3);
    expect(attaches(d)).toBe(3);
  });

  it("resizes groups from the divider by keyboard and equalizes on double-click", async () => {
    const { d } = seeded();
    await openWorktree(d);
    fireEvent.click(within(menuOn(/three/)).getByRole("menuitem", { name: /Split right/ }));
    const sep = await screen.findByRole("separator", { name: "Resize groups side by side" });
    expect([sep.getAttribute("aria-valuenow"), sep.getAttribute("aria-orientation"), sep.tabIndex]).toEqual(["50", "vertical", 0]);
    fireEvent.keyDown(sep, { key: "ArrowRight", shiftKey: true });
    await waitFor(() => expect(Number(sep.getAttribute("aria-valuenow"))).toBeGreaterThan(50));
    fireEvent.keyDown(sep, { key: "Home" });
    await waitFor(() => expect(sep.getAttribute("aria-valuenow")).toBe(sep.getAttribute("aria-valuemin")));
    fireEvent.doubleClick(sep);
    await waitFor(() => expect(sep.getAttribute("aria-valuenow")).toBe("50"));
  });

  it("closing a group's last tab removes the group and collapses the split", async () => {
    const { d, three } = seeded();
    await openWorktree(d);
    fireEvent.click(within(menuOn(/three/)).getByRole("menuitem", { name: /Split right/ }));
    await waitFor(() => expect(strips()).toHaveLength(2));
    act(() => d.exitSession(three.id, 0));
    fireEvent.click(await screen.findByRole("button", { name: "Close three" }));
    await waitFor(() => expect(screen.getByRole("tablist", { name: "Terminals" })).toBeTruthy());
    expect(tabNames()).toEqual([["one", "two"]]);
    expect(screen.queryByRole("separator", { name: /Resize groups/ })).toBeNull();
  });

  it("opens + into its own group", async () => {
    const { d } = seeded();
    await openWorktree(d);
    fireEvent.click(within(menuOn(/three/)).getByRole("menuitem", { name: /Split right/ }));
    await waitFor(() => expect(strips()).toHaveLength(2));
    fireEvent.click(within(strips()[0]!).getByRole("button", { name: "New tab" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Terminal/ }));
    await waitFor(() => expect(tabNames()[0]).toHaveLength(3));
    expect(tabNames()[1]).toEqual(["three"]);
    // The new tab is in front of the focused group.
    expect(document.querySelector(".tab-group.focused")).toBe(strips()[0]!.closest(".tab-group"));
  });

  it("keeps the layout per worktree across reloads; gone sessions drop out and empty groups collapse", async () => {
    const { d, two } = seeded();
    const r = await openWorktree(d);
    fireEvent.click(within(menuOn(/three/)).getByRole("menuitem", { name: /Split right/ }));
    fireEvent.click(within(menuOn(/two/)).getByRole("menuitem", { name: /Split down/ }));
    await waitFor(() => expect(strips()).toHaveLength(3));
    const stored = JSON.parse(localStorage.getItem("aven.layout")!);
    expect(Object.keys(stored)).toHaveLength(1);
    r.unmount();

    const r2 = await openWorktree(d);
    await waitFor(() => expect(tabNames()).toEqual([["one"], ["two"], ["three"]]));
    r2.unmount();
    // "two" ends and is forgotten while the app is closed: its group goes.
    d.sessions.delete(two.id);
    await openWorktree(d);
    await waitFor(() => expect(tabNames()).toEqual([["one"], ["three"]]));
  });

  it("shows one group with a switcher on phones, keeping the layout for wide screens", async () => {
    const { d } = seeded();
    const r = await openWorktree(d);
    fireEvent.click(within(menuOn(/three/)).getByRole("menuitem", { name: /Split right/ }));
    await waitFor(() => expect(strips()).toHaveLength(2));
    r.unmount();
    const wide = window.matchMedia;
    window.matchMedia = ((q: string) => ({ ...wide(q), matches: q.includes("max-width: 720px") })) as typeof window.matchMedia;
    try {
      await openWorktree(d);
      expect(strips()).toHaveLength(1);
      expect(tabNames()).toEqual([["three"]]);
      expect(screen.queryByRole("separator", { name: /Resize groups/ })).toBeNull();
      await waitFor(() => expect(attaches(d)).toBe(6));
      fireEvent.click(screen.getByRole("button", { name: "Group 2 of 2: switch group" }));
      fireEvent.click(screen.getByRole("menuitemradio", { name: /one/ }));
      await waitFor(() => expect(tabNames()).toEqual([["one", "two"]]));
      // No splits from the tab menu here.
      const m = menuOn(/one/);
      expect(within(m).queryByRole("menuitem", { name: /Split right/ })).toBeNull();
      // The hidden group's terminals stay mounted off screen: switching attaches nothing.
      expect(attaches(d)).toBe(6);
    } finally {
      window.matchMedia = wide;
    }
    expect(Object.values(JSON.parse(localStorage.getItem("aven.layout")!))[0]).toMatchObject({ root: { kind: "split" } });
  });

  it("maps the group shortcuts per platform", () => {
    const k = (o: Partial<KeyboardEvent>) => ({ key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });
    expect(groupShortcut(k({ code: "Backslash", ctrlKey: true }), false, false, false)).toEqual({ kind: "split", side: "right" });
    expect(groupShortcut(k({ code: "Backslash", ctrlKey: true, shiftKey: true }), false, false, false)).toEqual({ kind: "split", side: "bottom" });
    // Ctrl+\ is SIGQUIT in a shell: a focused terminal keeps it off macOS.
    expect(groupShortcut(k({ code: "Backslash", ctrlKey: true }), false, true, false)).toBeNull();
    expect(groupShortcut(k({ code: "Backslash", metaKey: true }), true, true, false)).toEqual({ kind: "split", side: "right" });
    expect(groupShortcut(k({ code: "Backslash", ctrlKey: true }), true, false, false)).toBeNull();
    expect(groupShortcut(k({ key: "ArrowLeft", ctrlKey: true, altKey: true }), false, true, false)).toEqual({ kind: "focus", dir: "left" });
    expect(groupShortcut(k({ key: "ArrowUp", ctrlKey: true, altKey: true, shiftKey: true }), false, false, false)).toEqual({ kind: "move", dir: "up" });
    // Up and Down stay with the code editor.
    expect(groupShortcut(k({ key: "ArrowUp", ctrlKey: true, altKey: true }), false, false, true)).toBeNull();
    expect(groupShortcut(k({ key: "ArrowRight", ctrlKey: true, altKey: true }), false, false, true)).toEqual({ kind: "focus", dir: "right" });
    expect(groupShortcut(k({ key: "ArrowRight", altKey: true }), false, false, false)).toBeNull();
  });
});
