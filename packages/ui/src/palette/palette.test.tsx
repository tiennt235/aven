import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";

// ProfilesPanel's YAML tab loads Monaco, which does not run in jsdom.
vi.mock("../editor/CodeEditor.js", () => ({ default: () => <textarea aria-label="YAML editor" /> }));

afterEach(() => localStorage.clear());

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" },
    { id: "gemini", displayName: "Gemini CLI", command: "gemini", installed: false },
  ]);
  const p = d.addProject({ path: "/home/dev/src/aven" });
  const login = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const agent = d.addAgent({ worktreeId: login.id, kind: "claude-code", status: AgentStatus.NEEDS_INPUT, statusDetail: "Allow Bash(ls)?" });
  d.addProfile({ name: "reviewer", kind: "claude-code" });
  return { d, p, login, agent };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

/** Ctrl+K: jsdom's platform is not a Mac. */
const ctrlK = (target: Element = document.body) => fireEvent.keyDown(target, { key: "k", code: "KeyK", ctrlKey: true });
const palette = () => screen.getByRole("dialog", { name: "Command palette" });
const field = () => within(palette()).getByRole("combobox", { name: "Search Aven" });
const options = () => within(palette()).getAllByRole("option");
const active = () => options().find((o) => o.getAttribute("aria-selected") === "true")!;
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const key = (k: string) => fireEvent.keyDown(field(), { key: k });

async function ready() {
  await within(sidebar()).findByText("fix-login");
}

describe("Command palette", () => {
  it("opens on Ctrl+K with the field focused, closes on Escape and gives focus back", async () => {
    const { d } = seeded();
    start(d);
    await ready();
    const before = within(sidebar()).getByRole("button", { name: /^Home/ });
    before.focus();
    ctrlK(before);
    expect(document.activeElement).toBe(field());
    expect(field().getAttribute("aria-activedescendant")).toBe(active().id);
    // Empty query: actions and pages, no recent group yet.
    expect(within(palette()).getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual(expect.arrayContaining(["Actions", "Go to", "Worktrees", "Agents"]));
    expect(within(palette()).queryByRole("group", { name: "Recent" })).toBeNull();

    type("zzz");
    expect(within(palette()).getByText("Nothing matches “zzz”")).toBeTruthy();
    // Only the assistant is left to ask.
    expect(within(palette()).getAllByRole("option").map((o) => o.textContent)).toEqual(["Ask AVEN: zzz"]);
    key("Escape");
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
    expect(document.activeElement).toBe(before);
  });

  it("finds a worktree fuzzily, moves with arrows and opens it on Enter", async () => {
    const { d } = seeded();
    start(d);
    await ready();
    ctrlK();
    type("fxlg");
    expect(active().textContent).toContain("aven / fix-login");
    expect(within(palette()).getAllByRole("group")[0]!.getAttribute("aria-label")).toBe("Worktrees");
    // The matched characters are bold: f, x, l, g of "fix-login".
    expect([...active().querySelectorAll("b.palette-hit")].map((b) => b.textContent).join("")).toBe("fxlg");

    key("ArrowDown");
    expect(active().textContent).toContain("claude-code · aven / fix-login");
    key("ArrowUp");
    key("ArrowUp");
    // Wraps to the last result.
    expect(active()).toBe(options().at(-1));
    key("ArrowDown");
    expect(active().textContent).toContain("aven / fix-login");
    key("Enter");
    expect(await within(main()).findByRole("heading", { name: "fix-login" })).toBeTruthy();
  });

  it("reaches the worktree's Files tab, browser and Remove worktree", async () => {
    const { d } = seeded();
    start(d);
    await ready();
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    await screen.findByRole("heading", { level: 1, name: "fix-login" });
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    ctrlK();
    type("show browser");
    expect(active().textContent).toBe("Show browser");
    key("Enter");
    expect(await screen.findByRole("region", { name: "Browser" })).toBeTruthy();
    // Files: the one file explorer, the details' Files tab (the panel opens on it).
    ctrlK();
    type("files");
    expect(active().textContent).toBe("Files");
    key("Enter");
    const details = await screen.findByRole("complementary", { name: "Worktree details" });
    expect(within(details).getByRole("tab", { selected: true }).getAttribute("aria-label")).toBe("Files");
    ctrlK();
    type("remove worktree");
    expect(active().textContent).toBe("Remove worktree…");
    key("Enter");
    expect(await screen.findByRole("dialog", { name: "Delete worktree fix-login?" })).toBeTruthy();
  });

  it("lists recent items first when opened again", async () => {
    const { d } = seeded();
    start(d);
    await ready();
    ctrlK();
    type("settings");
    key("Enter");
    await within(main()).findByRole("heading", { name: "Settings", level: 1 });
    ctrlK();
    const recent = within(palette()).getByRole("group", { name: "Recent" });
    expect(within(recent).getAllByRole("option").map((o) => o.textContent)).toEqual(["Settings"]);
    expect(within(palette()).getAllByRole("group")[0]).toBe(recent);
  });

  it("says why an action cannot run, and Enter does nothing there", async () => {
    const { d } = seeded();
    start(d);
    await ready();
    ctrlK();
    type("start agent");
    expect(active().textContent).toContain("Start agent");
    expect(active().textContent).toContain("Open a worktree first");
    expect(active().getAttribute("aria-disabled")).toBe("true");
    key("Enter");
    expect(palette()).toBeTruthy();
    expect(d.callsOf("startAgent")).toEqual([]);
  });

  it("opens agents and runs actions: start an agent in the open worktree", async () => {
    const { d, login } = seeded();
    start(d);
    await ready();
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    await within(main()).findByRole("heading", { name: "fix-login" });

    // The worktree's terminal has focus there, and keeps Ctrl+K: start from the sidebar.
    within(sidebar()).getByRole("button", { name: /^Home/ }).focus();
    ctrlK();
    type("start agent");
    expect(active().textContent).toContain("Start agent in fix-login");
    key("Enter");
    const dialog = await screen.findByRole("dialog", { name: "Start agent in fix-login" });
    const kind = within(dialog).getByRole("combobox", { name: "Agent" }) as HTMLSelectElement;
    expect(document.activeElement).toBe(kind);
    expect([...kind.options].find((o) => o.value === "gemini")?.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "First prompt (optional)" }), { target: { value: "fix it" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(d.callsOf("startAgent")).toMatchObject([{ worktreeId: login.id, kind: "claude-code", prompt: "fix it" }]));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Start agent/ })).toBeNull());
  });

  it("is not opened by Ctrl+K inside a terminal on Linux and Windows", async () => {
    const { d } = seeded();
    start(d);
    await ready();
    const term = document.createElement("div");
    term.className = "xterm";
    const input = document.createElement("textarea");
    term.appendChild(input);
    document.body.appendChild(term);
    input.focus();
    ctrlK(input);
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
    term.remove();
  });

  it("opens from the sidebar's Search button and marks notifications read", async () => {
    const { d, agent } = seeded();
    start(d);
    await ready();
    act(() => d.setAgentStatus(agent.id, AgentStatus.ERROR, "exit 1"));
    await waitFor(() => expect(within(sidebar()).getByRole("button", { name: "Notifications, 1 unread" })).toBeTruthy());
    fireEvent.click(within(sidebar()).getByRole("button", { name: /^Search/ }));
    type("mark read");
    expect(active().textContent).toBe("Mark notifications read");
    key("Enter");
    await waitFor(() => expect(within(sidebar()).getByRole("button", { name: "Notifications" })).toBeTruthy());
  });
});

describe("Quick create", () => {
  const createMenu = () => {
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Create" }));
    return within(sidebar()).getByRole("menu", { name: "Create" });
  };

  it("lists real actions, disabled with the reason when they cannot run", async () => {
    const { d } = seeded();
    start(d);
    await ready();
    const menu = createMenu();
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "New worktree…",
      "Start agent…Open a worktree first",
      "New terminalOpen a worktree first",
      "Instant session…",
      "New agent profile…",
      "Add project…",
    ]);
    expect(items[1]!.hasAttribute("disabled")).toBe(true);
    expect(items[0]!.hasAttribute("disabled")).toBe(false);
    // Focus starts on the first enabled item; arrows skip disabled ones.
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[3]);
  });

  it("creates a worktree in the picked project with the existing form", async () => {
    const { d, p } = seeded();
    const other = d.addProject({ path: "/home/dev/src/dotfiles" });
    start(d);
    await ready();
    fireEvent.click(within(createMenu()).getByRole("menuitem", { name: "New worktree…" }));
    const dialog = await screen.findByRole("dialog", { name: "New worktree on laptop" });
    const project = within(dialog).getByRole("combobox", { name: "Project" }) as HTMLSelectElement;
    expect(project.value).toBe(p.id);
    fireEvent.change(project, { target: { value: other.id } });
    const form = within(dialog).getByRole("form", { name: "New worktree in dotfiles" });
    fireEvent.change(within(form).getByRole("textbox", { name: "Worktree name" }), { target: { value: "tidy" } });
    fireEvent.submit(form);
    expect(await within(main()).findByRole("heading", { name: "tidy" })).toBeTruthy();
    expect(d.callsOf("createWorktree")).toMatchObject([{ projectId: other.id, name: "tidy" }]);
  });

  it("opens a terminal in the open worktree", async () => {
    const { d, login } = seeded();
    start(d);
    await ready();
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    await within(main()).findByRole("heading", { name: "fix-login" });
    const before = d.callsOf("createSession").length;
    fireEvent.click(within(createMenu()).getByRole("menuitem", { name: "New terminal in fix-login" }));
    await waitFor(() => expect(d.callsOf("createSession").slice(before)).toMatchObject([{ worktreeId: login.id }]));
    const s = [...d.sessions.values()].at(-1)!;
    await waitFor(() => expect(document.querySelector(`.terminal-pane[data-session="${s.id}"]`)?.hasAttribute("hidden")).toBe(false));
  });

  it("says in the Start agent dialog that the agent skips permission prompts, while the machine setting is on", async () => {
    const { d, login } = seeded();
    d.setKinds([
      { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" },
      { id: "shell", displayName: "Shell command", installed: true },
    ]);
    start(d);
    await ready();
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    await within(main()).findByRole("heading", { name: "fix-login" });
    fireEvent.click(within(createMenu()).getByRole("menuitem", { name: "Start agent in fix-login…" }));
    const form = within(await screen.findByRole("form", { name: "Start agent" }));
    const line = "Skips permission prompts · change in Settings";
    expect(form.getByText(line)).toBeTruthy();
    // A kind without a skip flag shows no line.
    fireEvent.change(form.getByRole("combobox", { name: "Agent" }), { target: { value: "shell" } });
    expect(form.queryByText(line)).toBeNull();
    fireEvent.change(form.getByRole("combobox", { name: "Agent" }), { target: { value: "claude-code" } });
    fireEvent.click(form.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(d.callsOf("startAgent")).toMatchObject([{ worktreeId: login.id, kind: "claude-code" }]));
    // The request leaves the choice to the daemon.
    expect((d.callsOf("startAgent")[0] as { skipPermissions?: boolean }).skipPermissions).toBeUndefined();
  });

  it("shows no skip line in the Start agent dialog when the machine setting is off", async () => {
    const { d } = seeded();
    d.skipPermissions = false;
    start(d);
    await ready();
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    await within(main()).findByRole("heading", { name: "fix-login" });
    fireEvent.click(within(createMenu()).getByRole("menuitem", { name: "Start agent in fix-login…" }));
    const form = within(await screen.findByRole("form", { name: "Start agent" }));
    expect(form.queryByText("Skips permission prompts · change in Settings")).toBeNull();
  });

  it("opens Agents › Profiles with the New menu, and the instant-session menu", async () => {
    const { d } = seeded();
    start(d);
    await ready();
    fireEvent.click(within(createMenu()).getByRole("menuitem", { name: "New agent profile…" }));
    expect(within(main()).getByRole("tab", { name: "Profiles" }).getAttribute("aria-selected")).toBe("true");
    const menu = await screen.findByRole("menu", { name: "New profile" });
    await within(menu).findByRole("menuitem", { name: "Blank" });

    fireEvent.keyDown(menu, { key: "Escape" });
    fireEvent.click(within(createMenu()).getByRole("menuitem", { name: "Instant session…" }));
    expect(await screen.findByRole("menu", { name: "Start instant session" })).toBeTruthy();
  });
});
