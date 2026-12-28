import { beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, MachineState } from "@aven/protocol";
import { App } from "./App.js";
import { candidates } from "./knowledge/candidates.js";
import { focusRegion, loadNavPlace, loadNavPrefs, navShortcut, restoreView, waitingTab } from "./nav.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, sidebar, workspaceMenu } from "./test/nav.js";

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  return conn;
}

/** Two projects, aven (main, fix-login) and docs (main). */
function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  const aven = d.addProject({ path: "/src/aven" });
  const fix = d.addWorktree({ projectId: aven.id, path: "/w/fix-login", branch: "fix-login" });
  const docs = d.addProject({ path: "/src/docs" });
  return { d, aven, fix, docs };
}

const press = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);
const destinations = () => within(sidebar()).getByRole("navigation", { name: "Main" });
const h1 = () => within(main()).queryByRole("heading", { level: 1 })?.textContent;
/** The worktree shown: its header's title. */
const shownWorktree = () => document.querySelector(".worktree-view:not([hidden]) > h1")?.textContent;
/** The open worktree's facts: its sidebar row's tooltip (label, branch, path · sha). */
const shownFacts = () => document.querySelector('.sidebar [aria-current="page"]')?.getAttribute("title") ?? "";

beforeEach(() => localStorage.clear());

describe("navigation", () => {
  it("has Home, with the count of agents that need you, then Machines and Agent profiles; Ctrl+1..4 opens the pages, each with a way back", async () => {
    const { d, fix } = seeded();
    d.addAgent({ worktreeId: fix.id, kind: "claude-code", status: AgentStatus.NEEDS_INPUT, statusDetail: "Allow?" });
    start(d);
    await within(sidebar()).findByText("fix-login");
    const nav = destinations();
    const home = within(nav).getByRole("button", { name: "Home Needs you: 1 agent waiting for input" });
    expect(within(nav).getAllByRole("button")).toEqual([home, within(nav).getByRole("button", { name: "Machines" }), within(nav).getByRole("button", { name: "Agents" })]);
    expect(home.getAttribute("aria-current")).toBe("page");

    press({ key: "2", code: "Digit2", ctrlKey: true });
    await waitFor(() => expect(h1()).toBe("Projects"));
    expect(home.getAttribute("aria-current")).toBeNull();
    press({ key: "3", code: "Digit3", ctrlKey: true });
    await waitFor(() => expect(h1()).toBe("Agents"));
    press({ key: "4", code: "Digit4", ctrlKey: true });
    await waitFor(() => expect(h1()).toBe("Knowledge"));
    fireEvent.click(within(main()).getByRole("button", { name: "Back to Home" }));
    await waitFor(() => expect(h1()).toBe("Home"));
    press({ key: "3", code: "Digit3", ctrlKey: true });
    await waitFor(() => expect(h1()).toBe("Agents"));
    press({ key: "1", code: "Digit1", ctrlKey: true });
    await waitFor(() => expect(h1()).toBe("Home"));
  });

  it("counts knowledge drafts awaiting review on Home's Knowledge card", async () => {
    const { d } = seeded();
    const v = d.addVault({ name: "brain" });
    candidates.add(v.id, [
      { path: "a.md", markdown: "# A", append: false },
      { path: "b.md", markdown: "# B", append: false },
    ], { label: "pasted chat" });
    start(d);
    const card = () => within(main()).getByRole("region", { name: "Knowledge" });
    await waitFor(() => expect(card().textContent).toContain("2 candidates waiting for review"));
    act(() => candidates.reject(v.id, candidates.list(v.id)[0]!.id));
    expect(card().textContent).toContain("1 candidate waiting for review");
    // Knowledge opens on Review while drafts wait.
    fireEvent.click(within(card()).getByRole("button", { name: /Open Knowledge/ }));
    expect((await within(main()).findByRole("tab", { name: /Review/ })).getAttribute("aria-selected")).toBe("true");
  });

  it("opens a project's main checkout from the Projects page", async () => {
    const { d } = seeded();
    start(d);
    await within(destinations()).findByRole("button", { name: /^Home/ });
    press({ key: "2", code: "Digit2", ctrlKey: true });
    // The Projects page: expand docs, open its main checkout.
    const docs = await within(main()).findByRole("button", { name: "docs" });
    expect(docs.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(docs);
    expect(docs.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(within(main()).getByRole("button", { name: "main" }));
    await waitFor(() => expect(shownWorktree()).toBe("main"));
    // No breadcrumb: the page's own heading names the worktree.
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
    expect(within(main()).getByRole("heading", { level: 1 }).textContent).toBe("main");
  });

  it("moves to the previous and next worktree with Alt+Up/Down, skipping collapsed projects", async () => {
    const { d } = seeded();
    start(d);
    await within(sidebar()).findByText("fix-login");
    // Sidebar order: aven/main, aven/fix-login, docs/main.
    press({ key: "ArrowDown", altKey: true });
    await waitFor(() => expect(shownWorktree()).toBe("main"));
    expect(shownFacts()).toContain("aven");
    press({ key: "ArrowDown", altKey: true });
    await waitFor(() => expect(shownWorktree()).toBe("fix-login"));
    press({ key: "ArrowDown", altKey: true });
    await waitFor(() => expect(shownFacts()).toContain("docs"));
    press({ key: "ArrowDown", altKey: true }); // wraps around
    await waitFor(() => expect(shownFacts()).toContain("aven"));
    press({ key: "ArrowUp", altKey: true });
    await waitFor(() => expect(shownFacts()).toContain("docs"));

    // Collapse aven: its worktrees drop out of the order.
    fireEvent.click(within(sidebar()).getByRole("button", { name: "aven" }));
    press({ key: "ArrowDown", altKey: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(shownFacts()).toContain("docs");
  });

  it("reopens where it was after a restart: the worktree, then Home once that worktree is gone", async () => {
    const { d, fix } = seeded();
    start(d);
    await within(sidebar()).findByText("fix-login");
    press({ key: "ArrowDown", altKey: true });
    press({ key: "ArrowDown", altKey: true });
    await waitFor(() => expect(shownWorktree()).toBe("fix-login"));
    expect(loadNavPlace()).toMatchObject({ machine: "", view: { kind: "worktree", worktreeId: fix.id }, lastWorktree: { "": fix.id } });

    // Restart: a new page on the same daemon.
    cleanup();
    start(d);
    await waitFor(() => expect(shownWorktree()).toBe("fix-login"));

    cleanup();
    d.worktrees.delete(fix.id);
    start(d);
    await waitFor(() => expect(h1()).toBe("Home"));
    expect(loadNavPlace().view).toEqual({ kind: "home" });
  });

  it("waits for a remembered remote worktree while its machine connects", async () => {
    const host = new FakeDaemon({ hostname: "laptop" });
    const build = new FakeDaemon({ hostname: "build-01" });
    const rp = build.addProject({ path: "/srv/api" });
    const perf = build.addWorktree({ projectId: rp.id, path: "/srv/w/perf", branch: "perf" });
    const m = host.addMachine({ name: "build" }, build);
    host.setMachineState(m.id, MachineState.CONNECTING, "starting avend");
    localStorage.setItem("aven.nav.place", JSON.stringify({ machine: m.id, view: { kind: "worktree", worktreeId: perf.id }, tabs: {}, lastWorktree: { [m.id]: perf.id } }));
    start(host);
    await new Promise((r) => setTimeout(r, 150));
    expect(loadNavPlace().view).toEqual({ kind: "worktree", worktreeId: perf.id });
    act(() => host.setMachineState(m.id, MachineState.CONNECTED));
    await waitFor(() => expect(shownWorktree()).toBe("perf"));

    // A machine that stays disconnected: its Home.
    cleanup();
    host.setMachineState(m.id, MachineState.DISCONNECTED);
    start(host);
    await waitFor(() => expect(loadNavPlace().view).toEqual({ kind: "home" }));
    expect(loadNavPlace().machine).toBe(m.id);
  });

  it("is one Tab stop in the tree: arrows move, Right/Left expand, collapse and move between levels", async () => {
    const { d } = seeded();
    start(d);
    await within(sidebar()).findByText("fix-login");
    const tree = sidebar().querySelector("ul.tree") as HTMLElement;
    const rows = () => [...tree.querySelectorAll<HTMLElement>(".nav-row.project, .nav-row.board, .nav-row.worktree")];
    const tabStops = () => rows().filter((r) => r.tabIndex === 0);
    const project = (name: string) => within(tree).getByRole("button", { name });
    // Rows: aven, its board, aven/main, fix-login, docs, its board, docs/main.
    expect(rows()).toHaveLength(7);
    expect(tabStops()).toEqual([rows()[0]]);

    rows()[0]!.focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows()[1]);
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(rows()[6]);
    // The last focused row is now the tree's Tab stop.
    expect(tabStops()).toEqual([rows()[6]]);
    // Left from a worktree goes to its project; Left again collapses it.
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(project("docs"));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(project("docs").getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toHaveLength(5);
    // Right expands, then moves to the first row in it: the board.
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(project("docs").getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(rows()[5]);
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(rows()[0]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(rows()[6]);
  });

  it("remembers the collapsed sidebar and collapsed projects", async () => {
    const { d } = seeded();
    start(d);
    await within(sidebar()).findByText("fix-login");
    const aven = within(sidebar()).getByRole("button", { name: "aven" });
    expect(aven.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(aven);
    expect(within(sidebar()).queryByText("fix-login")).toBeNull();
    press({ key: "b", code: "KeyB", ctrlKey: true });
    expect(sidebar().classList.contains("collapsed")).toBe(true);
    expect(loadNavPrefs()).toMatchObject({ collapsed: true, closedProjects: [expect.stringMatching(/^\/.+/)] });

    cleanup();
    start(d);
    await waitFor(() => expect(sidebar().classList.contains("collapsed")).toBe(true));
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Expand sidebar" }));
    expect(sidebar().classList.contains("collapsed")).toBe(false);
    await within(sidebar()).findByText("docs");
    expect(within(sidebar()).getByRole("button", { name: "aven" }).getAttribute("aria-expanded")).toBe("false");
    expect(within(sidebar()).queryByText("fix-login")).toBeNull();
  });

  it("expands with Home, Machines and Agent profiles above the tree; Alt+Up/Down still walks worktrees on the rail", async () => {
    const { d } = seeded();
    start(d);
    await within(sidebar()).findByText("fix-login");
    expect(within(destinations()).getAllByRole("button").map((b) => b.textContent)).toEqual(["Home", "Machines", "Agents"]);
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Collapse sidebar" }));
    press({ key: "ArrowDown", altKey: true });
    await waitFor(() => expect(shownWorktree()).toBe("main"));
  });

  it("shows the tree in a flyout when the collapsed Projects icon gets focus, reachable by keyboard", async () => {
    const { d } = seeded();
    start(d);
    await within(sidebar()).findByText("fix-login");
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Collapse sidebar" }));
    expect(within(sidebar()).queryByText("fix-login")).toBeNull();
    // The rail: Home, Machines, Agent profiles, then the Projects icon that opens the tree (the expanded sidebar shows the tree itself).
    expect(within(destinations()).getAllByRole("button").map((b) => b.textContent)).toEqual(["Home", "Machines", "Agents", "Projects"]);

    const projects = within(destinations()).getByRole("button", { name: "Projects" });
    act(() => projects.focus());
    expect(projects.getAttribute("aria-expanded")).toBe("true");
    const flyout = within(sidebar()).getByRole("group", { name: "Projects" });
    // The flyout follows the button in the DOM, so Tab goes from one into the other.
    expect(projects.compareDocumentPosition(flyout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const row = within(flyout).getByRole("button", { name: /^fix-login/ });
    act(() => row.focus());
    expect(document.activeElement).toBe(row);
    expect(within(sidebar()).getByRole("group", { name: "Projects" })).toBe(flyout);

    fireEvent.keyDown(row, { key: "Escape" });
    expect(within(sidebar()).queryByRole("group", { name: "Projects" })).toBeNull();
    expect(document.activeElement).toBe(projects);

    // Open it again and pick a worktree.
    act(() => projects.blur());
    act(() => projects.focus());
    fireEvent.click(within(within(sidebar()).getByRole("group", { name: "Projects" })).getByRole("button", { name: /^fix-login/ }));
    await waitFor(() => expect(shownWorktree()).toBe("fix-login"));
  });

  it("switches machines in the workspace menu; Machines and Agent profiles sit under Home, Settings is the corner gear", async () => {
    const { d } = seeded();
    d.addMachine({ name: "build" }, new FakeDaemon({ hostname: "build-01" }));
    start(d);
    const menu = await workspaceMenu();
    const items = within(menu).getAllByRole("menuitemradio");
    expect(items.map((i) => i.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    // The menu only switches machines now.
    expect(within(menu).queryAllByRole("menuitem")).toEqual([]);
    fireEvent.keyDown(menu, { key: "Escape" });

    const nav = within(sidebar()).getByRole("navigation", { name: "Main" });
    expect(within(nav).getAllByRole("button").map((b) => b.textContent)).toEqual(["Home", "Machines", "Agents"]);
    fireEvent.click(within(nav).getByRole("button", { name: "Machines" }));
    await waitFor(() => expect(h1()).toBe("Machines"));
    expect(within(nav).getByRole("button", { name: "Machines" }).getAttribute("aria-current")).toBe("page");
    expect(within(main()).getByRole("heading", { name: "Daemon" })).toBeTruthy();
    fireEvent.click(within(nav).getByRole("button", { name: "Agents" }));
    await waitFor(() => expect(within(nav).getByRole("button", { name: "Agents" }).getAttribute("aria-current")).toBe("page"));
    expect(within(nav).getByRole("button", { name: "Machines" }).getAttribute("aria-current")).toBeNull();

    // The gear is the first control of the bottom row's last line, left of the workspace button.
    const gear = within(sidebar()).getByRole("button", { name: "Settings" });
    const row = gear.closest(".foot-row") as HTMLElement;
    expect(row.firstElementChild).toBe(gear);
    expect(within(row).getByRole("button", { name: /^Workspace:/ })).toBeTruthy();
    fireEvent.click(gear);
    await waitFor(() => expect(h1()).toBe("Settings"));
    expect(gear.getAttribute("aria-current")).toBe("page");
    // No transfers yet: no transfers button.
    expect(within(sidebar()).queryByRole("button", { name: /Transfers|copying/ })).toBeNull();
  });

  it("keeps the gear at the bottom of the collapsed rail", async () => {
    const { d } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByRole("button", { name: "Collapse sidebar" }));
    const gear = await within(sidebar()).findByRole("button", { name: "Settings" });
    expect((gear.closest(".foot-row") as HTMLElement).lastElementChild).toBe(gear);
    expect(within(sidebar()).getByRole("button", { name: "Machines" })).toBeTruthy();
    fireEvent.click(gear);
    await waitFor(() => expect(h1()).toBe("Settings"));
  });
});

describe("remembered place", () => {
  it("keeps views it knows, without one-shot requests, and drops broken entries", () => {
    // The Agents page had tabs (Runs, Profiles, Providers); a remembered tab opens the page.
    expect(restoreView({ kind: "agents", tab: "profiles", newProfile: 3 })).toEqual({ kind: "agents" });
    expect(restoreView({ kind: "agents", tab: "nope" })).toEqual({ kind: "agents" });
    expect(restoreView({ kind: "worktree" })).toBeNull();
    expect(restoreView({ kind: "knowledge", worktreeId: "w1" })).toEqual({ kind: "knowledge", worktreeId: "w1" });
    expect(restoreView({ kind: "files" })).toBeNull();
    localStorage.setItem("aven.nav.place", JSON.stringify({ machine: 4, view: { kind: "worktree" }, tabs: { "/w1": "s1", "/w2": 7 }, lastWorktree: [] }));
    expect(loadNavPlace()).toEqual({ machine: "", view: { kind: "home" }, tabs: { "/w1": "s1" }, lastWorktree: {} });
    localStorage.setItem("aven.nav.place", "{");
    expect(loadNavPlace()).toEqual({ machine: "", view: { kind: "home" }, tabs: {}, lastWorktree: {} });
  });
});

describe("navShortcut", () => {
  const key = (init: Partial<KeyboardEvent>) => ({ key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init });
  it("uses Cmd on macOS and Ctrl elsewhere", () => {
    expect(navShortcut(key({ code: "Digit3", metaKey: true }), true, false)).toEqual({ kind: "destination", to: "agents" });
    expect(navShortcut(key({ code: "Digit3", ctrlKey: true }), true, false)).toBeNull();
    expect(navShortcut(key({ code: "Digit1", ctrlKey: true }), false, false)).toEqual({ kind: "destination", to: "home" });
    expect(navShortcut(key({ code: "Digit5", ctrlKey: true }), false, false)).toBeNull();
  });

  it("opens the palette with Cmd/Ctrl+K, except Ctrl+K in a terminal off macOS", () => {
    expect(navShortcut(key({ code: "KeyK", metaKey: true }), true, true)).toEqual({ kind: "palette" });
    expect(navShortcut(key({ code: "KeyK", ctrlKey: true }), false, false)).toEqual({ kind: "palette" });
    // readline's kill-line keeps Ctrl+K in a focused terminal.
    expect(navShortcut(key({ code: "KeyK", ctrlKey: true }), false, true)).toBeNull();
    expect(navShortcut(key({ code: "KeyK", ctrlKey: true, shiftKey: true }), false, false)).toBeNull();
  });
  it("leaves Ctrl+B to a focused terminal off macOS", () => {
    expect(navShortcut(key({ code: "KeyB", ctrlKey: true }), false, true)).toBeNull();
    expect(navShortcut(key({ code: "KeyB", ctrlKey: true }), false, false)).toEqual({ kind: "toggle-sidebar" });
    expect(navShortcut(key({ code: "KeyB", metaKey: true }), true, true)).toEqual({ kind: "toggle-sidebar" });
  });
  it("searches files with Cmd/Ctrl+P and Cmd/Ctrl+Shift+F, leaving Ctrl+P to a focused terminal off macOS", () => {
    expect(navShortcut(key({ code: "KeyP", metaKey: true }), true, true)).toEqual({ kind: "find-file" });
    expect(navShortcut(key({ code: "KeyP", ctrlKey: true }), false, false)).toEqual({ kind: "find-file" });
    expect(navShortcut(key({ code: "KeyP", ctrlKey: true }), false, true)).toBeNull();
    expect(navShortcut(key({ code: "KeyF", ctrlKey: true, shiftKey: true }), false, true)).toEqual({ kind: "find-text" });
    expect(navShortcut(key({ code: "KeyF", metaKey: true, shiftKey: true }), true, false)).toEqual({ kind: "find-text" });
    expect(navShortcut(key({ code: "KeyF", ctrlKey: true }), false, false)).toBeNull();
  });
  it("maps Alt+Up/Down to the previous and next worktree", () => {
    expect(navShortcut(key({ key: "ArrowDown", altKey: true }), false, false)).toEqual({ kind: "worktree", dir: 1 });
    expect(navShortcut(key({ key: "ArrowUp", altKey: true }), true, true)).toEqual({ kind: "worktree", dir: -1 });
    expect(navShortcut(key({ key: "ArrowUp", altKey: true, shiftKey: true }), false, false)).toBeNull();
  });
});

describe("opening a worktree with a waiting agent", () => {
  const terminals = () => screen.getByRole("tablist", { name: "Terminals" });
  it("prefers the remembered tab when that agent is one of those waiting", () => {
    const a = (sessionId: string, status: AgentStatus, worktreeId = "w") => ({ sessionId, status, worktreeId });
    const agents = [a("s1", AgentStatus.NEEDS_INPUT), a("s2", AgentStatus.NEEDS_INPUT), a("s3", AgentStatus.WORKING), a("s4", AgentStatus.NEEDS_INPUT, "other")];
    expect(waitingTab(agents, "w")).toBe("s1");
    expect(waitingTab(agents, "w", "s2")).toBe("s2");
    expect(waitingTab(agents, "w", "s3")).toBe("s1");
    expect(waitingTab([a("s3", AgentStatus.WORKING)], "w", "s3")).toBeUndefined();
  });
  it("selects the agent that needs input, not the last tab used; with none waiting, the last tab used", async () => {
    const { d, fix } = seeded();
    const shell = d.addSession({ worktreeId: fix.id, title: "zsh" });
    const agent = d.addAgent({ worktreeId: fix.id, kind: "claude-code", status: AgentStatus.WORKING });
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    // The last tab used there is the shell.
    fireEvent.click(await within(terminals()).findByRole("tab", { name: /zsh/ }));
    await waitFor(() => expect(within(terminals()).getByRole("tab", { selected: true }).textContent).toContain("zsh"));
    expect(shell.id).toBeTruthy();
    // The agent asks for input: opening the worktree again (from Home, then the sidebar) lands on it.
    act(() => d.setAgentStatus(agent.id, AgentStatus.NEEDS_INPUT, "Allow?"));
    press({ code: "Digit1", key: "1", ctrlKey: true });
    await waitFor(() => expect(h1()).toBe("Home"));
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    await waitFor(() => expect(within(terminals()).getByRole("tab", { selected: true }).textContent).toContain("Claude Code"));
    // Once no agent waits, the last tab used (the shell) is back.
    fireEvent.click(within(terminals()).getByRole("tab", { name: /zsh/ }));
    press({ code: "Digit1", key: "1", ctrlKey: true });
    await waitFor(() => expect(h1()).toBe("Home"));
    act(() => d.setAgentStatus(agent.id, AgentStatus.WORKING));
    await within(destinations()).findByRole("button", { name: "Home" });
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    await waitFor(() => expect(within(terminals()).getByRole("tab", { selected: true }).textContent).toContain("zsh"));
  });
});

describe("F6 regions", () => {
  const key = (init: Partial<KeyboardEvent>) => ({ key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init });
  it("is F6 and Shift+F6, from a terminal too, on every platform", () => {
    expect(navShortcut(key({ key: "F6", code: "F6" }), false, true)).toEqual({ kind: "region", dir: 1 });
    expect(navShortcut(key({ key: "F6", code: "F6", shiftKey: true }), true, true)).toEqual({ kind: "region", dir: -1 });
    expect(navShortcut(key({ key: "F6", code: "F6", ctrlKey: true }), false, false)).toBeNull();
    expect(navShortcut(key({ key: "F6", code: "F6", altKey: true }), false, false)).toBeNull();
  });

  it("moves focus out of the terminal to the details panel, the status bar, the sidebar and back, skipping hidden ones", () => {
    document.body.innerHTML = `
      <div class="shell">
        <header class="mobile-bar"><button>Menu</button></header>
        <aside class="sidebar"><div role="tree"><div role="treeitem" tabindex="-1">a</div><div role="treeitem" tabindex="0">b</div></div></aside>
        <main class="main">
          <div role="tablist"><button role="tab" aria-selected="false">x</button><button role="tab" aria-selected="true">zsh</button></div>
          <div class="terminal-pane" hidden><textarea class="xterm-helper-textarea" aria-label="other"></textarea></div>
          <div class="terminal-pane"><textarea class="xterm-helper-textarea" aria-label="Terminal input"></textarea></div>
        </main>
        <aside class="ctx-panel"><button role="tab" aria-selected="false">Files</button><button role="tab" aria-selected="true">Changes</button></aside>
        <aside class="asst-panel" hidden><button>Send</button></aside>
        <footer class="statusbar"><button>Usage</button></footer>
      </div>`;
    const name = () => (document.activeElement as HTMLElement).getAttribute("aria-label") ?? document.activeElement!.textContent;
    // From nowhere: the page (its shown terminal, not the hidden one).
    focusRegion(1);
    expect(name()).toBe("Terminal input");
    // The terminal keeps Tab; F6 leaves it for the details panel's selected tab.
    focusRegion(1);
    expect(name()).toBe("Changes");
    // The hidden assistant is skipped.
    focusRegion(1);
    expect(name()).toBe("Usage");
    // Wraps to the sidebar's current row (the phone bar counts only on phones).
    focusRegion(1);
    expect(name()).toBe("b");
    // Shift+F6 goes back.
    focusRegion(-1);
    expect(name()).toBe("Usage");
    focusRegion(-1);
    focusRegion(-1);
    expect(name()).toBe("Terminal input");
    document.body.innerHTML = "";
  });

  it("is handled by the app: F6 moves focus into the page, Shift+F6 to the sidebar", async () => {
    const { d } = seeded();
    start(d);
    await within(sidebar()).findByText("fix-login");
    press({ key: "F6", code: "F6" });
    expect(main().contains(document.activeElement)).toBe(true);
    press({ key: "F6", code: "F6", shiftKey: true });
    expect(sidebar().contains(document.activeElement)).toBe(true);
  });
});
