import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
