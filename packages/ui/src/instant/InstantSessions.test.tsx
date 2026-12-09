import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, SessionState, type CreateSessionRequest, type StartAgentRequest } from "@aven/protocol";
import { App } from "../App.js";
import type { BrowserHost, WebTabEvent } from "../browserHost.js";
import { resetSettings, setSetting } from "../settings.js";
import { fabOffset } from "./InstantSessions.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { BROWSER_KEY, LAYOUT_KEY } from "./layout.js";

function seeded() {
  const d = new FakeDaemon();
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" },
    { id: "codex", displayName: "Codex", command: "codex", installed: false },
  ]);
  return d;
}

function start(d: FakeDaemon, pickDirectory?: () => Promise<string | null>, browserHost?: BrowserHost) {
  const conn = fakeConnection(d);
  conn.connect();
  const r = render(<App connection={conn} pickDirectory={pickDirectory} browserHost={browserHost} />);
  return { conn, ...r };
}

/** A BrowserHost that records calls and lets tests send tab events. */
function fakeBrowserHost() {
  const calls: { op: string; args: unknown[] }[] = [];
  const subs = new Set<(e: WebTabEvent) => void>();
  const rec =
    (op: string) =>
    (...args: unknown[]) =>
      void calls.push({ op, args });
  const host: BrowserHost = {
    create: rec("create"),
    navigate: rec("navigate"),
    back: rec("back"),
    forward: rec("forward"),
    reload: rec("reload"),
    toggleDevTools: rec("toggleDevTools"),
    close: rec("close"),
    setBounds: rec("setBounds"),
    onEvent: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
  };
  return { host, of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.args), emit: (e: WebTabEvent) => act(() => subs.forEach((cb) => cb(e))) };
}

/** The tooltip a control shows on keyboard focus. */
function tooltipOf(el: HTMLElement): string {
  act(() => el.focus());
  return [...document.querySelectorAll('[role="tooltip"]')].map((t) => t.textContent).join(" | ");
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

beforeEach(() => {
  localStorage.clear();
  resetSettings();
});

describe("instant sessions", () => {
  it("opens the menu, starts a terminal in the home folder, and types into it", async () => {
    const d = seeded();
    start(d);
    const m = await openMenu();
    // Installed agents are offered; missing ones are disabled (their tooltip says why).
    expect(within(m).getByRole("menuitem", { name: "Claude Code" }).getAttribute("aria-disabled")).toBeNull();
    expect(within(m).getByRole("menuitem", { name: "Codex" }).getAttribute("aria-disabled")).toBe("true");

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
    // The daemon adds the skip-permissions flag (its machine setting), not the client.
    expect(req).toMatchObject({ kind: "claude-code", instant: true, worktreeId: "", cwd: "", argv: [] });
    expect(req!.skipPermissions).toBeUndefined();
    const [agent] = [...d.agents.values()];
    expect(agent!.instant).toBe(true);
    await waitFor(() => expect(w.getByRole("tab", { selected: true }).textContent).toContain("Claude Code"));
    // The tab marks an agent that runs without asking.
    expect(within(w.getByRole("tab", { selected: true })).getByRole("img", { name: "skips prompts" })).toBeTruthy();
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

describe("instant new-tab row", () => {
  const names = (m: HTMLElement) => within(m).getAllByRole("menuitem").map((b) => b.getAttribute("aria-label"));

  it("shows icon buttons only, named and with tooltips; the browser one only on the desktop", async () => {
    const d = seeded();
    start(d);
    const m = await openMenu();
    // The web client has no embedded browser.
    expect(names(m)).toEqual(["Terminal", "Claude Code", "Codex"]);
    expect(m.textContent).toBe("");
    expect(tooltipOf(within(m).getByRole("menuitem", { name: "Terminal" }))).toBe("Terminal");
    expect(tooltipOf(within(m).getByRole("menuitem", { name: "Claude Code" }))).toBe("Claude Code (skips permission prompts)");
    expect(tooltipOf(within(m).getByRole("menuitem", { name: "Codex" }))).toBe("codex not on PATH");
  });

  it("offers a browser tab on the desktop", async () => {
    const bh = fakeBrowserHost();
    start(seeded(), undefined, bh.host);
    const m = await openMenu();
    expect(names(m)).toEqual(["Terminal", "Claude Code", "Codex", "Browser tab"]);
    expect(tooltipOf(within(m).getByRole("menuitem", { name: "Browser tab" }))).toBe("Browser tab");
  });

  it("disables the agents while their kinds load", async () => {
    const d = seeded();
    // Hold the kinds reply.
    const held: (() => void)[] = [];
    const handle = d.handle.bind(d);
    d.handle = (c, f) => (f.call.case === "listAgentKinds" ? void held.push(() => handle(c, f)) : handle(c, f));
    start(d);
    const m = await openMenu();
    for (const name of ["Claude Code", "Codex"]) {
      const b = within(m).getByRole("menuitem", { name });
      expect(b.getAttribute("aria-disabled")).toBe("true");
      expect(tooltipOf(b)).toBe("Checking…");
    }
    // A disabled button starts nothing.
    fireEvent.click(within(m).getByRole("menuitem", { name: "Claude Code" }));
    expect(d.callsOf("startAgent")).toHaveLength(0);
    expect(menu()).toBeTruthy();
    act(() => held.forEach((f) => f()));
    await waitFor(() => expect(within(menu()).getByRole("menuitem", { name: "Claude Code" }).getAttribute("aria-disabled")).toBeNull());
  });

  it("moves with arrows, Home and End and Tab; Escape and Tab out close it", async () => {
    const bh = fakeBrowserHost();
    start(seeded(), undefined, bh.host);
    const m = await openMenu();
    const b = within(m).getAllByRole("menuitem");
    expect(document.activeElement).toBe(b[0]);
    // Every button is in the Tab order, disabled ones too (they explain themselves).
    expect(b.every((x) => x.tabIndex === 0)).toBe(true);
    fireEvent.keyDown(b[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(b[1]);
    fireEvent.keyDown(b[1]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(b[2]); // Codex: not installed, still reachable
    fireEvent.keyDown(b[2]!, { key: "End" });
    expect(document.activeElement).toBe(b[3]);
    fireEvent.keyDown(b[3]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(b[0]);
    fireEvent.keyDown(b[0]!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(b[3]);
    fireEvent.keyDown(b[3]!, { key: "Home" });
    expect(document.activeElement).toBe(b[0]);
    fireEvent.keyDown(b[0]!, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Start instant session" })).toBeNull();
    expect(document.activeElement).toBe(fab());

    // Tab inside the row keeps it; Tab past the last button or Shift+Tab before the first closes it.
    fireEvent.click(fab());
    const again = within(menu()).getAllByRole("menuitem");
    fireEvent.keyDown(again[1]!, { key: "Tab" });
    expect(menu()).toBeTruthy();
    fireEvent.keyDown(again[0]!, { key: "Tab", shiftKey: true });
    expect(screen.queryByRole("menu", { name: "Start instant session" })).toBeNull();
    fireEvent.click(fab());
    fireEvent.keyDown(within(menu()).getAllByRole("menuitem")[3]!, { key: "Tab" });
    expect(screen.queryByRole("menu", { name: "Start instant session" })).toBeNull();
  });

  it("starts each kind; Codex has no extra arguments", async () => {
    const d = seeded();
    d.setKinds([
      { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" },
      { id: "codex", displayName: "Codex", command: "codex", installed: true, version: "0.9.0" },
    ]);
    start(d);
    const w = await startTerminal(d);
    for (const name of ["Claude Code", "Codex"]) {
      fireEvent.click(w.getByRole("button", { name: "New instant session" }));
      expect(tooltipOf(within(menu()).getByRole("menuitem", { name }))).toBe(`${name} (skips permission prompts)`);
      fireEvent.click(within(menu()).getByRole("menuitem", { name }));
      await waitFor(() => expect(w.getByRole("tab", { selected: true }).textContent).toContain(name));
    }
    expect((d.callsOf("startAgent") as StartAgentRequest[]).map((r) => [r.kind, r.argv])).toEqual([
      ["claude-code", []],
      ["codex", []],
    ]);
    expect([...d.agents.values()].map((a) => [a.kind, a.skipPermissions])).toEqual([
      ["claude-code", true],
      ["codex", true],
    ]);
  });

  it("starts Claude Code with its permission prompts when the machine setting is off", async () => {
    const d = seeded();
    d.skipPermissions = false;
    start(d);
    const m = await openMenu();
    expect(tooltipOf(within(m).getByRole("menuitem", { name: "Claude Code" }))).toBe("Claude Code");
    fireEvent.click(within(m).getByRole("menuitem", { name: "Claude Code" }));
    await waitFor(() => expect(d.callsOf("startAgent")).toHaveLength(1));
    const w = within(await screen.findByRole("dialog", { name: "Instant sessions" }));
    await waitFor(() => expect(w.getByRole("tab", { selected: true }).textContent).toContain("Claude Code"));
    expect([...d.agents.values()][0]!.skipPermissions).toBe(false);
    expect(within(w.getByRole("tab", { selected: true })).queryByRole("img", { name: "skips prompts" })).toBeNull();
  });

  it("shows a start error under the row", async () => {
    const d = seeded();
    d.unimplemented.add("createSession");
    start(d);
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Terminal" }));
    await waitFor(() => expect(within(menu()).getByRole("alert").textContent).toContain("Not available yet"));
  });
});

describe("instant browser tabs", () => {
  it("opens a blank tab with the address focused, names it from the page, and closes it without asking", async () => {
    const bh = fakeBrowserHost();
    const d = seeded();
    start(d, undefined, bh.host);
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Browser tab" }));
    const w = within(await screen.findByRole("dialog", { name: "Instant sessions" }));
    const [id, url] = (bh.of("create") as [string, string][])[0]!;
    expect(url).toBe("");
    expect(w.getByRole("tab", { selected: true }).textContent).toBe("New tab");
    expect(document.activeElement).toBe(w.getByRole("textbox", { name: "Address" }));
    expect(document.querySelector(".instant-window .web-view-slot")).not.toBeNull();

    // Only http and https open (the shell checks again).
    const address = w.getByRole("textbox", { name: "Address" });
    fireEvent.change(address, { target: { value: "javascript:alert(1)" } });
    fireEvent.submit(address.closest("form")!);
    expect(w.getByRole("alert").textContent).toContain("Only http and https");
    expect(bh.of("navigate")).toHaveLength(0);
    fireEvent.change(address, { target: { value: "localhost:5173" } });
    fireEvent.submit(address.closest("form")!);
    expect(bh.of("navigate")).toEqual([[id, "http://localhost:5173"]]);
    bh.emit({ type: "state", tabId: id!, url: "http://localhost:5173/", title: "", loading: false, canGoBack: false, canGoForward: false });
    await waitFor(() => expect(w.getByRole("tab", { selected: true }).textContent).toBe("localhost:5173"));
    bh.emit({ type: "state", tabId: id!, url: "http://localhost:5173/", title: "Vite App", loading: false, canGoBack: false, canGoForward: false });
    await waitFor(() => expect(w.getByRole("tab", { selected: true }).textContent).toBe("Vite App"));
    expect(JSON.parse(localStorage.getItem(BROWSER_KEY)!)).toEqual([{ url: "http://localhost:5173/", at: expect.any(Number) }]);

    // A terminal next to it: the tabs switch between the two bodies.
    fireEvent.click(w.getByRole("button", { name: "New instant session" }));
    fireEvent.click(within(menu()).getByRole("menuitem", { name: "Terminal" }));
    await waitFor(() => expect(w.getAllByRole("tab")).toHaveLength(2));
    expect(document.querySelector(".instant-window .web-view-slot")).toBeNull();
    fireEvent.click(w.getByRole("tab", { name: /Vite App/ }));
    expect(document.querySelector(".instant-window .web-view-slot")).not.toBeNull();

    fireEvent.click(w.getByRole("button", { name: "Close Vite App" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(bh.of("close")).toEqual([[id]]);
    await waitFor(() => expect(w.getAllByRole("tab")).toHaveLength(1));
    expect(localStorage.getItem(BROWSER_KEY)).toBeNull();
  });

  it("restores browser tabs after a reload, in their order, skipping unsafe addresses", async () => {
    localStorage.setItem(
      BROWSER_KEY,
      JSON.stringify([
        { url: "https://example.com/docs", at: 1 },
        { url: "file:///etc/passwd", at: 2 },
        { url: "", at: 3 },
      ]),
    );
    const bh = fakeBrowserHost();
    start(seeded(), undefined, bh.host);
    await waitFor(() => expect(win()).not.toBeNull());
    expect((bh.of("create") as [string, string][]).map(([, u]) => u)).toEqual(["https://example.com/docs", ""]);
    const tabs = within(win()!).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["example.com", "New tab"]);
    // The restored blank tab does not take focus.
    expect(document.activeElement?.getAttribute("aria-label")).not.toBe("Address");
  });

  it("has no browser tabs on the web", async () => {
    localStorage.setItem(BROWSER_KEY, JSON.stringify([{ url: "https://example.com/", at: 1 }]));
    start(seeded());
    await openMenu();
    expect(win()).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Browser tab" })).toBeNull();
  });
});
