import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, ChatRole } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";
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

  it("on desktop the terminal stays the default; the tab's switch shows the chat and back", async () => {
    const { d } = seeded();
    start(d);
    const tabs = await openWorktree();
    expect(chat()).toBeNull();
    fireEvent.click(await within(tabs).findByRole("button", { name: /as a chat/ }));
    await waitFor(() => expect(chat()).toBeTruthy());
    expect(main().querySelector(".agent-banner")).toBeNull();
    fireEvent.click(within(tabs).getByRole("button", { name: /as a terminal/ }));
    await waitFor(() => expect(chat()).toBeNull());
  });

  it("offers no chat for other kinds", async () => {
    phone();
    const { d } = seeded("shell");
    start(d);
    const tabs = await openWorktree();
    await within(tabs).findByRole("tab");
    expect(within(tabs).queryByRole("button", { name: /as a chat/ })).toBeNull();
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
