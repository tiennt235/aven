import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, sidebar } from "./test/nav.js";

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/aven/fix-login", branch: "team/fix-login", dirty: true });
  d.addSession({ worktreeId: wt.id });
  return { d, wt };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

/** Pretends every element is `width` px wide and that ResizeObserver exists. */
function stubWidth(width: number) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width, height: 40, top: 0, left: 0, right: width, bottom: 40, x: 0, y: 0, toJSON: () => ({}) });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("worktree header", () => {
  it("shows Files and Remove as buttons when there is room", async () => {
    const { d } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    expect(await screen.findByRole("button", { name: "Files" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();
  });

  it("collapses Files and Remove into a More menu when narrow", async () => {
    stubWidth(500);
    const { d } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    const more = await screen.findByRole("button", { name: "More" });
    expect(screen.queryByRole("button", { name: "Files" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    fireEvent.click(more);
    const menu = screen.getByRole("menu", { name: "Worktree actions" });
    expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Files", "Remove worktree"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Remove worktree" }));
    expect(await screen.findByRole("form", { name: "Remove worktree" })).toBeTruthy();
  });
});

describe("Projects page", () => {
  it("marks uncommitted changes beside the branch, not in the worktree count column", async () => {
    const { d } = seeded();
    start(d);
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Projects" }));
    fireEvent.click(await within(main()).findByRole("button", { name: "aven" }));
    const row = within(main()).getByRole("button", { name: "fix-login" }).closest("tr")!;
    const cells = within(row).getAllByRole("cell");
    await waitFor(() => expect(cells[1]!.textContent).toBe("team/fix-loginuncommitted"));
    expect(cells[2]!.textContent).toBe("");
  });
});
