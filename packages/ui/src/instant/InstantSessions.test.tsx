import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, SessionState, type CreateSessionRequest, type StartAgentRequest } from "@aven/protocol";
import { App } from "../App.js";
import { fabOffset } from "./InstantSessions.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { LAYOUT_KEY } from "./layout.js";

function seeded() {
  const d = new FakeDaemon();
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" },
    { id: "codex", displayName: "Codex", command: "codex", installed: false },
  ]);
  return d;
}

function start(d: FakeDaemon, pickDirectory?: () => Promise<string | null>) {
  const conn = fakeConnection(d);
  conn.connect();
  const r = render(<App connection={conn} pickDirectory={pickDirectory} />);
  return { conn, ...r };
}

const fab = () => screen.getByRole("button", { name: /^Instant session/ });
const win = () => document.querySelector<HTMLElement>(".instant-window");
const menu = () => screen.getByRole("menu", { name: "Start instant session" });

async function openMenu() {
  await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
  fireEvent.click(fab());
  return menu();
}

async function startTerminal(d: FakeDaemon) {
  fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: /Terminal/ }));
  await waitFor(() => expect(d.callsOf("createSession")).toHaveLength(1));
  return within(await screen.findByRole("dialog", { name: "Instant sessions" }));
}

/** Text the active terminal shows. */
function terminalText(): string {
  const pane = [...document.querySelectorAll<HTMLElement>(".instant-window .terminal-pane")].find((p) => !p.hidden);
  return pane?.querySelector(".xterm-rows")?.textContent ?? "";
}

beforeEach(() => localStorage.clear());

describe("instant sessions", () => {
  it("opens the menu, starts a terminal in the home folder, and types into it", async () => {
    const d = seeded();
    start(d);
    const m = await openMenu();
    // Installed agents are offered; missing ones are listed disabled with a hint.
    expect(within(m).getByRole("menuitem", { name: /Claude Code/ })).toHaveProperty("disabled", false);
    const codex = within(m).getByRole("menuitem", { name: /Codex/ });
    expect(codex).toHaveProperty("disabled", true);
    expect(codex.textContent).toContain("not installed: codex not on PATH");

    fireEvent.click(within(m).getByRole("menuitem", { name: /Terminal/ }));
    const w = within(await screen.findByRole("dialog", { name: "Instant sessions" }));
    expect(d.callsOf("createSession")).toEqual([expect.objectContaining({ instant: true, cwd: "", worktreeId: "" })]);
    const [s] = [...d.sessions.values()];
    expect(s!.instant).toBe(true);
    expect(s!.cwd).toBe("/home/dev");
    expect(w.getByRole("tab", { selected: true }).textContent).toContain("zsh");
    expect(w.getByText("~")).toBeTruthy(); // the folder for new sessions

    // Typing reaches the daemon session; its echo shows in the terminal.
    await waitFor(() => expect(terminalText()).toContain("$"));
    const input = document.querySelector<HTMLTextAreaElement>(".instant-window .xterm-helper-textarea")!;
    fireEvent.keyDown(input, { key: "l", keyCode: 76 });
    fireEvent.keyDown(input, { key: "s", keyCode: 83 });
    await waitFor(() => expect(d.callsOf("writeSession")).toHaveLength(2));
    await waitFor(() => expect(terminalText()).toContain("$ ls"));
    d.appendOutput(s!.id, "\r\nREADME.md  src\r\n");
    await waitFor(() => expect(terminalText()).toContain("README.md  src"));
  });

  it("opens the menu with Ctrl+Shift+`", async () => {
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    fireEvent.keyDown(window, { key: "`", code: "Backquote", ctrlKey: true, shiftKey: true });
    expect(menu()).toBeTruthy();
    // Focus moves into the menu; arrows move between its items.
    const items = within(menu()).getAllByRole("menuitem").filter((i) => !i.hasAttribute("disabled"));
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Start instant session" })).toBeNull();
  });

  it("starts Claude Code as an instant agent with its status badge", async () => {
    const d = seeded();
    start(d);
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: /Claude Code/ }));
    const w = within(await screen.findByRole("dialog", { name: "Instant sessions" }));
    const [req] = d.callsOf("startAgent") as StartAgentRequest[];
    expect(req).toMatchObject({ kind: "claude-code", instant: true, worktreeId: "", cwd: "" });
    const [agent] = [...d.agents.values()];
    expect(agent!.instant).toBe(true);
    await waitFor(() => expect(w.getByRole("tab", { selected: true }).textContent).toContain("Claude Code"));
    expect(w.getByRole("tab", { selected: true }).textContent).toContain("starting");

    act(() => d.setAgentStatus(agent!.id, AgentStatus.NEEDS_INPUT, "Claude needs your permission to use Bash"));
    await waitFor(() => expect(w.getByRole("tab", { selected: true }).textContent).toContain("needs input"));
    expect(w.getByText("Claude needs your permission to use Bash")).toBeTruthy();
  });

  it("minimizes into the button with a count of running sessions", async () => {
    const d = seeded();
    start(d);
    let w = await startTerminal(d);
    fireEvent.click(w.getByRole("button", { name: "New instant session" }));
    fireEvent.click(within(menu()).getByRole("menuitem", { name: /Terminal/ }));
    await waitFor(() => expect(w.getAllByRole("tab")).toHaveLength(2));

    fireEvent.click(w.getByRole("button", { name: "Minimize" }));
    expect(win()!.hidden).toBe(true);
    expect(within(fab()).getByLabelText("2 running").textContent).toBe("2");
    expect(JSON.parse(localStorage.getItem(LAYOUT_KEY)!)).toMatchObject({ minimized: true });

    // An exited session is not counted.
    act(() => d.exitSession([...d.sessions.keys()][0]!, 0));
    await waitFor(() => expect(within(fab()).getByLabelText("1 running")).toBeTruthy());

    fireEvent.click(fab());
    expect(win()!.hidden).toBe(false);
    w = within(win()!);
    expect(w.getAllByRole("tab")).toHaveLength(2);
    expect(within(fab()).queryByLabelText(/running/)).toBeNull();
  });

  it("asks before closing a running session: keep it in the background or stop it", async () => {
    const d = seeded();
    start(d);
    let w = await startTerminal(d);
    const [s] = [...d.sessions.values()];

    fireEvent.click(w.getByRole("button", { name: "Close zsh" }));
    const ask = w.getByRole("alertdialog", { name: "Session still running" });
    expect(ask.textContent).toContain("zsh is still running.");
    fireEvent.click(within(ask).getByRole("button", { name: "Keep running in background" }));
    expect(win()).toBeNull();
    expect(d.callsOf("killSession")).toHaveLength(0);
    expect(d.sessions.get(s!.id)!.state).toBe(SessionState.RUNNING);
    expect(within(fab()).getByLabelText("1 running")).toBeTruthy();

    // The kept session is listed again when the window reopens.
    fireEvent.click(fab());
    fireEvent.click(within(menu()).getByRole("menuitem", { name: /1 session running in background/ }));
    w = within(win()!);
    expect(w.getAllByRole("tab")).toHaveLength(1);

    fireEvent.click(w.getByRole("button", { name: "Close zsh" }));
    fireEvent.click(w.getByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(d.sessions.has(s!.id)).toBe(false));
    expect(d.callsOf("killSession")).toEqual([
      expect.objectContaining({ sessionId: s!.id, forget: false }),
      expect.objectContaining({ sessionId: s!.id, forget: true }),
    ]);
    expect(win()).toBeNull();
  });

  it("stops an instant agent through stop_agent", async () => {
    const d = seeded();
    start(d);
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: /Claude Code/ }));
    const w = within(await screen.findByRole("dialog", { name: "Instant sessions" }));
    const [agent] = [...d.agents.values()];
    fireEvent.click(await w.findByRole("button", { name: "Close Claude Code" }));
    fireEvent.click(w.getByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(d.callsOf("stopAgent")).toEqual([expect.objectContaining({ agentId: agent!.id })]));
    await waitFor(() => expect(d.sessions.has(agent!.sessionId)).toBe(false));
  });

  it("restores instant sessions minimized after a reload", async () => {
    const d = seeded();
    d.addProject({ path: "/src/aven" });
    const wt = [...d.worktrees.values()][0]!;
    d.addSession({ worktreeId: wt.id }, "worktree shell\r\n");
    const kept = d.addSession({ worktreeId: "", instant: true, cwd: "/home/dev/notes" }, "kept output\r\n");
    d.addAgent({ worktreeId: "", kind: "claude-code", instant: true, cwd: "/home/dev" });

    start(d);
    await waitFor(() => expect(d.callsOf("listSessions")).toContainEqual(expect.objectContaining({ instant: true })));
    await waitFor(() => expect(win()).not.toBeNull());
    expect(win()!.hidden).toBe(true);
    expect(within(fab()).getByLabelText("2 running")).toBeTruthy();

    fireEvent.click(fab());
    const w = within(win()!);
    const tabs = w.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual([expect.stringContaining("zsh"), expect.stringContaining("Claude Code")]);
    expect(tabs[0]!.getAttribute("title")).toContain("~/notes");
    fireEvent.click(tabs[0]!);
    await waitFor(() => expect(terminalText()).toContain("kept output"));
    expect(kept.instant).toBe(true);
  });

  it("persists dragging and resizing", async () => {
    const d = seeded();
    const { unmount } = start(d);
    await startTerminal(d);
    const el = win()!;
    // jsdom's 1024x768 viewport: the default window is 760x460 at (240, 224).
    expect(el.style.left).toBe("240px");
    expect(el.style.top).toBe("224px");

    const bar = el.querySelector(".instant-titlebar")!;
    fireEvent.pointerDown(bar, { button: 0, clientX: 400, clientY: 240, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientX: 360, clientY: 220, pointerId: 1 });
    fireEvent.pointerUp(bar, { clientX: 360, clientY: 220, pointerId: 1 });
    expect([el.style.left, el.style.top]).toEqual(["200px", "204px"]);

    const corner = el.querySelector('[data-edge="se"]')!;
    fireEvent.pointerDown(corner, { button: 0, clientX: 960, clientY: 664, pointerId: 2 });
    fireEvent.pointerMove(corner, { clientX: 990, clientY: 704, pointerId: 2 });
    fireEvent.pointerUp(corner, { clientX: 990, clientY: 704, pointerId: 2 });
    expect([el.style.width, el.style.height]).toEqual(["790px", "500px"]);
    expect(JSON.parse(localStorage.getItem(LAYOUT_KEY)!)).toMatchObject({ x: 200, y: 204, w: 790, h: 500, minimized: false });

    // Maximize and restore.
    fireEvent.click(within(el).getByRole("button", { name: "Maximize" }));
    expect(el.className).toContain("maximized");
    fireEvent.click(within(el).getByRole("button", { name: "Restore" }));
    expect(el.style.width).toBe("790px");

    // A new page (reload) puts the window where it was.
    unmount();
    start(d);
    await waitFor(() => expect(win()).not.toBeNull());
    const again = win()!;
    expect([again.style.left, again.style.top, again.style.width, again.style.height]).toEqual(["200px", "204px", "790px", "500px"]);
  });

  it("starts the next session in a folder from the desktop picker", async () => {
    const d = seeded();
    start(d, async () => "/home/dev/src/site");
    const w = await startTerminal(d);
    fireEvent.click(w.getByRole("button", { name: "Change folder…" }));
    await waitFor(() => expect(w.getByText("~/src/site")).toBeTruthy());
    fireEvent.click(w.getByRole("button", { name: "New instant session" }));
    fireEvent.click(within(menu()).getByRole("menuitem", { name: /Terminal/ }));
    await waitFor(() => expect(d.callsOf("createSession")).toHaveLength(2));
    expect((d.callsOf("createSession") as CreateSessionRequest[])[1]).toMatchObject({ instant: true, cwd: "/home/dev/src/site" });
  });

  it("takes a typed folder on the web", async () => {
    const d = seeded();
    start(d);
    const w = await startTerminal(d);
    fireEvent.click(w.getByRole("button", { name: "Change folder…" }));
    const form = w.getByRole("form", { name: "Folder for new sessions" });
    fireEvent.change(within(form).getByLabelText("Folder path"), { target: { value: "/tmp/work" } });
    fireEvent.click(within(form).getByRole("button", { name: "Use" }));
    expect(w.getByText("/tmp/work")).toBeTruthy();
    fireEvent.click(w.getByRole("button", { name: "New instant session" }));
    fireEvent.click(within(menu()).getByRole("menuitem", { name: /Claude Code/ }));
    await waitFor(() => expect(d.callsOf("startAgent")).toEqual([expect.objectContaining({ instant: true, cwd: "/tmp/work" })]));
  });

  it("opens an instant agent picked in the agents dashboard", async () => {
    const d = seeded();
    const a = d.addAgent({ worktreeId: "", kind: "claude-code", instant: true, cwd: "/home/dev" });
    start(d);
    await waitFor(() => expect(win()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    fireEvent.click(await screen.findByRole("button", { name: /claude-code/ }));
    await waitFor(() => expect(win()!.hidden).toBe(false));
    expect(within(win()!).getByRole("tab", { selected: true }).textContent).toContain("Claude Code");
    expect(a.instant).toBe(true);
  });

  it("moves the button left of an embedded browser view it would sit under", async () => {
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    expect(fab().parentElement!.style.right).toBe("");
    // A web view slot over the right half of jsdom's 1024x768 viewport.
    const slot = document.createElement("div");
    slot.className = "web-view-slot";
    slot.getBoundingClientRect = () => ({ left: 600, right: 1024, top: 100, bottom: 768, width: 424, height: 668, x: 600, y: 100, toJSON: () => ({}) });
    document.body.append(slot);
    await waitFor(() => expect(fab().parentElement!.style.right).toBe(`${1024 - 600 + 16}px`));
    slot.remove();
    await waitFor(() => expect(fab().parentElement!.style.right).toBe(""));
  });

  it("moves the button left of the worktree panel, and above a phone's bottom sheet", async () => {
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    const before = localStorage.getItem(LAYOUT_KEY);
    const panel = document.createElement("aside");
    panel.setAttribute("data-fab-avoid", "");
    let rect = { left: 1024 - 300, right: 1024, top: 0, bottom: 768 };
    panel.getBoundingClientRect = () => ({ ...rect, width: rect.right - rect.left, height: rect.bottom - rect.top, x: rect.left, y: rect.top, toJSON: () => ({}) });
    document.body.append(panel);
    await waitFor(() => expect(fab().parentElement!.style.right).toBe(`${300 + 16}px`));
    // A full-width sheet: no room beside it, so above it.
    rect = { left: 0, right: 1024, top: 768 - 400, bottom: 768 };
    await waitFor(() => expect(fab().parentElement!.style.bottom).toBe(`${400 + 16}px`));
    expect(fab().parentElement!.style.right).toBe("");
    panel.remove();
    await waitFor(() => expect(fab().parentElement!.getAttribute("style") ?? "").toBe(""));
    // Only the button moved: the window's saved place is untouched.
    expect(localStorage.getItem(LAYOUT_KEY)).toBe(before);
  });
});

describe("fabOffset", () => {
  it("stays in the corner when nothing is there, and clears every overlay it would sit under", () => {
    expect(fabOffset([], 1440, 900)).toEqual({ right: 20, bottom: 20 });
    // Something elsewhere does not move it.
    expect(fabOffset([{ left: 0, right: 300, top: 0, bottom: 900 }], 1440, 900)).toEqual({ right: 20, bottom: 20 });
    // A 340px panel, then a web view left of it: the button ends up left of both.
    expect(fabOffset([{ left: 1100, right: 1440, top: 40, bottom: 900 }, { left: 700, right: 1100, top: 40, bottom: 900 }], 1440, 900)).toEqual({ right: 756, bottom: 20 });
    // A phone's bottom sheet spans the width: above it.
    expect(fabOffset([{ left: 0, right: 390, top: 284, bottom: 844 }], 390, 844, 14)).toEqual({ right: 14, bottom: 576 });
  });
});
