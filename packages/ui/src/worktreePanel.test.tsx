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
  it("sits beside the terminals with Files, Changes, PR, Ports and Info, only for a worktree", async () => {
    const { d } = seeded();
    start(d);
    await within(sidebar()).findByText("main");
    expect(panel()).toBeNull(); // Home has no worktree
    await openMain();
    const aside = panel()!;
    const tabs = within(aside).getByRole("tablist", { name: "Worktree details" });
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Files", "Changes", "PR", "Ports", "Info"]);
    // The scope: worktree · project · machine.
    expect(aside.querySelector(".ctx-scope")!.textContent).toBe("main · aven · laptop");
    // Files is the default tab: the worktree's tree with its search box.
    expect(within(tabs).getByRole("tab", { selected: true }).textContent).toBe("Files");
    expect(await within(aside).findByRole("tree", { name: "Worktree files" })).toBeTruthy();
    fireEvent.click(within(tabs).getByRole("tab", { name: "PR" }));
    // Nothing to track for a main checkout without a GitHub origin.
    expect(within(aside).getByRole("tabpanel").textContent).toContain("No pull request for main");
    fireEvent.click(within(tabs).getByRole("tab", { name: "Ports" }));
    expect(within(aside).getByRole("tabpanel").textContent).toContain("Nothing in this worktree is listening");
    expect(loadNavPrefs().panelTab).toBe("ports");
    // The machine-wide list is one link away, on Machines.
    fireEvent.click(within(aside).getByRole("button", { name: "All ports on laptop" }));
    expect(await within(main()).findByRole("heading", { name: "Machines", level: 1 })).toBeTruthy();
  });

  it("counts only this worktree's ports", async () => {
    const { d, wt } = seeded();
    const other = d.addWorktree({ projectId: wt.projectId, path: "/home/dev/aven/workspaces/aven/fix-login", branch: "fix-login" });
    d.ports = [
      { port: 5173, address: "127.0.0.1", worktreeId: wt.id, processName: "node" },
      { port: 8080, address: "127.0.0.1", worktreeId: other.id, processName: "go" },
      { port: 22, address: "0.0.0.0", worktreeId: "", processName: "sshd" },
    ] as never;
    start(d);
    await openMain();
    const portsTab = within(panel()!).getByRole("tab", { name: /^Ports/ });
    await waitFor(() => expect(portsTab.textContent).toBe("Ports1"));
    fireEvent.click(portsTab);
    expect(within(panel()!).getByRole("tabpanel").textContent).toContain("5173");
    expect(within(panel()!).getByRole("tabpanel").textContent).not.toContain("8080");
  });

  it("falls back to Files for a remembered Knowledge tab", async () => {
    localStorage.setItem("aven.nav", JSON.stringify({ panelOpen: true, panelTab: "knowledge" }));
    expect(loadNavPrefs().panelTab).toBe("files");
    const { d } = seeded();
    start(d);
    await openMain();
    expect(within(panel()!).getByRole("tab", { selected: true }).textContent).toBe("Files");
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

const DIFF = [
  "diff --git a/src/main.ts b/src/main.ts",
  "--- a/src/main.ts",
  "+++ b/src/main.ts",
  "@@ -1,2 +1,2 @@ export",
  " export {};",
  "-const a = 1;",
  "+const a = 2;",
  "",
].join("\n");

describe("Changes tab and diff tabs", () => {
  function withChanges() {
    const { d, wt } = seeded();
    d.gitChanges.set(wt.id, {
      staged: [{ path: "README.md", status: "M", code: "M.", added: 1, removed: 0 }],
      unstaged: [{ path: "src/main.ts", status: "M", code: ".M", added: 1, removed: 1 }],
      untracked: [{ path: "notes.md", status: "?", code: "??", added: 3, removed: 0 }],
      conflicted: [],
    });
    d.gitDiffs.set(`${wt.id}:work:src/main.ts`, DIFF);
    return { d, wt };
  }

  it("lists the groups with counts and opens a read-only diff beside the file tabs", async () => {
    const { d, wt } = withChanges();
    start(d);
    await openMain();
    const changesTab = within(panel()!).getByRole("tab", { name: /^Changes/ });
    await waitFor(() => expect(changesTab.textContent).toBe("Changes3"));
    fireEvent.click(changesTab);
    const body = within(panel()!).getByRole("tabpanel");
    expect(await within(body).findByText("1 staged · 1 unstaged · 1 untracked")).toBeTruthy();
    expect(within(body).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Staged1", "Unstaged1", "Untracked1"]);
    expect(body.textContent).toContain("Read-only");

    fireEvent.click(within(body).getByRole("button", { name: "src/main.ts, modified, 1 added, 1 removed" }));
    // A preview tab after the terminals, then the diff in front.
    const tab = await screen.findByRole("tab", { name: "main.ts, diff (preview)" });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    const view = await screen.findByRole("region", { name: "Changes in src/main.ts, unstaged" });
    // The changed word is marked, so the line is split across nodes: compare the cell's text.
    await waitFor(() => expect(view.querySelector(".diff-add .diff-text")?.textContent).toBe("const a = 2;"));
    const rows = [...view.querySelectorAll("tbody tr")].map((r) => r.className);
    expect(rows).toEqual(["diff-hunk", "diff-line diff-context", "diff-line diff-del", "diff-line diff-add"]);
    // + and − are text, so the tint is not the only mark.
    expect(view.querySelector(".diff-add .diff-sign")!.textContent).toBe("+added");
    expect(within(view).getByLabelText("1 added, 1 removed")).toBeTruthy();

    // Open file opens the file itself as a tab.
    fireEvent.click(within(view).getByRole("button", { name: "Open file" }));
    expect(await screen.findByRole("tab", { name: "main.ts" })).toBeTruthy();
    expect(d.calls.some((c) => c.call === "gitDiff" && (c.value as { worktreeId: string }).worktreeId === wt.id)).toBe(true);
  });

  it("Reveal in Files opens the Files view at the file", async () => {
    const { d } = withChanges();
    start(d);
    await openMain();
    fireEvent.click(within(panel()!).getByRole("tab", { name: /^Changes/ }));
    fireEvent.click(await within(panel()!).findByRole("button", { name: /^src\/main.ts/ }));
    const view = await screen.findByRole("region", { name: /^Changes in src\/main.ts/ });
    fireEvent.click(within(view).getByRole("button", { name: "Reveal in Files" }));
    await waitFor(() => expect(document.querySelector(".files-view")).not.toBeNull());
  });

  it("says when the work tree is clean, and Refresh asks again", async () => {
    const { d, wt } = seeded();
    start(d);
    await openMain();
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Changes" }));
    expect(await within(panel()!).findByText(/The work tree matches HEAD/)).toBeTruthy();
    const before = d.calls.filter((c) => c.call === "gitChanges").length;
    d.gitChanges.set(wt.id, { unstaged: [{ path: "README.md", status: "M", code: ".M", added: 1, removed: 1 }] });
    fireEvent.click(within(panel()!).getByRole("button", { name: "Refresh changes" }));
    expect(await within(panel()!).findByRole("button", { name: /^README.md, modified/ })).toBeTruthy();
    expect(d.calls.filter((c) => c.call === "gitChanges").length).toBe(before + 1);
  });

  it("refreshes when a file in the worktree changes", async () => {
    const { d, wt } = seeded();
    start(d);
    await openMain();
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Changes" }));
    await within(panel()!).findByText(/The work tree matches HEAD/);
    d.gitChanges.set(wt.id, { untracked: [{ path: "new.ts", status: "?", code: "??", added: 1 }] });
    act(() => void d.fs.put(`${REPO}/new.ts`, "x\n"));
    expect(await within(panel()!).findByRole("button", { name: /^new.ts, untracked/ }, { timeout: 2000 })).toBeTruthy();
  });

  it("switches with the sidebar's worktree: no data from the one before", async () => {
    const { d, wt } = withChanges();
    const other = d.addWorktree({ projectId: wt.projectId, path: "/home/dev/aven/workspaces/aven/fix-login", branch: "fix-login" });
    d.gitChanges.set(other.id, { unstaged: [{ path: "login.ts", status: "M", code: ".M", added: 4, removed: 2 }] });
    d.worktreeInfo.set(other.id, { branch: "fix-login", upstream: "origin/fix-login", ahead: 2, behind: 0, headSha: "abcdef1234567", headSubject: "Fix the login redirect" });
    start(d);
    await openMain();
    fireEvent.click(within(panel()!).getByRole("tab", { name: /^Changes/ }));
    expect(await within(panel()!).findByRole("button", { name: /^src\/main.ts/ })).toBeTruthy();

    fireEvent.click(within(sidebar()).getByText("fix-login"));
    await waitFor(() => expect(panel()!.querySelector(".ctx-scope")!.textContent).toBe("fix-login · aven · laptop"));
    // The tab is remembered; its content is this worktree's only.
    expect(within(panel()!).queryByRole("button", { name: /^src\/main.ts/ })).toBeNull();
    expect(await within(panel()!).findByRole("button", { name: /^login.ts, modified/ })).toBeTruthy();
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Info" }));
    expect(await within(panel()!).findByText("origin/fix-login")).toBeTruthy();
    expect(within(panel()!).getByText("2 ahead")).toBeTruthy();
  });
});

describe("Info tab", () => {
  it("has the worktree's facts, links its changes and removes a linked worktree", async () => {
    const { d, wt } = seeded();
    const other = d.addWorktree({ projectId: wt.projectId, path: "/home/dev/aven/workspaces/aven/fix-login", branch: "fix-login" });
    d.gitChanges.set(other.id, { staged: [{ path: "a.ts", status: "A", code: "A.", added: 2, removed: 0 }], untracked: [{ path: "b.ts", status: "?", code: "??", added: 1 }] });
    d.worktreeInfo.set(other.id, {
      branch: "fix-login",
      upstream: "origin/fix-login",
      ahead: 0,
      behind: 3,
      headSha: "abcdef1234567890",
      headSubject: "Fix the login redirect",
      headTimeUnixMs: BigInt(Date.now() - 5 * 60_000),
      remoteName: "origin",
      remoteUrl: "https://github.com/dev/aven.git",
    });
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    await screen.findByRole("tablist", { name: "Terminals" });
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Info" }));
    const body = within(panel()!).getByRole("tabpanel");
    const fact = (label: string) => within(body).getByText(label, { selector: "dt" }).nextElementSibling!.textContent;
    await within(body).findByText("Fix the login redirect");
    expect(fact("Project")).toBe("aven");
    expect(fact("Machine")).toBe("laptop");
    expect(fact("Branch")).toBe("fix-login");
    expect(fact("Upstream")).toBe("origin/fix-login3 behind");
    expect(fact("HEAD")).toContain("abcdef1");
    expect(fact("HEAD")).toContain("5 min ago");
    expect(fact("Path")).toContain(other.path);
    expect(fact("Checkout")).toBe("Linked worktree");
    expect(fact("Remote")).toBe("https://github.com/dev/aven.git");
    fireEvent.click(await within(body).findByRole("button", { name: "1 staged · 1 untracked" }));
    expect(within(panel()!).getByRole("tab", { selected: true }).textContent).toBe("Changes2");

    fireEvent.click(within(panel()!).getByRole("tab", { name: "Info" }));
    fireEvent.click(within(panel()!).getByRole("button", { name: "Remove worktree…" }));
    expect(await screen.findByRole("form", { name: "Remove worktree" })).toBeTruthy();
  });

  it("has no Remove on the main checkout, and says Detached HEAD", async () => {
    const { d, wt } = seeded();
    d.worktreeInfo.set(wt.id, { branch: "", headSha: wt.headSha, headSubject: "init" });
    start(d);
    await openMain();
    fireEvent.click(within(panel()!).getByRole("tab", { name: "Info" }));
    const body = within(panel()!).getByRole("tabpanel");
    expect(await within(body).findByText("Detached HEAD")).toBeTruthy();
    expect(within(body).getByText("Main checkout")).toBeTruthy();
    expect(within(body).queryByRole("button", { name: "Remove worktree…" })).toBeNull();
    expect(within(body).getByRole("button", { name: "Copy path" })).toBeTruthy();
  });
});
