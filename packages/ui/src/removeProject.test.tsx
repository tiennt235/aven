import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

function seeded() {
  const d = new FakeDaemon();
  const p = d.addProject({ path: "/home/dev/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/home/dev/src/aven-wt/fix-login", branch: "fix-login" });
  const other = d.addProject({ path: "/home/dev/src/other" });
  return { d, p, wt, other };
}

const projectRow = async (name: string) => (await within(sidebar()).findByText(name, { selector: ".nav-row.project span" })).closest("button")!;

describe("Remove from Aven (sidebar project menu)", () => {
  it("right-click → Remove from Aven… → confirm forgets the project, keeps its files, and leaves its view", async () => {
    const { d, p, wt } = seeded();
    start(d);
    // View one of its worktrees first.
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    await screen.findByRole("heading", { name: "fix-login" });

    fireEvent.contextMenu(await projectRow("aven"));
    const menu = screen.getByRole("menu", { name: "Project aven" });
    const item = within(menu).getByRole("menuitem", { name: "Remove from Aven…" });
    expect(item.classList.contains("danger")).toBe(true);
    fireEvent.click(item);

    const dialog = screen.getByRole("dialog", { name: "Remove aven from Aven?" });
    expect(within(dialog).getByText("~/src/aven", { selector: "code" })).toBeTruthy();
    expect(dialog.textContent).toContain("stay on disk");
    expect(dialog.textContent).toContain("add it again later");
    expect(dialog.textContent).toContain("Its worktree leaves the sidebar too; its folder also stays.");
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    const remove = within(dialog).getByRole("button", { name: "Remove from Aven" });
    expect(remove.classList.contains("danger")).toBe(true);
    fireEvent.click(remove);

    await waitFor(() => expect(d.callsOf("removeProject")).toEqual([expect.objectContaining({ projectId: p.id })]));
    await waitFor(() => expect(within(sidebar()).queryByText("aven", { selector: ".nav-row.project span" })).toBeNull());
    expect(within(sidebar()).queryByText("fix-login")).toBeNull();
    expect(within(sidebar()).getByText("other", { selector: ".nav-row.project span" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    // Off the removed worktree, to Home.
    expect(await screen.findByText("Home", { selector: "h1" })).toBeTruthy();
    expect(d.callsOf("removeWorktree")).toEqual([]);
    expect(d.worktrees.has(wt.id)).toBe(false);
  });

  it("Cancel and Escape do nothing", async () => {
    const { d, p } = seeded();
    start(d);
    const row = await projectRow("aven");
    fireEvent.contextMenu(row);
    fireEvent.click(within(screen.getByRole("menu", { name: "Project aven" })).getByRole("menuitem", { name: "Remove from Aven…" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Remove aven from Aven?" })).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.contextMenu(row);
    fireEvent.click(within(screen.getByRole("menu", { name: "Project aven" })).getByRole("menuitem", { name: "Remove from Aven…" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(d.callsOf("removeProject")).toEqual([]);
    expect(d.projects.has(p.id)).toBe(true);
  });

  it("opens from the keyboard (Shift+F10 and the Menu key), moves with arrows, and Escape gives focus back", async () => {
    const { d } = seeded();
    start(d);
    const row = await projectRow("aven");
    row.focus();
    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    let menu = screen.getByRole("menu", { name: "Project aven" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["New worktree…", "Open graph", "Open board", "Rename…", "Project settings…", "Copy path", "Move up", "Move down", "Remove from Aven…"]);
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(items.at(-1));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(row);

    fireEvent.keyDown(row, { key: "ContextMenu" });
    menu = screen.getByRole("menu", { name: "Project aven" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Remove from Aven…" }));
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    fireEvent.click(document.activeElement!);
    expect(screen.getByRole("dialog", { name: "Remove aven from Aven?" })).toBeTruthy();
  });

  it("with running terminals, the button stops them first, then removes", async () => {
    const { d, p, wt } = seeded();
    const shell = d.addSession({ worktreeId: wt.id });
    const agent = d.addAgent({ worktreeId: wt.id, kind: "claude-code" });
    start(d);
    fireEvent.contextMenu(await projectRow("aven"));
    fireEvent.click(within(screen.getByRole("menu", { name: "Project aven" })).getByRole("menuitem", { name: "Remove from Aven…" }));
    const dialog = screen.getByRole("dialog", { name: "Remove aven from Aven?" });
    await within(dialog).findByText(/2 terminals are running in its worktrees \(1 of them an agent\)/);
    const button = within(dialog).getByRole("button", { name: "Stop 2 terminals and remove" });
    fireEvent.click(button);

    await waitFor(() => expect(d.callsOf("removeProject")).toEqual([expect.objectContaining({ projectId: p.id })]));
    expect(d.callsOf("killSession")).toEqual([expect.objectContaining({ sessionId: shell.id, forget: false })]);
    expect(d.callsOf("stopAgent")).toEqual([expect.objectContaining({ agentId: agent.id })]);
    // Both stopped before the project went.
    const order = d.calls.map((c) => c.call).filter((c) => ["killSession", "stopAgent", "removeProject"].includes(c));
    expect(order.at(-1)).toBe("removeProject");
    await waitFor(() => expect(within(sidebar()).queryByText("aven", { selector: ".nav-row.project span" })).toBeNull());
  });

  it("a failed removal is a toast and the project stays", async () => {
    const d = new FakeDaemon({ unimplemented: ["removeProject"] });
    d.addProject({ path: "/home/dev/src/aven" });
    start(d);
    fireEvent.contextMenu(await projectRow("aven"));
    fireEvent.click(within(screen.getByRole("menu", { name: "Project aven" })).getByRole("menuitem", { name: "Remove from Aven…" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Remove aven from Aven?" })).getByRole("button", { name: "Remove from Aven" }));
    expect(await screen.findByText(/Could not remove aven from Aven:/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(sidebar()).getByText("aven", { selector: ".nav-row.project span" })).toBeTruthy();
  });
});
