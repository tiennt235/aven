import { sidebar } from "../test/nav.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, SessionState, type CreateSessionRequest, type StartAgentRequest } from "@aven/protocol";
import { App } from "../App.js";
import type { BrowserHost, WebTabEvent } from "../browserHost.js";
import { resetSettings, setSetting } from "../settings.js";
import { FAB_KEY, fabPosition, nearestCorner, placeAt } from "./fab.js";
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

/** The + row's caption once el has focus (the row names the focused icon, with its state). */
function captionOf(el: HTMLElement): string {
  act(() => el.focus());
  return el.closest(".kind-row")?.querySelector(".kind-row-caption")?.textContent ?? "";
}

const fab = () => screen.getByRole("button", { name: /^(New instant terminal|Show instant sessions|Hide instant sessions)$/ });
/** The button's left and top, as fab.ts placed it. */
const fabAt = () => [parseFloat(fab().parentElement!.style.left), parseFloat(fab().parentElement!.style.top)];
const rectOf = (r: { left: number; right: number; top: number; bottom: number }) =>
  ({ ...r, width: r.right - r.left, height: r.bottom - r.top, x: r.left, y: r.top, toJSON: () => ({}) }) as DOMRect;
/**
 * Lays out the window's frame the button keeps to (jsdom has none): the window's width, a status bar from
 * bottom down and, for a top above 0, a phone's top bar.
 */
function frame(r: { right: number; top: number; bottom: number }, get = () => r) {
  const width = Object.getOwnPropertyDescriptor(window, "innerWidth")!;
  Object.defineProperty(window, "innerWidth", { configurable: true, get: () => get().right });
  const bar = document.createElement("footer");
  bar.className = "statusbar";
  bar.getBoundingClientRect = () => rectOf({ left: 0, right: get().right, top: get().bottom, bottom: get().bottom + 24 });
  const top = document.createElement("header");
  top.className = "mobile-bar";
  top.getBoundingClientRect = () => rectOf({ left: 0, right: get().right, top: 0, bottom: get().top });
  document.body.append(bar, top);
  return {
    remove: () => {
      Object.defineProperty(window, "innerWidth", width);
      bar.remove();
      top.remove();
    },
  };
}
const win = () => document.querySelector<HTMLElement>(".instant-window");
const menu = () => screen.getByRole("menu", { name: "Start instant session" });

/** The button's menu (every kind, background sessions, Move to corner): a right-click, not a click. */
async function openMenu() {
  await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
  fireEvent.contextMenu(fab());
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

  it("a click opens a terminal at once, then shows and hides the window; no menu", async () => {
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    expect(fab().getAttribute("aria-label")).toBe("New instant terminal");
    expect(fab().hasAttribute("aria-haspopup")).toBe(false);
    fireEvent.click(fab());
    expect(screen.queryByRole("menu", { name: "Start instant session" })).toBeNull();
    await waitFor(() => expect(d.callsOf("createSession")).toEqual([expect.objectContaining({ instant: true })]));
    await screen.findByRole("dialog", { name: "Instant sessions" });
    // With a session, the button hides the window and shows it again; it starts nothing more.
    await waitFor(() => expect(fab().getAttribute("aria-label")).toBe("Hide instant sessions"));
    fireEvent.click(fab());
    expect(win()!.hidden).toBe(true);
    expect(fab().getAttribute("aria-label")).toBe("Show instant sessions");
    fireEvent.click(fab());
    expect(win()!.hidden).toBe(false);
    expect(d.callsOf("createSession")).toHaveLength(1);
    // The tooltip says where the rest went.
    expect(fab().getAttribute("title")).toContain("Right-click for more");
  });

  it("Ctrl+Shift+` does what a click does: a terminal when none runs", async () => {
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    fireEvent.keyDown(window, { key: "`", code: "Backquote", ctrlKey: true, shiftKey: true });
    expect(screen.queryByRole("menu", { name: "Start instant session" })).toBeNull();
    await waitFor(() => expect(d.callsOf("createSession")).toHaveLength(1));
    await screen.findByRole("dialog", { name: "Instant sessions" });
    fireEvent.keyDown(window, { key: "`", code: "Backquote", ctrlKey: true, shiftKey: true });
    expect(win()!.hidden).toBe(true);
  });

  it("right-click (or the context-menu key) opens the menu; arrows move between its items", async () => {
    const d = seeded();
    start(d);
    const m = await openMenu();
    const items = within(m).getAllByRole("menuitem").filter((i) => !i.hasAttribute("disabled"));
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Start instant session" })).toBeNull();
    expect(d.callsOf("createSession")).toHaveLength(0);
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
    // No status dot, shield or status word on the tab: its name and tooltip carry them.
    const tab = w.getByRole("tab", { selected: true });
    expect(tab.querySelector(".dot")).toBeNull();
    expect(tab.querySelector("svg.lucide-shield-off")).toBeNull();
    expect(tab.querySelector('.tab-glyph > .brand-mark[data-brand="claude"]')).toBeTruthy();
    expect(tab.querySelector(".tab-status")).toBeNull();
    expect(tab.getAttribute("aria-label") ?? tab.textContent).toContain("starting, skips permission prompts");
    expect(tab.getAttribute("title")).toContain("Skips permission prompts");

    act(() => d.setAgentStatus(agent!.id, AgentStatus.NEEDS_INPUT, "Claude needs your permission to use Bash"));
    // Needs input is the one status the tab shows.
    await waitFor(() => expect(w.getByRole("tab", { selected: true }).querySelector(".tab-status")?.textContent).toBe("needs input"));
    // The question is in the terminal itself: no banner over it, the tab's tooltip carries it.
    expect(w.queryByText("Claude needs your permission to use Bash")).toBeNull();
    expect(w.getByRole("tab", { selected: true }).getAttribute("title")).toContain("Claude needs your permission to use Bash");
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
    const ask = screen.getByRole("alertdialog", { name: "zsh is still running" });
    expect(ask.textContent).toContain("reopen it from the instant button's menu");
    fireEvent.click(within(ask).getByRole("button", { name: "Keep running in background" }));
    expect(win()).toBeNull();
    expect(d.callsOf("killSession")).toHaveLength(0);
    expect(d.sessions.get(s!.id)!.state).toBe(SessionState.RUNNING);
    expect(within(fab()).getByLabelText("1 running")).toBeTruthy();

    // The kept session is listed again when the window reopens.
    // A click shows it again (the right-click menu also lists it: "1 session running in background").
    fireEvent.click(fab());
    w = within(win()!);
    expect(w.getAllByRole("tab")).toHaveLength(1);

    fireEvent.click(w.getByRole("button", { name: "Close zsh" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop it" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(d.callsOf("stopAgent")).toEqual([expect.objectContaining({ agentId: agent!.id })]));
    await waitFor(() => expect(d.sessions.has(agent!.sessionId)).toBe(false));
  });

  it("follows Settings › Terminal: Don't ask again with Stop it stops the next close at once", async () => {
    const d = seeded();
    start(d);
    let w = await startTerminal(d);
    fireEvent.click(w.getByRole("button", { name: "New instant session" }));
    fireEvent.click(within(menu()).getByRole("menuitem", { name: /Terminal/ }));
    await waitFor(() => expect(w.getAllByRole("tab")).toHaveLength(2));
    const [a, b] = [...d.sessions.values()];

    fireEvent.click(w.getAllByRole("button", { name: "Close zsh" })[0]!);
    const ask = screen.getByRole("alertdialog", { name: "zsh is still running" });
    fireEvent.click(within(ask).getByRole("checkbox", { name: "Don't ask again" }));
    fireEvent.click(within(ask).getByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(d.sessions.has(a!.id)).toBe(false));

    w = within(win()!);
    fireEvent.click(w.getByRole("button", { name: "Close zsh" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(d.sessions.has(b!.id)).toBe(false));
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
    // jsdom's 1024x768 viewport: the default window is 760x460 at (240, 212): 96px left under it for the button.
    expect(el.style.left).toBe("240px");
    expect(el.style.top).toBe("212px");

    const bar = el.querySelector(".instant-titlebar")!;
    fireEvent.pointerDown(bar, { button: 0, clientX: 400, clientY: 240, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientX: 360, clientY: 220, pointerId: 1 });
    fireEvent.pointerUp(bar, { clientX: 360, clientY: 220, pointerId: 1 });
    expect([el.style.left, el.style.top]).toEqual(["200px", "192px"]);

    const corner = el.querySelector('[data-edge="se"]')!;
    fireEvent.pointerDown(corner, { button: 0, clientX: 960, clientY: 664, pointerId: 2 });
    fireEvent.pointerMove(corner, { clientX: 990, clientY: 704, pointerId: 2 });
    fireEvent.pointerUp(corner, { clientX: 990, clientY: 704, pointerId: 2 });
    expect([el.style.width, el.style.height]).toEqual(["790px", "500px"]);
    expect(JSON.parse(localStorage.getItem(LAYOUT_KEY)!)).toMatchObject({ x: 200, y: 192, w: 790, h: 500, minimized: false });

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
    expect([again.style.left, again.style.top, again.style.width, again.style.height]).toEqual(["200px", "192px", "790px", "500px"]);
  });

  it("has no folder bar; the next session starts in the folder picked in Settings › Instant sessions", async () => {
    const d = seeded();
    start(d, async () => "/home/dev/src/site");
    const w = await startTerminal(d);
    expect(w.queryByRole("button", { name: "Change folder…" })).toBeNull();
    expect(w.queryByText(/New sessions start in/)).toBeNull();
    // Settings, with the window still open: no reload in between.
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Settings" }));
    const section = await screen.findByRole("region", { name: "Instant sessions" });
    expect(within(section).getByText("~")).toBeTruthy();
    fireEvent.click(within(section).getByRole("button", { name: "Change folder…" }));
    await waitFor(() => expect(within(section).getByText("~/src/site")).toBeTruthy());
    fireEvent.click(w.getByRole("button", { name: "New instant session" }));
    fireEvent.click(within(menu()).getByRole("menuitem", { name: /Terminal/ }));
    await waitFor(() => expect(d.callsOf("createSession")).toHaveLength(2));
    expect((d.callsOf("createSession") as CreateSessionRequest[])[1]).toMatchObject({ instant: true, cwd: "/home/dev/src/site" });
    // Use home goes back to the home folder.
    fireEvent.click(within(section).getByRole("button", { name: "Use home" }));
    expect(within(section).getByText("~")).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Use home" })).toBeNull();
  });

  it("takes a typed folder in Settings on the web", async () => {
    const d = seeded();
    start(d);
    const w = await startTerminal(d);
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Settings" }));
    const section = await screen.findByRole("region", { name: "Instant sessions" });
    fireEvent.click(within(section).getByRole("button", { name: "Change folder…" }));
    const form = within(section).getByRole("form", { name: "Folder for new sessions" });
    fireEvent.change(within(form).getByLabelText("Folder path"), { target: { value: "/tmp/work" } });
    fireEvent.click(within(form).getByRole("button", { name: "Use" }));
    expect(within(section).getByText("/tmp/work")).toBeTruthy();
    fireEvent.click(w.getByRole("button", { name: "New instant session" }));
    fireEvent.click(within(menu()).getByRole("menuitem", { name: /Claude Code/ }));
    await waitFor(() => expect(d.callsOf("startAgent")).toEqual([expect.objectContaining({ instant: true, cwd: "/tmp/work" })]));
  });

  it("opens an instant agent picked in Home's Agents table", async () => {
    const d = seeded();
    const a = d.addAgent({ worktreeId: "", kind: "claude-code", instant: true, cwd: "/home/dev" });
    start(d);
    await waitFor(() => expect(win()).not.toBeNull());
    const table = await screen.findByRole("region", { name: "Agents" });
    fireEvent.click(await within(table).findByRole("button", { name: /^Open Claude Code/ }));
    await waitFor(() => expect(win()!.hidden).toBe(false));
    expect(within(win()!).getByRole("tab", { selected: true }).textContent).toContain("Claude Code");
    expect(a.instant).toBe(true);
  });

  it("moves the button left of an embedded browser view it would sit under", async () => {
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    // No laid-out <main> in jsdom: the viewport (1024x768) is the area.
    await waitFor(() => expect(fabAt()).toEqual([1024 - 16 - 46, 768 - 16 - 46]));
    const slot = document.createElement("div");
    slot.className = "web-view-slot";
    slot.getBoundingClientRect = () => rectOf({ left: 600, right: 1024, top: 100, bottom: 768 });
    document.body.append(slot);
    await waitFor(() => expect(fabAt()).toEqual([600 - 16 - 46, 768 - 16 - 46]));
    slot.remove();
    await waitFor(() => expect(fabAt()).toEqual([1024 - 16 - 46, 768 - 16 - 46]));
  });

  it("sits in the window's corner above the status bar, over the docked worktree details, and above a phone's bottom sheet", async () => {
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    // The window above the 24px status bar.
    const main = frame({ right: 1024, top: 0, bottom: 744 });
    await waitFor(() => expect(fabAt()).toEqual([1024 - 16 - 46, 744 - 16 - 46]));
    const before = localStorage.getItem(LAYOUT_KEY);
    // The docked details panel does not push it into the middle of the screen; its footer link pushes it up.
    const docked = document.createElement("aside");
    docked.className = "ctx-panel";
    docked.getBoundingClientRect = () => rectOf({ left: 1024 - 300, right: 1024, top: 0, bottom: 744 });
    const foot = document.createElement("div");
    foot.className = "ctx-foot";
    foot.getBoundingClientRect = () => rectOf({ left: 1024 - 300, right: 1024, top: 744 - 32, bottom: 744 });
    document.body.append(docked);
    await new Promise((r) => setTimeout(r, 800));
    expect(fabAt()).toEqual([1024 - 16 - 46, 744 - 16 - 46]);
    docked.append(foot);
    await waitFor(() => expect(fabAt()).toEqual([1024 - 16 - 46, 712 - 16 - 46]));
    foot.remove();
    // The Changes tab's commit box (message field and Commit button): above it, still at the window's right edge.
    const commit = document.createElement("form");
    commit.className = "chg-commit";
    commit.getBoundingClientRect = () => rectOf({ left: 1024 - 300, right: 1024, top: 744 - 112, bottom: 744 });
    docked.append(commit);
    await waitFor(() => expect(fabAt()).toEqual([1024 - 16 - 46, 632 - 16 - 46]));
    docked.remove();
    // A side panel that opts in (a web view, the assistant's sheet): beside it.
    const panel = document.createElement("aside");
    panel.setAttribute("data-fab-avoid", "");
    let rect = { left: 1024 - 300, right: 1024, top: 0, bottom: 744 };
    panel.getBoundingClientRect = () => rectOf(rect);
    document.body.append(panel);
    await waitFor(() => expect(fabAt()).toEqual([724 - 16 - 46, 744 - 16 - 46]));
    // A full-width sheet: no room beside it, so above it.
    rect = { left: 0, right: 1024, top: 744 - 400, bottom: 744 };
    await waitFor(() => expect(fabAt()).toEqual([1024 - 16 - 46, 344 - 16 - 46]));
    panel.remove();
    await waitFor(() => expect(fabAt()).toEqual([1024 - 16 - 46, 744 - 16 - 46]));
    // Only the button moved: the window's saved place is untouched.
    expect(localStorage.getItem(LAYOUT_KEY)).toBe(before);
    main.remove();
  });

  it("stays where a drag drops it, saved as an offset from the nearest corner, and a drag does not open the menu", async () => {
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    const main = frame({ right: 1024, top: 40, bottom: 744 });
    await waitFor(() => expect(fabAt()).toEqual([962, 682]));
    const captured: number[] = [];
    const proto = HTMLElement.prototype as { setPointerCapture?: (id: number) => void; releasePointerCapture?: (id: number) => void };
    const had = [proto.setPointerCapture, proto.releasePointerCapture];
    proto.setPointerCapture = (id: number) => void captured.push(id);
    proto.releasePointerCapture = () => undefined;
    // A short drag that ends in the same quarter of the window: it stays there (it used to snap back to the corner).
    fireEvent.pointerDown(fab(), { button: 0, clientX: 980, clientY: 700, pointerId: 6 });
    // The pointer is captured on press: a quick drag whose first move leaves the button still drags it.
    expect(captured).toEqual([6]);
    fireEvent.pointerMove(fab(), { clientX: 880, clientY: 650, pointerId: 6 });
    expect(fab().parentElement!.classList.contains("dragging")).toBe(true);
    expect(fabAt()).toEqual([862, 632]);
    fireEvent.pointerUp(fab(), { clientX: 880, clientY: 650, pointerId: 6 });
    // The click that ends a drag starts nothing.
    fireEvent.click(fab());
    expect(d.callsOf("createSession")).toHaveLength(0);
    await waitFor(() => expect(fabAt()).toEqual([862, 632]));
    expect(JSON.parse(localStorage.getItem(FAB_KEY)!)).toEqual({ corner: "br", dx: 1024 - 46 - 862, dy: 744 - 46 - 632 });
    // Across the window: the offset is from the corner now nearest (top left).
    fireEvent.pointerDown(fab(), { button: 0, clientX: 880, clientY: 650, pointerId: 7 });
    fireEvent.pointerMove(fab(), { clientX: 400, clientY: 200, pointerId: 7 });
    fireEvent.pointerUp(fab(), { clientX: 400, clientY: 200, pointerId: 7 });
    fireEvent.click(fab());
    await waitFor(() => expect(fabAt()).toEqual([382, 182]));
    expect(JSON.parse(localStorage.getItem(FAB_KEY)!)).toEqual({ corner: "tl", dx: 382, dy: 182 - 40 });
    // The right-click menu opens below the button; no corner is checked, since it is not in one.
    fireEvent.contextMenu(fab());
    expect(menu()).toBeTruthy();
    expect(fab().parentElement!.classList.contains("fab-tl")).toBe(true);
    fireEvent.click(within(menu()).getByRole("menuitem", { name: /Move to corner/ }));
    expect(within(menu()).getAllByRole("menuitemradio").filter((i) => i.getAttribute("aria-checked") === "true")).toHaveLength(0);
    // A small wobble is a click, not a drag.
    fireEvent.keyDown(within(menu()).getAllByRole("menuitem")[0]!, { key: "Escape" });
    fireEvent.pointerDown(fab(), { button: 0, clientX: 400, clientY: 200, pointerId: 8 });
    fireEvent.pointerMove(fab(), { clientX: 402, clientY: 201, pointerId: 8 });
    fireEvent.pointerUp(fab(), { clientX: 402, clientY: 201, pointerId: 8 });
    fireEvent.click(fab());
    await waitFor(() => expect(d.callsOf("createSession")).toHaveLength(1));
    // Dropped past the window's edge: kept inside it, above the status bar.
    fireEvent.pointerDown(fab(), { button: 0, clientX: 400, clientY: 200, pointerId: 9 });
    fireEvent.pointerMove(fab(), { clientX: -300, clientY: 2000, pointerId: 9 });
    expect(fabAt()).toEqual([0, 744 - 46]);
    fireEvent.pointerUp(fab(), { clientX: -300, clientY: 2000, pointerId: 9 });
    await waitFor(() => expect(fabAt()).toEqual([0, 744 - 46]));
    expect(JSON.parse(localStorage.getItem(FAB_KEY)!)).toEqual({ corner: "bl", dx: 0, dy: 0 });
    [proto.setPointerCapture, proto.releasePointerCapture] = had;
    main.remove();
  });

  it("keeps a dropped place across a reload and window resizes, clamped inside the window", async () => {
    localStorage.setItem(FAB_KEY, JSON.stringify({ corner: "br", dx: 300, dy: 120 }));
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    let area = { right: 1024, top: 40, bottom: 744 };
    const main = frame(area, () => area);
    await waitFor(() => expect(fabAt()).toEqual([1024 - 300 - 46, 744 - 120 - 46]));
    // Wider and shorter: the same distance from the bottom-right corner.
    area = { right: 1440, top: 40, bottom: 600 };
    act(() => void window.dispatchEvent(new Event("resize")));
    await waitFor(() => expect(fabAt()).toEqual([1440 - 300 - 46, 600 - 120 - 46]));
    // Narrower than the offset: clamped to the window's left edge, not lost off screen.
    area = { right: 320, top: 40, bottom: 744 };
    act(() => void window.dispatchEvent(new Event("resize")));
    await waitFor(() => expect(fabAt()).toEqual([0, 744 - 120 - 46]));
    // Back to the first size: back to the same spot (the saved offset did not change).
    area = { right: 1024, top: 40, bottom: 744 };
    act(() => void window.dispatchEvent(new Event("resize")));
    await waitFor(() => expect(fabAt()).toEqual([1024 - 300 - 46, 744 - 120 - 46]));
    expect(JSON.parse(localStorage.getItem(FAB_KEY)!)).toEqual({ corner: "br", dx: 300, dy: 120 });
    main.remove();
  });

  it("moves by arrow keys from its menu until Enter", async () => {
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    const main = frame({ right: 1024, top: 40, bottom: 744 });
    await waitFor(() => expect(fabAt()).toEqual([962, 682]));
    fireEvent.contextMenu(fab());
    fireEvent.click(within(menu()).getByRole("menuitem", { name: "Move with arrow keys" }));
    expect(screen.queryByRole("menu", { name: "Start instant session" })).toBeNull();
    expect(document.activeElement).toBe(fab());
    expect(fab().getAttribute("aria-description")).toMatch(/arrow keys move the button/);
    expect(fab().parentElement!.querySelector(".instant-fab-hint")!.textContent).toBe("Arrow keys move it · Enter when done");
    fireEvent.keyDown(fab(), { key: "ArrowLeft" });
    await waitFor(() => expect(fabAt()).toEqual([962 - 16, 682]));
    fireEvent.keyDown(fab(), { key: "ArrowUp", shiftKey: true });
    await waitFor(() => expect(fabAt()).toEqual([962 - 16, 682 - 64]));
    // Down past the bottom: clamped above the status bar.
    fireEvent.keyDown(fab(), { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(fab(), { key: "ArrowDown", shiftKey: true });
    await waitFor(() => expect(fabAt()).toEqual([962 - 16, 744 - 46]));
    expect(JSON.parse(localStorage.getItem(FAB_KEY)!)).toEqual({ corner: "br", dx: 32, dy: 0 });
    // Enter ends the move and starts nothing; arrows no longer move it.
    fireEvent.keyDown(fab(), { key: "Enter" });
    expect(fab().hasAttribute("aria-description")).toBe(false);
    fireEvent.keyDown(fab(), { key: "ArrowLeft" });
    await new Promise((r) => setTimeout(r, 50));
    expect(fabAt()).toEqual([962 - 16, 744 - 46]);
    expect(d.callsOf("createSession")).toHaveLength(0);
    // Reset position: the bottom-right corner again.
    fireEvent.contextMenu(fab());
    fireEvent.click(within(menu()).getByRole("menuitem", { name: "Reset position" }));
    await waitFor(() => expect(fabAt()).toEqual([962, 682]));
    main.remove();
  });

  it("goes below the page header and the terminal tab strip in a top corner, and below the sidebar's brand row on the left", async () => {
    localStorage.setItem(FAB_KEY, JSON.stringify({ corner: "tr", dx: 16, dy: 16 }));
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    const main = frame({ right: 1024, top: 52, bottom: 744 });
    const header = document.createElement("header");
    header.className = "main-header";
    header.getBoundingClientRect = () => rectOf({ left: 240, right: 1024, top: 52, bottom: 96 });
    const strip = document.createElement("div");
    strip.className = "wt-tabbar";
    strip.getBoundingClientRect = () => rectOf({ left: 240, right: 1024, top: 96, bottom: 128 });
    document.body.append(header, strip);
    await waitFor(() => expect(fabAt()).toEqual([1024 - 16 - 46, 128 + 16]));
    // Top left: the header starts right of the sidebar, but the button goes below, never into the sidebar.
    fireEvent.contextMenu(fab());
    fireEvent.click(within(menu()).getByRole("menuitem", { name: /Move to corner/ }));
    fireEvent.click(within(menu()).getByRole("menuitemradio", { name: "Top left" }));
    const brand = document.createElement("div");
    brand.className = "sidebar";
    brand.innerHTML = '<div class="brand"></div>';
    (brand.firstElementChild as HTMLElement).getBoundingClientRect = () => rectOf({ left: 0, right: 240, top: 52, bottom: 100 });
    document.body.append(brand);
    await waitFor(() => expect(fabAt()).toEqual([16, 100 + 16]));
    brand.remove();
    header.remove();
    strip.remove();
    main.remove();
  });

  it("keeps the saved corner after a reload, inside the window as it resizes", async () => {
    localStorage.setItem(FAB_KEY, JSON.stringify({ corner: "tr", dx: 16, dy: 16 }));
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    let area = { right: 1024, top: 40, bottom: 744 };
    const main = frame(area, () => area);
    await waitFor(() => expect(fabAt()).toEqual([1024 - 16 - 46, 40 + 16]));
    // The window narrows: the button follows the area's right edge.
    area = { right: 700, top: 40, bottom: 500 };
    act(() => void window.dispatchEvent(new Event("resize")));
    await waitFor(() => expect(fabAt()).toEqual([700 - 16 - 46, 56]));
    // An area smaller than the button: it still stays inside it.
    area = { right: 30, top: 40, bottom: 60 };
    act(() => void window.dispatchEvent(new Event("resize")));
    await waitFor(() => expect(fabAt()).toEqual([0, 40]));
    main.remove();
  });

  it("moves to a corner and back from the button's menu, by keyboard or right-click", async () => {
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    fireEvent.contextMenu(fab());
    const m = within(menu());
    const move = m.getByRole("menuitem", { name: /Move to corner/ });
    expect(move.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(move);
    expect(m.getAllByRole("menuitemradio").map((i) => [i.textContent, i.getAttribute("aria-checked")])).toEqual([
      ["Top left", "false"],
      ["Top right", "false"],
      ["Bottom left", "false"],
      ["Bottom right", "true"],
    ]);
    // The checked corner carries a check mark, not only a weight.
    expect(m.getByRole("menuitemradio", { name: "Bottom right" }).querySelector("svg")).toBeTruthy();
    expect(m.getByRole("menuitemradio", { name: "Top left" }).querySelector("svg")).toBeNull();
    fireEvent.click(m.getByRole("menuitemradio", { name: "Bottom left" }));
    // The menu closes: the button moves away from under it.
    expect(screen.queryByRole("menu", { name: "Start instant session" })).toBeNull();
    await waitFor(() => expect(fabAt()).toEqual([16, 768 - 16 - 46]));
    expect(JSON.parse(localStorage.getItem(FAB_KEY)!).corner).toBe("bl");
    fireEvent.contextMenu(fab());
    fireEvent.click(within(menu()).getByRole("menuitem", { name: "Reset position" }));
    await waitFor(() => expect(fabAt()).toEqual([1024 - 16 - 46, 768 - 16 - 46]));
    expect(localStorage.getItem(FAB_KEY)).toBeNull();
    // Keyboard (the context-menu key): Move to corner opens the four corners in place.
    fireEvent.contextMenu(fab());
    fireEvent.click(within(menu()).getByRole("menuitem", { name: /Move to corner/ }));
    expect(within(menu()).getAllByRole("menuitemradio")).toHaveLength(4);
  });
});

/** The host with one instant terminal, and "delulu" connected, running Claude Code machine-wide (instant; a template run there would be a bot, listed under Agents instead). */
function withRemote() {
  const d = seeded();
  const remote = new FakeDaemon({ hostname: "delulu" });
  remote.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" }]);
  const agent = remote.addAgent({ worktreeId: "", kind: "claude-code", instant: true, cwd: "/home/ops", status: AgentStatus.WORKING }, "freeing memory\r\n");
  // The two daemons number their sessions alike: the same id on this computer.
  const own = d.addSession({ worktreeId: "", instant: true, cwd: "/home/dev", title: "zsh", id: agent.sessionId, createdAtUnixMs: BigInt(Date.now() + 60_000) });
  const m = d.addMachine({ name: "delulu", target: { case: "ssh", value: { host: "delulu" } } }, remote);
  d.connectMachine(m.id);
  return { d, own, remote, agent, machine: m };
}
const tabNames = () => within(win()!).getAllByRole("tab", { hidden: true }).map((t) => t.textContent);

describe("remote machines' instant sessions", () => {
  it("lists them after this computer's, named by machine, minimized until opened; Home opens one", async () => {
    const { d, own, agent } = withRemote();
    start(d);
    await waitFor(() => expect(tabNames()).toHaveLength(2));
    // They joined minimized like the host's, rather than opening the window unasked.
    expect(win()!.hidden).toBe(true);
    expect(tabNames()[0]).toContain("zsh");
    expect(tabNames()[1]).toMatch(/^delulu.*Claude Code/);
    expect(within(win()!).getByRole("button", { name: "Close Claude Code on delulu", hidden: true })).toBeTruthy();
    // The host's tab comes first though it started later, and the shared session id keeps two terminals.
    expect(agent.sessionId).toBe(own.id);
    expect(win()!.querySelectorAll(".terminal-pane")).toHaveLength(2);

    const table = await screen.findByRole("region", { name: "Agents" });
    const row = (await within(table).findAllByRole("row")).find((r) => r.textContent?.includes("delulu"))!;
    fireEvent.click(within(row).getByRole("button", { name: /^Open/ }));
    await waitFor(() => expect(win()!.hidden).toBe(false));
    expect(within(win()!).getByRole("tab", { selected: true }).textContent).toMatch(/^delulu/);
    await waitFor(() => expect(terminalText()).toContain("freeing memory"));
  });

  it("opens a remote instant agent from its notice", async () => {
    const { d, remote, agent } = withRemote();
    start(d);
    await waitFor(() => expect(tabNames()).toHaveLength(2));
    act(() => remote.setAgentStatus(agent.id, AgentStatus.NEEDS_INPUT, "Allow Bash(sync)?"));
    const bell = within(sidebar()).getByRole("button", { name: /^Notifications/ });
    await waitFor(() => expect(bell.getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    fireEvent.click(bell);
    const notice = within(sidebar()).getByRole("dialog", { name: /^Notifications/ }).querySelector<HTMLButtonElement>(".notice")!;
    expect(notice.textContent).toContain("instant");
    fireEvent.click(notice);
    await waitFor(() => expect(win()!.hidden).toBe(false));
    expect(within(win()!).getByRole("tab", { selected: true }).textContent).toMatch(/^delulu/);
  });

  it("stops a remote one on its machine, keeps it in the background, and forgets it once it exits", async () => {
    const { d, remote, agent } = withRemote();
    start(d);
    await waitFor(() => expect(tabNames()).toHaveLength(2));
    fireEvent.click(fab());
    await waitFor(() => expect(win()!.hidden).toBe(false));

    // Keep running in background: the tab goes, the button's menu offers it back.
    fireEvent.click(within(win()!).getByRole("button", { name: "Close Claude Code on delulu" }));
    let dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Claude Code on delulu is still running");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep running in background" }));
    await waitFor(() => expect(tabNames()).toHaveLength(1));
    expect(within(await openMenu()).getByRole("menuitem", { name: "Show 1 session running in background" })).toBeTruthy();
    fireEvent.click(within(menu()).getByRole("menuitem", { name: "Show 1 session running in background" }));
    await waitFor(() => expect(tabNames()).toHaveLength(2));

    // Stop it: stop_agent goes to delulu, not to this computer; the tab goes once the session exits.
    fireEvent.click(within(win()!).getByRole("button", { name: "Close Claude Code on delulu" }));
    dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(remote.callsOf("stopAgent")).toHaveLength(1));
    expect(d.callsOf("stopAgent")).toHaveLength(0);
    await waitFor(() => expect(tabNames()).toHaveLength(1));
    expect(tabNames()[0]).toContain("zsh");
    expect(remote.agents.get(agent.id)).toBeTruthy();
  });

  it("drops a machine's tabs while it is disconnected", async () => {
    const { d, machine } = withRemote();
    start(d);
    await waitFor(() => expect(tabNames()).toHaveLength(2));
    act(() => d.disconnectMachine(machine.id));
    await waitFor(() => expect(tabNames()).toHaveLength(1));
  });
});

describe("instant button on a phone", () => {
  const real = window.matchMedia;
  afterEach(() => void (window.matchMedia = real));
  it("sits bottom-right above the status bar, cannot be dragged and has no position items", async () => {
    window.matchMedia = (q: string) => ({ ...real(q), matches: q === "(max-width: 640px)" });
    localStorage.setItem(FAB_KEY, JSON.stringify({ corner: "tl", dx: 16, dy: 16 }));
    const d = seeded();
    start(d);
    await waitFor(() => expect(fab()).toHaveProperty("disabled", false));
    const main = frame({ right: 390, top: 0, bottom: 744 });
    await waitFor(() => expect(fabAt()).toEqual([390 - 14 - 46, 744 - 14 - 46]));
    fireEvent.pointerDown(fab(), { button: 0, clientX: 350, clientY: 780, pointerId: 3 });
    fireEvent.pointerMove(fab(), { clientX: 50, clientY: 50, pointerId: 3 });
    fireEvent.pointerUp(fab(), { clientX: 50, clientY: 50, pointerId: 3 });
    expect(fabAt()).toEqual([330, 684]);
    expect(JSON.parse(localStorage.getItem(FAB_KEY)!).corner).toBe("tl");
    fireEvent.contextMenu(fab());
    expect(within(menu()).queryByRole("menuitem", { name: "Reset position" })).toBeNull();
    // The details bottom sheet does not push it up: it hides while the sheet is open (instant.css), so it does
    // not jump when the sheet opens or closes.
    const sheet = document.createElement("aside");
    sheet.className = "ctx-panel sheet";
    sheet.setAttribute("data-fab-avoid", "");
    sheet.getBoundingClientRect = () => rectOf({ left: 0, right: 390, top: 300, bottom: 744 });
    document.body.append(sheet);
    await new Promise((r) => setTimeout(r, 800));
    expect(fabAt()).toEqual([330, 684]);
    sheet.remove();
    main.remove();
  });
});

describe("fabPosition", () => {
  const area = { left: 0, top: 0, right: 1440, bottom: 900 };
  const br = { corner: "br" as const, dx: 16, dy: 16 };
  it("stays in its corner when nothing is there, and clears every overlay it would sit under", () => {
    expect(fabPosition(area, [], br)).toEqual({ left: 1440 - 62, top: 900 - 62 });
    expect(fabPosition(area, [], { corner: "tl", dx: 16, dy: 16 })).toEqual({ left: 16, top: 16 });
    // Something elsewhere does not move it.
    expect(fabPosition(area, [{ left: 0, right: 300, top: 0, bottom: 900 }], br)).toEqual({ left: 1378, top: 838 });
    // A 340px panel, then a web view left of it: the button ends up left of both.
    expect(fabPosition(area, [{ left: 1100, right: 1440, top: 40, bottom: 900 }, { left: 700, right: 1100, top: 40, bottom: 900 }], br)).toEqual({ left: 638, top: 838 });
    // From a left corner it moves right of what covers it.
    expect(fabPosition(area, [{ left: 0, right: 300, top: 0, bottom: 900 }], { corner: "bl", dx: 16, dy: 16 })).toEqual({ left: 316, top: 838 });
    // A phone's bottom sheet spans the width: above it.
    expect(fabPosition({ left: 0, top: 0, right: 390, bottom: 820 }, [{ left: 0, right: 390, top: 284, bottom: 820 }], { corner: "br", dx: 14, dy: 14 })).toEqual({ left: 390 - 60, top: 284 - 16 - 46 });
  });
  it("finds the nearest corner", () => {
    expect([nearestCorner(area, 100, 100), nearestCorner(area, 1400, 100), nearestCorner(area, 100, 800), nearestCorner(area, 1400, 800)]).toEqual(["tl", "tr", "bl", "br"]);
  });
  it("places a drop as its offset from the nearest corner, clamped inside the area", () => {
    expect(placeAt(area, 1000, 700)).toEqual({ corner: "br", dx: 1440 - 46 - 1000, dy: 900 - 46 - 700 });
    expect(placeAt(area, 200, 120)).toEqual({ corner: "tl", dx: 200, dy: 120 });
    expect(placeAt(area, -50, 2000)).toEqual({ corner: "bl", dx: 0, dy: 0 });
    // Round trip: the place puts it back where it was dropped.
    expect(fabPosition(area, [], placeAt(area, 900, 300))).toEqual({ left: 900, top: 300 });
    // Far from its corner, it still moves aside for a web view under it.
    expect(fabPosition(area, [{ left: 800, right: 1100, top: 0, bottom: 900 }], { corner: "br", dx: 500, dy: 300 })).toEqual({ left: 800 - 16 - 46, top: 900 - 300 - 46 });
  });
});


describe("instant new-tab row", () => {
  /** The row's icons (the button position items under them have no aria-label). */
  const icons = (m: HTMLElement) => within(m).getAllByRole("menuitem").filter((b) => b.classList.contains("kind-btn"));
  const names = (m: HTMLElement) => icons(m).map((b) => b.getAttribute("aria-label"));

  it("shows icon buttons only, named and with tooltips; the browser one only on the desktop", async () => {
    const d = seeded();
    start(d);
    const m = await openMenu();
    // The web client has no embedded browser.
    expect(names(m)).toEqual(["Terminal", "Claude Code", "Codex"]);
    // The icons have no text; only the button's position items under them do.
    expect(m.querySelector(".kind-row-items")!.textContent).toBe("");
    expect(captionOf(within(m).getByRole("menuitem", { name: "Terminal" }))).toBe("Terminal");
    expect(captionOf(within(m).getByRole("menuitem", { name: "Claude Code" }))).toBe("Claude Code (skips permission prompts)");
    expect(captionOf(within(m).getByRole("menuitem", { name: "Codex" }))).toBe("Codex: not installed");
    // Not the tab strip's .tabs class: that rule (a sideways-scrolling flex row) put the caption beside the icons.
    expect(m.classList.contains("tabs")).toBe(false);
  });

  it("offers a browser tab on the desktop", async () => {
    const bh = fakeBrowserHost();
    start(seeded(), undefined, bh.host);
    const m = await openMenu();
    expect(names(m)).toEqual(["Terminal", "Claude Code", "Codex", "Browser tab"]);
    expect(captionOf(within(m).getByRole("menuitem", { name: "Browser tab" }))).toBe("Browser tab");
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
      expect(captionOf(b)).toBe("Checking…");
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
    const b = icons(m);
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
    fireEvent.contextMenu(fab());
    const again = within(menu()).getAllByRole("menuitem");
    fireEvent.keyDown(again[1]!, { key: "Tab" });
    expect(menu()).toBeTruthy();
    fireEvent.keyDown(again[0]!, { key: "Tab", shiftKey: true });
    expect(screen.queryByRole("menu", { name: "Start instant session" })).toBeNull();
    fireEvent.contextMenu(fab());
    // The last item: Reset position, under the icons.
    const last = within(menu()).getAllByRole("menuitem").at(-1)!;
    expect(last.textContent).toBe("Reset position");
    fireEvent.keyDown(last, { key: "Tab" });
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
      expect(captionOf(within(menu()).getByRole("menuitem", { name }))).toBe(`${name} (skips permission prompts)`);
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
    expect(captionOf(within(m).getByRole("menuitem", { name: "Claude Code" }))).toBe("Claude Code");
    fireEvent.click(within(m).getByRole("menuitem", { name: "Claude Code" }));
    await waitFor(() => expect(d.callsOf("startAgent")).toHaveLength(1));
    const w = within(await screen.findByRole("dialog", { name: "Instant sessions" }));
    await waitFor(() => expect(w.getByRole("tab", { selected: true }).textContent).toContain("Claude Code"));
    expect([...d.agents.values()][0]!.skipPermissions).toBe(false);
    expect(w.getByRole("tab", { selected: true }).textContent).not.toContain("skips permission prompts");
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
