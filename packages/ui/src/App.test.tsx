import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar, openPage } from "./test/nav.js";

function start(d: FakeDaemon, pickDirectory?: () => Promise<string | null>) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} pickDirectory={pickDirectory} />);
  return conn;
}

/** The + row's caption once el has focus (the row names the focused icon, with its state). */
function captionOf(el: HTMLElement): string {
  act(() => el.focus());
  return el.closest(".kind-row")?.querySelector(".kind-row-caption")?.textContent ?? "";
}

function seeded() {
  const d = new FakeDaemon();
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" },
    { id: "codex", displayName: "Codex", command: "codex", installed: false },
  ]);
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login", dirty: true });
  return { d, p, wt };
}

describe("App", () => {
  it("shows the empty state and adds a project with the folder picker", async () => {
    const d = new FakeDaemon();
    start(d, async () => "/src/picked");
    await screen.findByText("No projects yet");

    fireEvent.click(within(screen.getByRole("main")).getAllByRole("button", { name: "Add project…" }).at(-1)!);
    const form = within(await screen.findByRole("dialog", { name: "Add project" })).getByRole("form", { name: "Add existing folder" });
    fireEvent.click(within(form).getByRole("button", { name: "System dialog…" }));
    await waitFor(() => expect(within(form).getByLabelText("Repository path")).toHaveProperty("value", "/src/picked"));
    fireEvent.click(within(form).getByRole("button", { name: "Add project" }));

    // The project and its main checkout show up in the sidebar.
    await within(sidebar()).findByText("picked");
    await within(sidebar()).findByText("main");
    expect(screen.queryByText("No projects yet")).toBeNull();
  });

  it("shows add-project errors inline", async () => {
    const d = new FakeDaemon();
    start(d);
    await screen.findByText("No projects yet");
    fireEvent.click(within(screen.getByRole("main")).getAllByRole("button", { name: "Add project…" }).at(-1)!);
    const form = within(await screen.findByRole("dialog", { name: "Add project" })).getByRole("form", { name: "Add existing folder" });
    expect(within(form).queryByRole("button", { name: "System dialog…" })).toBeNull(); // no picker given
    fireEvent.change(within(form).getByLabelText("Repository path"), { target: { value: "relative/path" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add project" }));
    expect(await within(form).findByRole("alert")).toHaveProperty("textContent", "relative/path: not an absolute path");
  });

  it("stays usable against a daemon that implements nothing yet", async () => {
    const d = new FakeDaemon({
      unimplemented: ["listProjects", "listWorktrees", "listSessions", "listAgents", "listAgentKinds", "listAgentProfiles", "watchEvents", "addProject"],
    });
    start(d);
    expect(await screen.findAllByText(/not available yet/i)).not.toHaveLength(0);
    expect(screen.getByText("Home", { selector: "h1" })).toBeTruthy();
    openPage("Agents");
    const main = document.querySelector("main") as HTMLElement;
    expect(await within(main).findByText(/not available yet/i)).toBeTruthy();
  });

  it("creates a worktree from the project's + button in a modal, running setup", async () => {
    const { d, p } = seeded();
    start(d);
    fireEvent.click(await screen.findByRole("button", { name: "New worktree in aven" }));
    const dialog = screen.getByRole("dialog", { name: "New worktree in aven" });
    // Nothing inline in the sidebar any more, and no setup checkbox.
    expect(sidebar().contains(dialog)).toBe(false);
    expect(within(sidebar()).queryByRole("textbox")).toBeNull();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    expect(document.activeElement).toBe(name);
    expect((within(dialog).getByRole("textbox", { name: "Base" }) as HTMLInputElement).placeholder).toBe("main");
    fireEvent.change(name, { target: { value: "feat-x" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Base" }), { target: { value: "origin/main" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    // It opens the new worktree.
    expect(await screen.findByRole("heading", { name: "feat-x" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(d.callsOf("createWorktree")).toEqual([
      expect.objectContaining({ projectId: p.id, name: "feat-x", branch: "feat-x", baseRef: "origin/main", runSetup: true }),
    ]);
  });

  it("submits the New worktree modal with Enter and cancels it with Escape", async () => {
    const { d } = seeded();
    start(d);
    const plus = await screen.findByRole("button", { name: "New worktree in aven" });
    fireEvent.click(plus);
    let dialog = screen.getByRole("dialog", { name: "New worktree in aven" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "nope" } });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(d.callsOf("createWorktree")).toEqual([]);

    fireEvent.click(plus);
    dialog = screen.getByRole("dialog", { name: "New worktree in aven" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "feat-y" } });
    fireEvent.submit(name.closest("form")!);
    expect(await screen.findByRole("heading", { name: "feat-y" })).toBeTruthy();
    expect(d.callsOf("createWorktree")).toEqual([expect.objectContaining({ name: "feat-y", runSetup: true })]);
  });

  it("deletes a worktree from its sidebar row's right-click menu, asking for force when dirty", async () => {
    const { d, wt } = seeded();
    start(d);
    const row = (await within(sidebar()).findByText("fix-login")).closest("button")!;
    fireEvent.contextMenu(row);
    const menu = screen.getByRole("menu", { name: "Worktree fix-login" });
    const del = within(menu).getByRole("menuitem", { name: "Delete worktree…" });
    expect(del.classList.contains("danger")).toBe(true);
    fireEvent.click(del);
    const dialog = screen.getByRole("dialog", { name: "Delete worktree fix-login?" });
    expect(dialog.textContent).toContain("/w/fix-login");
    expect(dialog.textContent).toContain("Terminals and agents running in it stop");
    // Cancel has focus; the danger button waits for Force while there are uncommitted changes.
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    const remove = within(dialog).getByRole("button", { name: "Delete worktree" });
    expect(remove.classList.contains("danger")).toBe(true);
    expect(remove).toHaveProperty("disabled", true);
    fireEvent.click(within(dialog).getByLabelText(/Force/));
    expect(remove).toHaveProperty("disabled", false);
    fireEvent.click(remove);

    await waitFor(() => expect(d.worktrees.has(wt.id)).toBe(false));
    expect(d.callsOf("removeWorktree")).toEqual([expect.objectContaining({ worktreeId: wt.id, force: true, deleteBranch: false })]);
    await waitFor(() => expect(within(sidebar()).queryByText("fix-login")).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Cancel and Escape keep the worktree; the main checkout has no Delete; Shift+F10 opens the menu", async () => {
    const { d, wt } = seeded();
    start(d);
    const row = (await within(sidebar()).findByText("fix-login")).closest("button")!;
    row.focus();
    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    fireEvent.click(within(screen.getByRole("menu", { name: "Worktree fix-login" })).getByRole("menuitem", { name: "Delete worktree…" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Delete worktree fix-login?" })).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.contextMenu(row);
    fireEvent.click(within(screen.getByRole("menu", { name: "Worktree fix-login" })).getByRole("menuitem", { name: "Delete worktree…" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(d.callsOf("removeWorktree")).toEqual([]);
    expect(d.worktrees.has(wt.id)).toBe(true);

    fireEvent.contextMenu(within(sidebar()).getByText("main").closest("button")!);
    const mainMenu = screen.getByRole("menu", { name: "Worktree main" });
    expect(within(mainMenu).queryByRole("menuitem", { name: /Delete/ })).toBeNull();
  });

  it("the palette's Remove worktree… opens the same dialog; the strip and Info have no Remove", async () => {
    const { d, wt } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    await screen.findByRole("tablist", { name: "Terminals" });
    expect(screen.queryByRole("button", { name: "More worktree actions" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Remove worktree/ })).toBeNull();
    fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
    const input = await screen.findByRole("combobox", { name: "Search Aven" });
    fireEvent.change(input, { target: { value: "Remove worktree" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const dialog = await screen.findByRole("dialog", { name: "Delete worktree fix-login?" });
    fireEvent.click(within(dialog).getByLabelText(/Force/));
    fireEvent.click(within(dialog).getByLabelText(/Also delete branch/));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete worktree" }));
    await waitFor(() => expect(d.callsOf("removeWorktree")).toEqual([expect.objectContaining({ worktreeId: wt.id, force: true, deleteBranch: true })]));
    // Back to Home once it is gone.
    expect(await screen.findByRole("heading", { level: 1, name: "Home" })).toBeTruthy();
  });

  it("starts an agent with a prompt and opens its tab", async () => {
    const { d, wt } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    // The header has no Start agent button: the tab strip's + row holds it, its "…" the prompt.
    expect(screen.queryByRole("button", { name: "Start agent" })).toBeNull();
    const plus = await screen.findByRole("button", { name: "New tab" });
    await waitFor(() => expect(plus).toHaveProperty("disabled", false));
    fireEvent.click(plus);
    fireEvent.click(within(screen.getByRole("menu", { name: "New tab" })).getByRole("menuitem", { name: "Start with a prompt or profile…" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Start agent in fix-login" }));
    const codex = dialog.getByRole("option", { name: /Codex/ });
    expect(codex).toHaveProperty("disabled", true);
    expect(codex.textContent).toBe("Codex: not installed");
    expect(codex.getAttribute("title")).toMatch(/^codex is not on PATH/);

    fireEvent.change(dialog.getByRole("combobox", { name: "Agent" }), { target: { value: "claude-code" } });
    fireEvent.change(dialog.getByRole("textbox", { name: "First prompt (optional)" }), { target: { value: "fix the login bug" } });
    fireEvent.click(dialog.getByRole("button", { name: "Start" }));

    const tab = await screen.findByRole("tab", { name: /Claude Code/ });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.textContent).toContain("starting");
    expect(d.callsOf("startAgent")).toEqual([expect.objectContaining({ worktreeId: wt.id, kind: "claude-code", prompt: "fix the login bug" })]);

    // Status changes reach the tab through events.
    const agent = [...d.agents.values()][0]!;
    act(() => d.setAgentStatus(agent.id, AgentStatus.WORKING));
    await waitFor(() => expect(tab.textContent).toContain("working"));

    // Running sub-agents follow the status; a tool error while it works
    // gets no banner, a failed turn does.
    act(() => d.setAgentStatus(agent.id, AgentStatus.WORKING, "Bash failed: Exit code 1", { runningSubagents: 2 }));
    // The tab shows no status word for it; its accessible name and tooltip carry it.
    await waitFor(() => expect(tab.querySelector(".visually-hidden")?.textContent).toContain("working · 2 sub-agents"));
    expect(tab.querySelector(".tab-status")).toBeNull();
    expect(tab.getAttribute("title")).toContain("working · 2 sub-agents");
    expect(document.querySelector(".agent-banner")).toBeNull();
    // Idle or waiting, the detail is the agent's last message or question, which the terminal shows:
    // no banner over it, only the tab's tooltip.
    act(() => d.setAgentStatus(agent.id, AgentStatus.IDLE, "PR #156 has merged."));
    await waitFor(() => expect(tab.getAttribute("title")).toContain("PR #156 has merged."));
    expect(document.querySelector(".agent-banner")).toBeNull();
    expect(tab.querySelector(".tab-status")).toBeNull();
    act(() => d.setAgentStatus(agent.id, AgentStatus.NEEDS_INPUT, "Allow Bash(rm -rf build)?"));
    await waitFor(() => expect(tab.getAttribute("title")).toContain("Allow Bash(rm -rf build)?"));
    // Needs input is the one status the tab shows: it asks something of the user.
    expect(tab.querySelector(".tab-status")?.textContent).toBe("needs input");
    expect(document.querySelector(".agent-banner")).toBeNull();
    act(() => d.setAgentStatus(agent.id, AgentStatus.ERROR, "API Error: Rate limit reached", { runningSubagents: 1 }));
    await waitFor(() => expect(tab.querySelector(".visually-hidden")?.textContent).toContain("error · 1 sub-agent"));
    expect(tab.querySelector(".tab-status")).toBeNull();
    const banner = document.querySelector(".agent-banner")!;
    expect(banner.classList.contains("error")).toBe(true);
    expect(banner.textContent).toContain("API Error: Rate limit reached");
    expect(tab.getAttribute("title")).toContain("API Error: Rate limit reached");

    // The tab is named by the session's title once the agent has one, else by its kind.
    expect(tab.querySelector(".tab-title")?.textContent).toBe("Claude Code");
    act(() => d.setAgentStatus(agent.id, AgentStatus.IDLE, "", { title: "Fix the login bug" }));
    await waitFor(() => expect(tab.querySelector(".tab-title")?.textContent).toBe("Fix the login bug"));
    expect(screen.getByRole("button", { name: "Close Fix the login bug" })).toBeTruthy();
  });

  it("opens a shell with + and closes it after it exits", async () => {
    const { d } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    fireEvent.click(await screen.findByRole("button", { name: "New tab" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "New tab" })).getByRole("menuitem", { name: "Terminal" }));
    const tab = await screen.findByRole("tab", { name: /zsh/ });
    const session = [...d.sessions.values()].at(-1)!;

    act(() => d.exitSession(session.id, 2));
    await waitFor(() => expect(tab.textContent).toContain("exited 2"));
    expect(screen.getAllByText("[exited 2]")).not.toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Close zsh" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: /zsh/ })).toBeNull());
    expect(d.callsOf("killSession")).toEqual([expect.objectContaining({ sessionId: session.id, forget: true })]);
  });

  it("opens Terminal, Claude Code and Codex from the tab strip's +, Terminal focused", async () => {
    const { d, wt } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    const plus = await screen.findByRole("button", { name: "New tab" });
    await waitFor(() => expect(plus).toHaveProperty("disabled", false));
    fireEvent.click(plus);
    const row = screen.getByRole("menu", { name: "New tab" });
    const items = within(row).getAllByRole("menuitem");
    // Browser tab opens a tab in the worktree's browser pane (the strip has no separate browser button).
    expect(items.map((i) => i.getAttribute("aria-label"))).toEqual(["Terminal", "Claude Code", "Codex", "Browser tab", "Start with a prompt or profile…"]);
    // The products' own marks, from the one map (kinds/kindIcons.tsx); Terminal and Browser tab stay generic.
    expect(items.map((i) => i.querySelector("svg")?.getAttribute("data-brand") ?? null)).toEqual([null, "claude", "openai", null, null]);
    expect(document.activeElement).toBe(items[0]);
    expect(plus.getAttribute("aria-expanded")).toBe("true");
    // A missing CLI stays focusable but disabled, and says why.
    expect(items[2]!.getAttribute("aria-disabled")).toBe("true");
    // A caption under the icons names the focused one, so a first open is not a guess (decorative: the names say it).
    const caption = row.querySelector(".kind-row-caption")!;
    expect(caption.getAttribute("aria-hidden")).toBe("true");
    expect(caption.textContent).toBe("Terminal");
    fireEvent.keyDown(items[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(items[1]);
    expect(caption.textContent).toBe("Claude Code (skips permission prompts)");
    fireEvent.mouseOver(items[3]!);
    expect(caption.textContent).toBe("Browser tab");
    // A missing CLI is a disabled icon with a short caption; the detail is its description and native tooltip.
    expect(captionOf(items[2]!)).toBe("Codex: not installed");
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(items[2]!.getAttribute("aria-disabled")).toBe("true");
    expect(items[2]!.getAttribute("aria-description")).toMatch(/^Codex: not installed\. codex is not on PATH/);
    expect(items[2]!.getAttribute("title")).toMatch(/^codex is not on PATH/);
    expect(caption.textContent).toBe("Codex: not installed");
    fireEvent.click(items[2]!);
    expect(d.callsOf("startAgent")).toEqual([]);
    expect(captionOf(items[1]!)).toBe("Claude Code (skips permission prompts)");

    // Enter on Claude Code starts it in this worktree, with no argv from the client.
    fireEvent.click(items[1]!);
    expect(screen.queryByRole("menu", { name: "New tab" })).toBeNull();
    await waitFor(() => expect(d.callsOf("startAgent")).toEqual([expect.objectContaining({ worktreeId: wt.id, kind: "claude-code", prompt: "", argv: [] })]));
    const tab = await screen.findByRole("tab", { name: /Claude Code/ });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    // The product's mark before the name; no status dot, no shield: the name and tooltip say it skips prompts.
    expect(tab.querySelector(".dot")).toBeNull();
    expect(tab.querySelector("svg.lucide-shield-off")).toBeNull();
    expect(tab.querySelector('.tab-glyph:first-child > .brand-mark[data-brand="claude"]')).toBeTruthy();
    expect(tab.textContent).toContain("skips permission prompts");
    expect(tab.getAttribute("title")).toContain("Skips permission prompts");

    // Escape closes the row and gives focus back to the +.
    fireEvent.click(plus);
    fireEvent.keyDown(within(screen.getByRole("menu", { name: "New tab" })).getAllByRole("menuitem")[0]!, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "New tab" })).toBeNull();
    expect(document.activeElement).toBe(plus);
  });

  it("lists every agent CLI the machine detects in the + row, except shell", async () => {
    const { d } = seeded();
    d.setKinds([
      { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true },
      { id: "codex", displayName: "Codex", command: "codex", installed: true },
      { id: "gemini", displayName: "Gemini CLI", command: "gemini", installed: true },
      { id: "aider", displayName: "Aider", command: "aider", installed: false },
      { id: "shell", displayName: "Shell command", installed: true },
    ]);
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    const plus = await screen.findByRole("button", { name: "New tab" });
    await waitFor(() => expect(plus).toHaveProperty("disabled", false));
    fireEvent.click(plus);
    const items = within(screen.getByRole("menu", { name: "New tab" })).getAllByRole("menuitem");
    expect(items.map((i) => i.getAttribute("aria-label"))).toEqual(["Terminal", "Claude Code", "Codex", "Gemini CLI", "Aider", "Browser tab", "Start with a prompt or profile…"]);
    // Gemini CLI has its mark; an unknown kind keeps the generic Bot icon.
    expect(items[3]!.querySelector("svg")!.getAttribute("data-brand")).toBe("gemini");
    expect(items[4]!.querySelector("svg")!.getAttribute("data-brand")).toBeNull();
    expect(items[4]!.querySelector("svg")!.classList.contains("lucide-bot")).toBe(true);
    expect(captionOf(items[3]!)).toBe("Gemini CLI");
    expect(captionOf(items[4]!)).toMatch(/: not installed$/);
  });

  it("says Claude Code asks first in the + row when the machine setting is off", async () => {
    const { d } = seeded();
    d.skipPermissions = false;
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    const plus = await screen.findByRole("button", { name: "New tab" });
    await waitFor(() => expect(plus).toHaveProperty("disabled", false));
    fireEvent.click(plus);
    const claude = within(screen.getByRole("menu", { name: "New tab" })).getByRole("menuitem", { name: "Claude Code" });
    expect(captionOf(claude)).toBe("Claude Code");
  });

  it("says nothing about a connection that is fine, and only speaks up after a second of connecting", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { d } = seeded();
    const conn = fakeConnection(d);
    render(<App connection={conn} />);
    expect(document.querySelector(".conn-banner")).toBeNull();
    act(() => void vi.advanceTimersByTime(1100));
    expect(screen.getByText("Connecting to the Aven daemon…")).toBeTruthy();
    act(() => void conn.connect());
    await within(sidebar()).findByText("fix-login");
    expect(document.querySelector(".conn-banner")).toBeNull();
    expect(screen.queryByText(/^Connected$/)).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
    vi.useRealTimers();
  });

  it("re-lists after a reconnect", async () => {
    const { d, p } = seeded();
    const conn = start(d);
    await within(sidebar()).findByText("fix-login");
    act(() => conn.disconnect());
    // Only a lost link shows: a banner with the reason and Retry.
    const banner = (await screen.findByText("Not connected to the Aven daemon")).closest(".conn-banner") as HTMLElement;
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toContain("daemon went away");
    fireEvent.click(within(banner).getByRole("button", { name: "Retry" }));
    expect(conn.retries).toBe(1);
    d.silently(() => d.addWorktree({ projectId: p.id, path: "/w/while-away", branch: "while-away" }));
    act(() => void conn.connect());
    expect(await within(sidebar()).findByText("while-away")).toBeTruthy();
  });
});
