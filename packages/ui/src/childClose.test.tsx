import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";

const strips = () => screen.getAllByRole("tablist", { name: /^Terminals/ });
const tabNames = () => strips().map((s) => within(s).queryAllByRole("tab").map((t) => t.textContent));
/** Adds a session inside act and returns it (act does not pass the value on). */
function add<T>(f: () => T): T {
  let v!: T;
  act(() => {
    v = f();
  });
  return v;
}
const departures = () => document.querySelector("[data-departures]")!.textContent;

async function open() {
  const d = new FakeDaemon();
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const parent = d.addSession({ worktreeId: wt.id, title: "agent" });
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  fireEvent.click(await within(sidebar()).findByText("fix-login"));
  fireEvent.click(await screen.findByRole("tab", { name: /agent/ }));
  return { d, wt, parent };
}

// Terminals an agent opened close by themselves when they end cleanly
// (the daemon forgets them); a failure keeps the tab and its exit bar.
describe("Agent-opened tabs that close by themselves", () => {
  it("drops the tab and collapses its group on exit 0, and announces it", async () => {
    const { d, wt, parent } = await open();
    const child = add(() => d.addSession({ worktreeId: wt.id, title: "dev", parentSessionId: parent.id, autoClose: true }));
    await waitFor(() => expect(tabNames()).toEqual([["agent"], ["dev"]]));

    act(() => d.exitSession(child.id, 0));
    await waitFor(() => expect(tabNames()).toEqual([["agent"]]));
    expect(document.querySelectorAll("[data-group]")).toHaveLength(1);
    expect(departures()).toBe("dev finished and closed");
    expect(screen.getByRole("tab", { name: /^agent/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("keeps a failed child open with its exit code, and a --keep child that ended cleanly", async () => {
    const { d, wt, parent } = await open();
    const failed = add(() => d.addSession({ worktreeId: wt.id, title: "test", parentSessionId: parent.id, autoClose: true }));
    const kept = add(() => d.addSession({ worktreeId: wt.id, title: "kept", parentSessionId: parent.id, autoClose: false }));
    await waitFor(() => expect(tabNames()).toEqual([["agent"], ["test"], ["kept"]]));

    act(() => d.exitSession(failed.id, 1));
    act(() => d.exitSession(kept.id, 0));
    fireEvent.click(screen.getByRole("tab", { name: /test/ }));
    expect(await screen.findByText("[exited 1]")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(tabNames().map((g) => g.map((n) => n!.replace(/exited \d+$/, "")))).toEqual([["agent"], ["test"], ["kept"]]);
    expect(departures()).toBe("");
  });

  it("moves keyboard focus out of a pane that closed by itself", async () => {
    const { d, wt, parent } = await open();
    const child = add(() => d.addSession({ worktreeId: wt.id, title: "dev", parentSessionId: parent.id, autoClose: true }));
    await waitFor(() => expect(tabNames()).toEqual([["agent"], ["dev"]]));
    const tab = screen.getByRole("tab", { name: /dev/ });
    act(() => tab.focus());
    expect(document.activeElement).toBe(tab);

    act(() => d.exitSession(child.id, 0));
    await waitFor(() => expect(tabNames()).toEqual([["agent"]]));
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.querySelector(".worktree-view")!.contains(document.activeElement)).toBe(true);
  });

  it("drops a tab closed or stopped on purpose elsewhere, whatever the exit code, even with --keep", async () => {
    const { d, wt, parent } = await open();
    const kept = add(() => d.addSession({ worktreeId: wt.id, title: "dev", parentSessionId: parent.id, autoClose: false }));
    await waitFor(() => expect(tabNames()).toEqual([["agent"], ["dev"]]));
    act(() => d.closeSession(kept.id, 129));
    await waitFor(() => expect(tabNames()).toEqual([["agent"]]));
    expect(departures()).toBe("dev closed");
  });

  it("keeps the user's own terminal that crashed", async () => {
    const { d, wt } = await open();
    const mine = add(() => d.addSession({ worktreeId: wt.id, title: "mine" }));
    await waitFor(() => expect(tabNames()).toEqual([["agent", "mine"]]));
    act(() => d.exitSession(mine.id, 1));
    await new Promise((r) => setTimeout(r, 20));
    expect(tabNames()[0]!.map((n) => n!.replace(/exited \d+$/, ""))).toEqual(["agent", "mine"]);
  });

  it("does not announce a tab the user closed", async () => {
    const { d, wt, parent } = await open();
    const child = add(() => d.addSession({ worktreeId: wt.id, title: "dev", parentSessionId: parent.id, autoClose: true }));
    await waitFor(() => expect(tabNames()).toEqual([["agent"], ["dev"]]));
    act(() => d.exitSession(child.id, 2));
    await waitFor(() => expect(tabNames()[1]![0]).toMatch(/exited 2/));
    fireEvent.click(screen.getByRole("button", { name: /close dev/i }));
    await waitFor(() => expect(d.callsOf("killSession")).toHaveLength(1));
    await waitFor(() => expect(tabNames()).toEqual([["agent"]]));
    expect(departures()).toBe("");
  });
});
