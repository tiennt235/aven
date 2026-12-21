import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, ChatRole } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";
import { reloadAgentViews, setAgentView } from "./viewMode.js";
import { applyFrame, blocks, emptyChat, optionLabel, runningText, settlePending } from "./model.js";

const realMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = realMatchMedia;
});
/** A phone: narrow and touch. */
function phone() {
  window.matchMedia = ((q: string) => ({ ...realMatchMedia(q), matches: q.includes("max-width: 720px") || q.includes("pointer: coarse") })) as typeof window.matchMedia;
}

function seeded(kind = "claude-code") {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true },
    { id: "shell", displayName: "Shell command", command: "", installed: true },
  ]);
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const a = d.addAgent({ worktreeId: wt.id, kind, status: AgentStatus.WORKING });
  d.setChat(a.id, {
    messages: [
      { index: 0, role: ChatRole.USER, text: "Fix the flaky test" },
      { index: 1, role: ChatRole.ASSISTANT, text: "Looking at it.\n\n- first\n- second\n\n<img src=x onerror=alert(1)>" },
      { index: 2, role: ChatRole.TOOL, tool: { name: "Bash", summary: "Ran go test ./...", input: "go test ./...", output: "FAIL", done: true, failed: true } },
      { index: 3, role: ChatRole.TOOL, tool: { name: "Edit", summary: "Edited remote.go", input: "- a\n+ b" } },
    ],
    state: { kind, status: AgentStatus.WORKING, sessionId: a.sessionId, step: "Edited remote.go", transcriptFound: true },
  });
  return { d, a };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

async function openWorktree() {
  fireEvent.click(await within(sidebar()).findByText("fix-login"));
  return screen.findByRole("tablist", { name: "Terminals" });
}

/** What was typed into terminals: [text, submit] per write_session. */
const written = (d: FakeDaemon) =>
  (d.callsOf("writeSession") as { data: Uint8Array; submit: boolean }[]).map((c) => [new TextDecoder().decode(c.data), c.submit]);

const chat = () => main().querySelector<HTMLElement>(".chat:not([hidden])");

describe("Agent chat view", () => {
  it("is the default on a phone: messages, collapsed steps, the working line, Stop, Send into the same terminal", async () => {
    phone();
    const { d, a } = seeded();
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    const c = within(chat()!);
    expect(await c.findByText("Fix the flaky test")).toBeTruthy();
    // Markdown rendered, raw HTML dropped.
    await waitFor(() => expect(chat()!.querySelector(".markdown-body li")?.textContent).toBe("first"));
    expect(chat()!.querySelector("img[onerror]")).toBeNull();
    // A step is one line; its call and result open on demand.
    const bash = c.getByRole("button", { name: /Ran go test/ });
    expect(bash.textContent).toMatch(/failed/);
    fireEvent.click(bash);
    expect(c.getByLabelText("Bash result").textContent).toBe("FAIL");
    expect(c.getByRole("status").textContent).toMatch(/Editing remote.go…/);

    fireEvent.click(c.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(written(d)).toEqual([["\x1b", false]]));

    // On a touch keyboard Return is a new line; Send sends text and Enter as one submit.
    const box = c.getByRole("textbox", { name: /Message/ });
    fireEvent.change(box, { target: { value: "Also add a test" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(d.callsOf("writeSession")).toHaveLength(1);
    fireEvent.click(c.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(d.callsOf("writeSession")).toHaveLength(2));
    expect(written(d)[1]).toEqual(["Also add a test\r", true]);
    expect((d.callsOf("writeSession")[1] as { sessionId: string }).sessionId).toBe(a.sessionId);
    // Shown as sent until the transcript records it.
    expect(c.getByText(/waiting for the agent to record it/)).toBeTruthy();
    d.setChat(a.id, { messages: [{ index: 4, role: ChatRole.USER, text: "Also add a test", atUnixMs: BigInt(Date.now()) }] });
    await waitFor(() => expect(c.queryByText(/waiting for the agent to record it/)).toBeNull());
    expect(c.getAllByText("Also add a test")).toHaveLength(1);
  });

  it("shows a question's choices as buttons; a choice types its number; answered elsewhere, they go", async () => {
    phone();
    const { d, a } = seeded();
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    d.setChat(a.id, {
      state: { kind: "claude-code", status: AgentStatus.NEEDS_INPUT, sessionId: a.sessionId, statusDetail: "Allow Bash: rm -rf build", options: [{ number: 1, label: "Yes" }, { number: 2, label: "No, and tell Claude what to do differently (esc)" }] },
    });
    const ask = await within(chat()!).findByRole("group", { name: /needs your input/ });
    expect(within(ask).getByText("Allow Bash: rm -rf build")).toBeTruthy();
    // A tap is not a key: the "(esc)" hint goes. While the terminal shows a menu, typed text waits (Enter would pick).
    expect(within(ask).getByRole("button", { name: "2. No, and tell Claude what to do differently" })).toBeTruthy();
    expect((within(chat()!).getByRole("textbox", { name: /Message/ }) as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(within(ask).getByRole("button", { name: /^2/ }));
    await waitFor(() => expect(d.callsOf("writeSession")).toHaveLength(1));
    expect(written(d)).toEqual([["2", false]]);
    d.setChat(a.id, { state: { kind: "claude-code", status: AgentStatus.WORKING, sessionId: a.sessionId } });
    await waitFor(() => expect(within(chat()!).queryByRole("group", { name: /needs your input/ })).toBeNull());
  });

  it("asks once before sending when the terminal holds unsent text", async () => {
    phone();
    const { d, a } = seeded();
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    d.setChat(a.id, { state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, draft: true } });
    const c = within(chat()!);
    await c.findByText("The terminal holds unsent text.");
    fireEvent.change(c.getByRole("textbox", { name: /Message/ }), { target: { value: "next" } });
    fireEvent.click(c.getByRole("button", { name: "Send" }));
    expect(c.getByRole("alert").textContent).toMatch(/already holds text/);
    expect(d.callsOf("writeSession")).toHaveLength(0);
    fireEvent.click(c.getByRole("button", { name: "Send anyway" }));
    await waitFor(() => expect(d.callsOf("writeSession")).toHaveLength(1));
    // The note's way out: the terminal, to see or clear the text.
    fireEvent.click(c.getByRole("button", { name: "Show terminal" }));
    await waitFor(() => expect(chat()).toBeNull());
  });

  it("is the default on desktop too; the pane's Chat | Terminal switch flips it, moves focus and is kept across a reload", async () => {
    const { d, a } = seeded();
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    expect(main().querySelector(".agent-banner")).toBeNull();
    const showAs = within(main()).getByRole("radiogroup", { name: "Show Claude Code as" });
    expect(within(showAs).getByRole("radio", { name: "Chat" })).toHaveProperty("checked", true);
    // One way to switch: the tab carries no toggle of its own.
    expect(main().querySelector(".wt-tabs .tab-view")).toBeNull();

    fireEvent.click(within(showAs).getByRole("radio", { name: "Terminal" }));
    await waitFor(() => expect(chat()).toBeNull());
    const pane = main().querySelector<HTMLElement>(`.terminal-pane[data-session="${a.sessionId}"]`)!;
    expect(pane.hidden).toBe(false);
    await waitFor(() => expect(pane.contains(document.activeElement)).toBe(true));
    expect(JSON.parse(localStorage.getItem("aven.agentViews")!)).toEqual({ [a.sessionId]: { v: "terminal", wt: a.worktreeId } });

    // A reload: the tab comes back as the terminal.
    cleanup();
    reloadAgentViews();
    start(d);
    await openWorktree();
    await waitFor(() => expect(main().querySelector(`.terminal-pane[data-session="${a.sessionId}"]`)?.hasAttribute("hidden")).toBe(false));
    expect(chat()).toBeNull();
    fireEvent.click(within(main()).getByRole("radio", { name: "Chat" }));
    await waitFor(() => expect(chat()).toBeTruthy());
    await waitFor(() => expect(document.activeElement).toBe(within(chat()!).getByRole("textbox", { name: "Message Claude Code" })));
    // Chat is the default: nothing left to keep.
    expect(JSON.parse(localStorage.getItem("aven.agentViews")!)).toEqual({});
  });

  it("forgets the choice of a session that went away", async () => {
    const { d, a } = seeded();
    setAgentView(a.sessionId, "terminal", a.worktreeId);
    setAgentView("ses_gone", "terminal", a.worktreeId);
    setAgentView("ses_elsewhere", "terminal", "wt_other");
    start(d);
    await openWorktree();
    await waitFor(() => expect(Object.keys(JSON.parse(localStorage.getItem("aven.agentViews")!)).sort()).toEqual([a.sessionId, "ses_elsewhere"].sort()));
  });

  it("switching never resizes the PTY: the hidden terminal sends no size, shown it claims the same one", async () => {
    // jsdom has no layout: a hidden element has no size, a shown one 800x600, as in a browser.
    const size = (v: number) =>
      function (this: HTMLElement) {
        return this.closest("[hidden]") ? 0 : v;
      };
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: size(800) });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: size(600) });
    try {
      const { d, a } = seeded();
      const resizes = () => (d.callsOf("resizeSession") as { sessionId: string; cols: number; rows: number }[]).filter((c) => c.sessionId === a.sessionId);
      start(d);
      await openWorktree();
      await waitFor(() => expect(chat()).toBeTruthy());
      await new Promise((r) => setTimeout(r, 200));
      expect(resizes()).toEqual([]);

      fireEvent.click(within(main()).getByRole("radio", { name: "Terminal" }));
      await waitFor(() => expect(resizes()).toHaveLength(1));
      const first = resizes()[0]!;
      fireEvent.click(within(main()).getByRole("radio", { name: "Chat" }));
      await new Promise((r) => setTimeout(r, 200));
      expect(resizes()).toHaveLength(1);
      fireEvent.click(within(main()).getByRole("radio", { name: "Terminal" }));
      await new Promise((r) => setTimeout(r, 200));
      // Shown again it claims the PTY (another device may have sized it since), at the same size.
      for (const r of resizes()) expect([r.cols, r.rows]).toEqual([first.cols, first.rows]);
      expect(resizes().length).toBeLessThanOrEqual(2);
    } finally {
      delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });

  it("offers no chat and no switch for other kinds", async () => {
    const { d } = seeded("shell");
    start(d);
    const tabs = await openWorktree();
    await within(tabs).findByRole("tab");
    expect(within(main()).queryByRole("radiogroup")).toBeNull();
    expect(chat()).toBeNull();
  });
});

describe("chat model", () => {
  it("merges frames by index and starts over on replace", () => {
    let c = applyFrame(emptyChat, { messages: [{ index: 0 }, { index: 1 }], total: 2, replace: false } as never);
    c = applyFrame(c, { messages: [{ index: 1, text: "new" }], total: 2, replace: false } as never);
    expect(c.messages.map((m) => [m.index, m.text])).toEqual([[0, undefined], [1, "new"]]);
    c = applyFrame(c, { messages: [{ index: 0, text: "other" }], total: 1, replace: true } as never);
    expect(c.messages).toHaveLength(1);
  });
  it("words a running step in the present and drops key hints from choices", () => {
    expect(runningText("Ran go test ./...")).toBe("Running go test ./...");
    expect(runningText("Edited remote.go")).toBe("Editing remote.go");
    expect(runningText("Ranked results")).toBe("Ranked results");
    expect(optionLabel("No, and tell Claude what to do differently (esc)")).toBe("No, and tell Claude what to do differently");
    expect(optionLabel("Yes, allow all edits during this session (shift+tab)")).toBe("Yes, allow all edits during this session");
    expect(optionLabel("Yes")).toBe("Yes");
  });

  it("groups consecutive tools", () => {
    const b = blocks([{ index: 0, role: ChatRole.USER }, { index: 1, role: ChatRole.TOOL }, { index: 2, role: ChatRole.TOOL }, { index: 3, role: ChatRole.ASSISTANT }] as never);
    expect(b.map((x) => x.kind)).toEqual(["message", "steps", "message"]);
  });
  it("settles a pending message once the transcript has it", () => {
    const now = Date.now();
    const p = [{ id: 1, text: "go  on", at: now }];
    expect(settlePending(p, [{ index: 0, role: ChatRole.USER, text: "go on", atUnixMs: BigInt(now) }] as never)).toEqual([]);
    expect(settlePending(p, [{ index: 0, role: ChatRole.USER, text: "go on", atUnixMs: BigInt(now - 120_000) }] as never)).toHaveLength(1);
  });
});
