import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "./App.js";
import { KEPT_WORKTREES, nextKept, noKept } from "./keptViews.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";

/** A project with worktrees wt-1..wt-n, two terminals each. */
function seeded(n: number) {
  const d = new FakeDaemon();
  const p = d.addProject({ path: "/src/aven" });
  const wts = Array.from({ length: n }, (_, i) => {
    const wt = d.addWorktree({ projectId: p.id, path: `/w/wt-${i + 1}`, branch: `wt-${i + 1}` });
    const a = d.addSession({ worktreeId: wt.id, title: `term-${i + 1}a` });
    const b = d.addSession({ worktreeId: wt.id, title: `term-${i + 1}b` });
    return { wt, a, b };
  });
  return { d, wts };
}

async function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  await within(sidebar()).findByText("wt-1");
}

async function visit(i: number) {
  fireEvent.click(within(sidebar()).getByText(`wt-${i}`));
  await screen.findByRole("tab", { name: new RegExp(`term-${i}b`) });
}

const attachesOf = (d: FakeDaemon, sessionId: string) => d.callsOf("attachSession").filter((v) => (v as { sessionId: string }).sessionId === sessionId).length;
const resizesOf = (d: FakeDaemon, sessionId: string) => d.callsOf("resizeSession").filter((v) => (v as { sessionId: string }).sessionId === sessionId).length;
const viewOf = (worktreeId: string) => document.querySelector<HTMLElement>(`.worktree-view[data-worktree="${worktreeId}"]`);
const paneOf = (sessionId: string) => document.querySelector<HTMLElement>(`.terminal-pane[data-session="${sessionId}"]`);

afterEach(() => localStorage.clear());

describe("kept worktree views", () => {
  it("keeps a worktree's terminals mounted when switching away: back is the same pane, no second attach", async () => {
    const { d, wts } = seeded(2);
    const [one, two] = wts as [(typeof wts)[0], (typeof wts)[0]];
    await start(d);
    await visit(1);
    await waitFor(() => expect(attachesOf(d, one.b.id)).toBe(1));
    const pane = paneOf(one.b.id);
    expect(pane).toBeTruthy();

    await visit(2);
    await waitFor(() => expect(attachesOf(d, two.b.id)).toBe(1));
    // wt-1 is still there, hidden, with its terminals.
    expect(viewOf(one.wt.id)!.hidden).toBe(true);
    expect(viewOf(two.wt.id)!.hidden).toBe(false);
    expect(paneOf(one.b.id)).toBe(pane);
    expect(paneOf(one.b.id)!.hidden).toBe(true);

    await visit(1);
    expect(viewOf(one.wt.id)!.hidden).toBe(false);
    expect(viewOf(two.wt.id)!.hidden).toBe(true);
    expect(paneOf(one.b.id)).toBe(pane);
    expect(pane!.hidden).toBe(false);
    expect(attachesOf(d, one.b.id)).toBe(1);
    expect(attachesOf(d, one.a.id)).toBe(1);
  });

  it("gives a hidden view no shortcuts: a split goes to the shown worktree only", async () => {
    const { d, wts } = seeded(2);
    const [one, two] = wts as [(typeof wts)[0], (typeof wts)[0]];
    await start(d);
    await visit(1);
    await visit(2);
    // Ctrl+\ (Cmd+\ on a Mac): split right.
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    fireEvent.keyDown(document.body, { key: "\\", code: "Backslash", ctrlKey: true });
    await waitFor(() => expect(viewOf(two.wt.id)!.querySelectorAll("[data-group]")).toHaveLength(2));
    expect(viewOf(one.wt.id)!.querySelectorAll("[data-group]")).toHaveLength(1);
  });

  it("drops the least recent past the limit: its next visit attaches again", async () => {
    const n = KEPT_WORKTREES + 1;
    const { d, wts } = seeded(n);
    await start(d);
    for (let i = 1; i <= n; i++) await visit(i);
    expect(document.querySelectorAll(".worktree-view")).toHaveLength(KEPT_WORKTREES);
    expect(viewOf(wts[0]!.wt.id)).toBeNull();
    expect(viewOf(wts[1]!.wt.id)).toBeTruthy();

    await visit(1);
    await waitFor(() => expect(attachesOf(d, wts[0]!.b.id)).toBe(2));
    // wt-2 was the least recent then.
    expect(viewOf(wts[1]!.wt.id)).toBeNull();
    await visit(n);
    expect(attachesOf(d, wts[n - 1]!.b.id)).toBe(1);
  });

  it("leaves a removed worktree's view", async () => {
    const { d, wts } = seeded(2);
    await start(d);
    await visit(1);
    await visit(2);
    expect(viewOf(wts[0]!.wt.id)).toBeTruthy();
    // Removed elsewhere (another device, an agent through `aven`).
    act(() => {
      d.worktrees.delete(wts[0]!.wt.id);
      d.emit({ case: "worktreeRemoved", value: wts[0]!.wt.id });
    });
    await waitFor(() => expect(viewOf(wts[0]!.wt.id)).toBeNull());
    expect(viewOf(wts[1]!.wt.id)!.hidden).toBe(false);
  });

  it("never sends a hidden pane's size, and claims it again when shown", async () => {
    // jsdom has no layout: give every element a size, so a pane that tries to claim would send one.
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
    try {
      const { d, wts } = seeded(2);
      const one = wts[0]!;
      await start(d);
      await visit(1);
      await waitFor(() => expect(resizesOf(d, one.b.id)).toBeGreaterThan(0));
      await visit(2);
      await new Promise((r) => setTimeout(r, 200));
      const before = resizesOf(d, one.b.id);
      // The window coming back makes the panes in use claim the PTY again: not a hidden worktree's.
      act(() => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await new Promise((r) => setTimeout(r, 200));
      expect(resizesOf(d, one.b.id)).toBe(before);

      await visit(1);
      await waitFor(() => expect(resizesOf(d, one.b.id)).toBeGreaterThan(before));
    } finally {
      delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });
});

describe("nextKept", () => {
  const alive = () => true;
  it("puts the shown worktree first, keeps render order stable and drops the least recent past max", () => {
    let k = nextKept(noKept, "a", alive, 3);
    k = nextKept(k, "b", alive, 3);
    k = nextKept(k, "c", alive, 3);
    k = nextKept(k, "a", alive, 3);
    expect(k).toEqual({ recent: ["a", "c", "b"], order: ["a", "b", "c"] });
    k = nextKept(k, "d", alive, 3);
    expect(k).toEqual({ recent: ["d", "a", "c"], order: ["a", "c", "d"] });
    // Another page: nothing shown, all kept.
    expect(nextKept(k, null, alive, 3).recent).toEqual(["d", "a", "c"]);
    expect(nextKept(k, "d", alive, 3)).toBe(k);
  });
  it("drops keys that are no longer alive", () => {
    const k = nextKept(nextKept(noKept, "a", alive), "b", alive);
    expect(nextKept(k, "b", (key) => key !== "a")).toEqual({ recent: ["b"], order: ["b"] });
  });
});
