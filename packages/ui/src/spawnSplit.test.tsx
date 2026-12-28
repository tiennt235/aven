import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";
import { normalize, sessionKey, single } from "./layout/tree.js";
import { saveLayout } from "./layout/useLayout.js";
import { preloadViews } from "./preloadViews.js";
import { parseHidden } from "./hiddenTabs.js";

// The tests count terminal attaches: have the terminal code there from the start.
beforeAll(preloadViews);
afterEach(() => localStorage.clear());

const strips = () => screen.getAllByRole("tablist", { name: /^Terminals/ });
const tabNames = () => strips().map((s) => within(s).queryAllByRole("tab").map((t) => t.textContent));

// Sessions an agent opened (`aven terminal open`) appear beside it, without taking focus.
describe("Agent-opened tabs beside their parent", () => {
  it("places children right then below, marks them new, announces them, and leaves focus alone", async () => {
    const d = new FakeDaemon();
    const p = d.addProject({ path: "/src/aven" });
    const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
    const parent = d.addSession({ worktreeId: wt.id, title: "agent" });
    d.addSession({ worktreeId: wt.id, title: "mine" });
    const conn = fakeConnection(d);
    conn.connect();
    render(<App connection={conn} />);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    fireEvent.click(await screen.findByRole("tab", { name: /agent/ }));
    const attaches = d.callsOf("attachSession").length;

    act(() => void d.addSession({ worktreeId: wt.id, title: "dev", parentSessionId: parent.id }));
    await waitFor(() => expect(tabNames()).toEqual([["agent", "mine"], ["dev"]]));
    await waitFor(() => expect(document.querySelector(".worktree-view > [role=status]")!.textContent).toBe("dev opened beside agent"));
    expect(screen.getByRole("tab", { name: /^agent/ }).getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".tab-group.focused [role=tab][aria-selected=true]")!.textContent).toBe("agent");
    expect(screen.getByRole("tab", { name: "dev" }).getAttribute("aria-description")).toBe("New: opened by agent");
    expect(document.querySelectorAll(".tab-new-mark")).toHaveLength(1);

    act(() => void d.addSession({ worktreeId: wt.id, title: "test", parentSessionId: parent.id }));
    await waitFor(() => expect(tabNames()).toEqual([["agent", "mine"], ["dev"], ["test"]]));
    // dev and test are stacked in one column right of the agent.
    expect(document.querySelectorAll(".split-column [data-group]")).toHaveLength(2);
    // A plain new session opens in the focused group as before.
    act(() => void d.addSession({ worktreeId: wt.id, title: "plain" }));
    await waitFor(() => expect(tabNames()[0]).toEqual(["agent", "mine", "plain"]));

    // Seen once its group is focused and it is in front.
    fireEvent.click(screen.getByRole("tab", { name: "dev" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "dev" }).getAttribute("aria-description")).toBeNull());
    expect(document.querySelectorAll(".tab-new-mark")).toHaveLength(1);
    // Terminals that were already there never re-attached.
    expect(d.callsOf("attachSession").length - attaches).toBe(3);
  });
});

// A fresh device (no saved layout) builds the first layout from every session at once: each child still lands
// beside its opener, as it did live, even when the opener's session is newer (an agent resumed after it opened them).
describe("A fresh device", () => {
  it("places terminals an agent opened beside it, not as tabs of its group, and announces nothing", async () => {
    const d = new FakeDaemon();
    const p = d.addProject({ path: "/src/aven" });
    const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
    const ago = (min: number) => BigInt(Date.now() - min * 60_000);
    const agent = d.addSession({ worktreeId: wt.id, title: "agent", createdAtUnixMs: ago(1) });
    d.addSession({ worktreeId: wt.id, title: "dev", parentSessionId: agent.id, createdAtUnixMs: ago(40) });
    d.addSession({ worktreeId: wt.id, title: "test", parentSessionId: agent.id, createdAtUnixMs: ago(39) });
    const conn = fakeConnection(d);
    conn.connect();
    render(<App connection={conn} />);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    await waitFor(() => expect(tabNames()).toEqual([["agent"], ["dev"], ["test"]]));
    expect(document.querySelectorAll(".split-column [data-group]")).toHaveLength(2);
    expect(document.querySelectorAll(".tab-new-mark")).toHaveLength(0);
    expect(document.querySelector(".worktree-view > [role=status]")!.textContent).toBe("");
  });
});

// Splits beside an agent stay inside one worktree: a worker started in its own worktree shows there only; one started
// in the coordinator's worktree (`--worktree current`, `aven agent start`) opens beside it like any child.
describe("Workers and splits", () => {
  function seeded() {
    const d = new FakeDaemon();
    d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" }]);
    const p = d.addProject({ path: "/src/aven" });
    const general = d.addWorktree({ projectId: p.id, path: "/w/general", branch: "general" });
    const logo = d.addWorktree({ projectId: p.id, path: "/w/tab-logo", branch: "tab-logo" });
    const coord = d.addAgent({ worktreeId: general.id, kind: "claude-code", status: AgentStatus.WORKING });
    return { d, general, logo, coord };
  }
  function worker(x: ReturnType<typeof seeded>, wt: { id: string }, title: string) {
    const a = x.d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.WORKING, parentAgentId: x.coord.id }, "", x.coord.sessionId);
    x.d.addDispatch({ coordinatorAgentId: x.coord.id, coordinatorSessionId: x.coord.sessionId, workerAgentId: a.id, worktreeId: wt.id, taskTitle: title });
    return a;
  }
  const names = () => strips().map((st) => within(st).queryAllByRole("tab").map((t) => t.querySelector(".tab-title")?.textContent ?? ""));
  const open = async (name: string) => fireEvent.click(await within(sidebar()).findByText(name));
  const start = (d: FakeDaemon) => {
    const conn = fakeConnection(d);
    conn.connect();
    render(<App connection={conn} />);
  };

  it("shows a worker in another worktree only in that worktree; one in this worktree opens beside its coordinator", async () => {
    const x = seeded();
    start(x.d);
    await open("general");
    await waitFor(() => expect(names()).toEqual([["Claude Code"]]));

    act(() => void worker(x, x.logo, "Agent tabs show the agent's logo"));
    // The sidebar nests its worktree under general; general's tabs do not change.
    await waitFor(() => expect(sidebar().textContent).toContain("tab-logo"));
    await new Promise((r) => setTimeout(r, 20));
    expect(names()).toEqual([["Claude Code"]]);
    expect(document.querySelectorAll(".tab-new-mark")).toHaveLength(0);

    // `--worktree current`: the worker runs here, so it is a child of the coordinator's tab.
    act(() => void worker(x, x.general, "Check the copy"));
    await waitFor(() => expect(names()).toEqual([["Claude Code"], ["Claude Code"]]));
    expect(document.querySelectorAll(".tab-new-mark")).toHaveLength(1);

    await open("tab-logo");
    await waitFor(() => expect(names()).toEqual([["Claude Code"]]));
  });

  it("drops a stored tab or hidden entry for a worker of another worktree, kept from before", async () => {
    const x = seeded();
    const w = worker(x, x.logo, "Logo");
    const coordKey = sessionKey(x.coord.sessionId);
    const placed = normalize(single([coordKey]), [coordKey, sessionKey(w.sessionId)], { parentOf: (k) => (k === coordKey ? undefined : coordKey), space: { w: 2000, h: 1000 } });
    saveLayout(`/${x.general.id}`, placed);
    start(x.d);
    await open("general");
    await waitFor(() => expect(names()).toEqual([["Claude Code"]]));
    expect(document.querySelectorAll("[data-group]")).toHaveLength(1);
    // Hidden entries for those tabs ("<worktree>><session>") are forgotten on load.
    expect([...parseHidden(JSON.stringify([`${x.general.id}>${w.sessionId}`, "s1"]))]).toEqual(["s1"]);
  });
});
