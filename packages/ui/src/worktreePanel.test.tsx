import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "./App.js";
import { worktreeBranch, worktreeLabel } from "./model.js";
import { loadNavPrefs } from "./nav.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, sidebar } from "./test/nav.js";

const REPO = "/home/dev/src/aven";

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.fs.put(`${REPO}/README.md`, "# Aven\n");
  d.fs.put(`${REPO}/src/main.ts`, "export {};\n");
  const p = d.addProject({ path: REPO });
  const wt = [...d.worktrees.values()].find((w) => w.projectId === p.id)!;
  return { d, wt };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

const panel = () => screen.queryByRole("complementary", { name: "Worktree details" });
const openMain = async () => {
  fireEvent.click(await within(sidebar()).findByText("main"));
  await screen.findByRole("tablist", { name: "Terminals" });
};

const realMatchMedia = window.matchMedia;
/** Pretend the window is at most 1024px wide (the panel becomes a sheet). */
function narrowWindow() {
  window.matchMedia = (q: string) => ({ ...realMatchMedia(q), matches: q === "(max-width: 1024px)" });
}
afterEach(() => {
  window.matchMedia = realMatchMedia;
});

describe("worktree context panel", () => {
  it("sits beside the terminals with Files, PR, Ports and Knowledge, only for a worktree", async () => {
    const { d } = seeded();
    start(d);
    await within(sidebar()).findByText("main");
    expect(panel()).toBeNull(); // Home has no worktree
    await openMain();
    const aside = panel()!;
    const tabs = within(aside).getByRole("tablist", { name: "Worktree details" });
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Files", "PR", "Ports", "Knowledge"]);
    // Files is the default tab: the worktree's tree with its search box.
    expect(within(tabs).getByRole("tab", { selected: true }).textContent).toBe("Files");
    expect(await within(aside).findByRole("tree", { name: "Worktree files" })).toBeTruthy();
    fireEvent.click(within(tabs).getByRole("tab", { name: "PR" }));
    // Nothing to track for a main checkout without a GitHub origin.
    expect(within(aside).getByRole("tabpanel").textContent).toContain("No pull request");
    fireEvent.click(within(tabs).getByRole("tab", { name: "Ports" }));
    expect(within(aside).getByRole("tabpanel").textContent).toContain("Nothing in this worktree is listening");
    expect(loadNavPrefs().panelTab).toBe("ports");
  });

  it("has no header row: a hidden h1, the facts in the sidebar tooltip, the actions at the strip's end", async () => {
    const { d, wt } = seeded();
    start(d);
    await openMain();
    expect(document.querySelector(".wt-header")).toBeNull();
    const h1 = screen.getByRole("heading", { level: 1, name: "main" });
    expect(h1.className).toBe("visually-hidden");
    const row = document.querySelector('.sidebar [aria-current="page"]')!;
    expect(row.getAttribute("title")).toContain(wt.path);
    expect(row.getAttribute("title")).toContain("Main checkout");
    const actions = document.querySelector(".wt-tabbar .wt-strip-actions") as HTMLElement;
    expect(within(actions).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual([
      "Start agent",
      "Open in Files",
      "Show browser",
      "Hide worktree details",
    ]);
  });

  it("hides and shows with the header button and Ctrl+Alt+B, and remembers that", async () => {
    const { d } = seeded();
    start(d);
    await openMain();
    const toggle = screen.getByRole("button", { name: "Hide worktree details" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggle);
    expect(panel()).toBeNull();
    expect(loadNavPrefs().panelOpen).toBe(false);
    fireEvent.keyDown(window, { key: "b", code: "KeyB", ctrlKey: true, altKey: true });
    expect(panel()).not.toBeNull();
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close panel" }));
    expect(panel()).toBeNull();
    expect(screen.getByRole("button", { name: "Show worktree details" })).toBeTruthy();
  });

  it("resizes from the keyboard between 280 and 340px and remembers the width", async () => {
    const { d } = seeded();
    start(d);
    await openMain();
    const handle = within(panel()!).getByRole("separator", { name: "Resize worktree details" });
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(panel()!.style.width).toBe("310px");
    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    expect(panel()!.style.width).toBe("340px");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(panel()!.style.width).toBe("280px");
    expect(loadNavPrefs().panelWidth).toBe(280);
  });

  it("opens Knowledge scoped to the worktree", async () => {
    const { d, wt } = seeded();
    start(d);
    await openMain();
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Knowledge" }));
    fireEvent.click(within(panel()!).getByRole("button", { name: /^Open Knowledge for/ }));
    expect(await within(main()).findByRole("heading", { name: "Knowledge", level: 1 })).toBeTruthy();
    expect(within(main()).getByText(wt.path, { selector: "p" })).toBeTruthy(); // the Knowledge page names the worktree
  });

  it("is a sheet over the terminals on narrow windows, closed until asked and closed by Escape", async () => {
    narrowWindow();
    const { d } = seeded();
    start(d);
    await openMain();
    expect(panel()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show worktree details" }));
    const sheet = panel()!;
    expect(sheet.classList.contains("sheet")).toBe(true);
    expect(within(sheet).queryByRole("separator")).toBeNull();
    // Focus moves into the sheet; Escape closes it.
    expect(sheet.contains(document.activeElement)).toBe(true);
    act(() => void fireEvent.keyDown(document.activeElement!, { key: "Escape" }));
    expect(panel()).toBeNull();
    // Not remembered: the wide-window preference is untouched.
    expect(loadNavPrefs().panelOpen).toBe(true);
  });
});

describe("worktree labels", () => {
  const wt = (path: string, branch: string, isMain = false) => ({ path, branch, isMain, headSha: "" }) as never;
  it("use the directory name, which tells prefixed branches apart", () => {
    expect(worktreeLabel(wt("/w/aven/ui-graph", "team-dev/ui-graph"), "aven")).toBe("ui-graph");
    expect(worktreeLabel(wt("/w/aven/ui-brief", "team-dev/ui-brief"), "aven")).toBe("ui-brief");
  });
  it("fall back to the branch for the main checkout, the project's own name and generic names", () => {
    expect(worktreeLabel(wt("/src/aven", "main", true), "aven")).toBe("main");
    expect(worktreeLabel(wt("/w/aven/aven", "feat/x"), "aven")).toBe("feat/x");
    expect(worktreeLabel(wt("/w/x/repo", "feat/y"), "x")).toBe("feat/y");
    expect(worktreeBranch({ path: "/w/a", branch: "", isMain: false, headSha: "abcdef123" } as never)).toBe("detached abcdef1");
  });
  it("show the label in the sidebar and header, the full branch in the tooltip and beside the title", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const p = d.addProject({ path: REPO });
    d.addWorktree({ projectId: p.id, path: "/w/aven/ui-graph", branch: "team-dev/ui-graph" });
    d.addWorktree({ projectId: p.id, path: "/w/aven/ui-brief", branch: "team-dev/ui-brief" });
    start(d);
    const row = (await within(sidebar()).findByText("ui-graph")).closest("button")!;
    expect(row.title).toMatch(/^ui-graph\nBranch team-dev\/ui-graph\n\/w\/aven\/ui-graph · [0-9a-f]{8}$/);
    expect(within(sidebar()).getByText("ui-brief")).toBeTruthy();
    fireEvent.click(row);
    expect(await screen.findByRole("heading", { level: 1, name: "ui-graph" })).toBeTruthy();
    // The phone bar names it too, with the branch as its tooltip.
    const bar = document.querySelector(".mobile-title")!;
    expect([bar.textContent, bar.getAttribute("title")]).toEqual(["ui-graph", "team-dev/ui-graph"]);
  });
});
