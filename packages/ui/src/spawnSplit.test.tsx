import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";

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

// A worker started by an agent here runs in its own worktree; its terminal is also a tab here, beside the agent.
describe("Workers' tabs beside their coordinator", () => {
  function seeded() {
    const d = new FakeDaemon();
    d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" }]);
    const p = d.addProject({ path: "/src/aven" });
    const general = d.addWorktree({ projectId: p.id, path: "/w/general", branch: "general" });
    const logo = d.addWorktree({ projectId: p.id, path: "/w/tab-logo", branch: "tab-logo" });
    const quiet = d.addWorktree({ projectId: p.id, path: "/w/quiet-notices", branch: "quiet-notices" });
    const coord = d.addAgent({ worktreeId: general.id, kind: "claude-code", status: AgentStatus.WORKING });
    return { d, general, logo, quiet, coord };
  }
  function worker(x: ReturnType<typeof seeded>, wt: { id: string }, title: string) {
    const a = x.d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.WORKING, parentAgentId: x.coord.id }, "", x.coord.sessionId);
    x.d.addDispatch({ coordinatorAgentId: x.coord.id, coordinatorSessionId: x.coord.sessionId, workerAgentId: a.id, worktreeId: wt.id, taskTitle: title });
    return a;
  }
  /** Tab names without their status text. */
  const names = () => strips().map((st) => within(st).queryAllByRole("tab").map((t) => (t.textContent ?? "").replace(t.querySelector(".tab-status")?.textContent ?? "", "")));
  const open = async (name: string) => fireEvent.click(await within(sidebar()).findByText(name));

  it("opens right of the coordinator, then below, named for the worker's worktree; closing here only hides it here", async () => {
    const x = seeded();
    const conn = fakeConnection(x.d);
    conn.connect();
    render(<App connection={conn} />);
    await open("general");
    await waitFor(() => expect(names()).toEqual([["Claude Code"]]));

    act(() => void worker(x, x.logo, "Agent tabs show the agent's logo"));
    await waitFor(() => expect(names()).toEqual([["Claude Code"], ["tab-logo"]]));
    await waitFor(() => expect(document.querySelector(".worktree-view > [role=status]")!.textContent).toBe("tab-logo opened beside Claude Code"));
    const tab = screen.getByRole("tab", { name: /^tab-logo/ });
    expect(tab.title.split("\n").slice(0, 2)).toEqual(["Worker: Agent tabs show the agent's logo", "Runs in worktree tab-logo; closing it here leaves it running"]);
    expect(tab.getAttribute("aria-description")).toBe("New: opened by Claude Code");
    // The agent's status, like other agent tabs; focus stays on the coordinator.
    expect(tab.querySelector(".tab-status")).not.toBeNull();
    expect(document.querySelector(".tab-group.focused [role=tab][aria-selected=true]")!.textContent).toContain("Claude Code");

    act(() => void worker(x, x.quiet, "Notifications: fewer rows"));
    await waitFor(() => expect(names()).toEqual([["Claude Code"], ["tab-logo"], ["quiet-notices"]]));
    expect(document.querySelectorAll(".split-column [data-group]")).toHaveLength(2);

    // Close in general: no question, nothing stops, it is listed as hidden here.
    const stops = x.d.callsOf("stopAgent").length + x.d.callsOf("killSession").length;
    fireEvent.click(screen.getByRole("button", { name: "Close tab-logo" }));
    await waitFor(() => expect(names()).toEqual([["Claude Code"], ["quiet-notices"]]));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(x.d.callsOf("stopAgent").length + x.d.callsOf("killSession").length).toBe(stops);
    expect(screen.getByRole("button", { name: "1 hidden tab" })).toBeTruthy();

    // Its own worktree still has it.
    await open("tab-logo");
    await waitFor(() => expect(names()).toEqual([["Claude Code"]]));
  });

  it("keeps the split across a reload and drops it when the worker's worktree is removed", async () => {
    const x = seeded();
    worker(x, x.logo, "Logo");
    const first = fakeConnection(x.d);
    first.connect();
    const view = render(<App connection={first} />);
    await open("general");
    await waitFor(() => expect(names()).toEqual([["Claude Code"], ["tab-logo"]]));
    // Seen once: the stored layout (per device) keeps the tab where it is.
    fireEvent.click(screen.getByRole("tab", { name: /^tab-logo/ }));
    view.unmount();

    const again = fakeConnection(x.d);
    again.connect();
    render(<App connection={again} />);
    await open("general");
    await waitFor(() => expect(names()).toEqual([["Claude Code"], ["tab-logo"]]));
    // Not new the second time.
    expect(screen.getByRole("tab", { name: /^tab-logo/ }).getAttribute("aria-description")).toBeNull();

    act(() => {
      x.d.worktrees.delete(x.logo.id);
      x.d.emit({ case: "worktreeRemoved", value: x.logo.id });
    });
    await waitFor(() => expect(names()).toEqual([["Claude Code"]]));
  });

  it("Show all puts hidden workers back where they spawned, in spawn order, without New marks", async () => {
    const x = seeded();
    const gap = x.d.addWorktree({ projectId: x.general.projectId, path: "/w/term-gap", branch: "term-gap" });
    const conn = fakeConnection(x.d);
    conn.connect();
    render(<App connection={conn} />);
    await open("general");
    await waitFor(() => expect(names()).toEqual([["Claude Code"]]));
    act(() => void worker(x, x.logo, "Logo"));
    act(() => void worker(x, x.quiet, "Quiet"));
    act(() => void worker(x, gap, "Gap"));
    await waitFor(() => expect(names()).toEqual([["Claude Code"], ["tab-logo"], ["quiet-notices"], ["term-gap"]]));
    for (const n of ["tab-logo", "quiet-notices", "term-gap"]) fireEvent.click(screen.getByRole("tab", { name: new RegExp(`^${n}`) }));
    // Hide them in another order than they spawned.
    for (const n of ["quiet-notices", "term-gap", "tab-logo"]) fireEvent.click(screen.getByRole("button", { name: `Close ${n}` }));
    await waitFor(() => expect(names()).toEqual([["Claude Code"]]));
    fireEvent.click(screen.getByRole("tab", { name: /^Claude Code/ }));

    const said = document.querySelector(".worktree-view > [role=status]")?.textContent;
    fireEvent.click(screen.getByRole("button", { name: "3 hidden tabs" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Show all" }));
    // [P | (C1 / C2 / C3)], oldest on top.
    await waitFor(() => expect(names()).toEqual([["Claude Code"], ["tab-logo"], ["quiet-notices"], ["term-gap"]]));
    expect(document.querySelectorAll(".split-column [data-group]")).toHaveLength(3);
    expect(document.querySelectorAll(".tab-new-mark")).toHaveLength(0);
    // Not announced again: the live region still holds the last spawn's text.
    expect(document.querySelector(".worktree-view > [role=status]")?.textContent).toBe(said);
    // The oldest is focused, as a single Show focuses the tab it shows.
    expect(document.querySelector(".tab-group.focused [role=tab][aria-selected=true]")!.textContent).toContain("tab-logo");
    expect(screen.queryByRole("button", { name: /hidden tab/ })).toBeNull();
  });

  it("Show one puts a hidden worker back beside its coordinator, focused", async () => {
    const x = seeded();
    worker(x, x.logo, "Logo");
    const conn = fakeConnection(x.d);
    conn.connect();
    render(<App connection={conn} />);
    await open("general");
    await waitFor(() => expect(names()).toEqual([["Claude Code"], ["tab-logo"]]));
    fireEvent.click(screen.getByRole("button", { name: "Close tab-logo" }));
    await waitFor(() => expect(names()).toEqual([["Claude Code"]]));
    fireEvent.click(screen.getByRole("button", { name: "1 hidden tab" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Show tab-logo/ }));
    await waitFor(() => expect(names()).toEqual([["Claude Code"], ["tab-logo"]]));
    expect(document.querySelector(".tab-group.focused [role=tab][aria-selected=true]")!.textContent).toContain("tab-logo");
    expect(screen.getByRole("tab", { name: /^tab-logo/ }).getAttribute("aria-description")).toBeNull();
  });
});
