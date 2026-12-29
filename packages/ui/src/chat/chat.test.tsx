import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, ChatRole, TakenBackInput } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";
import { SAMPLE_MODELS } from "../test/chatSample.js";
import { modelChoices } from "./ModelRows.js";
import { reloadAgentViews, setAgentView } from "./viewMode.js";
import {
  applyFrame,
  askParts,
  blocks,
  duration,
  emptyChat,
  modeAria,
  modelLabel,
  modeText,
  optionLabel,
  runningText,
  settlePending,
  stepCounts,
  stepDiff,
  stepParts,
  stepsTook,
  timer,
  typedOption,
  withoutImageMarks,
  withPanels,
} from "./model.js";

const realMatchMedia = window.matchMedia;
// jsdom has no object URLs.
beforeEach(() => {
  let n = 0;
  URL.createObjectURL = () => `blob:test/${++n}`;
  URL.revokeObjectURL = () => undefined;
});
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
/** What the chat typed into the terminal: keys (write_session) and messages (send_agent_chat, text then Enter). */
const written = (d: FakeDaemon) =>
  d.calls
    .filter((c) => c.call === "writeSession" || (c.call === "sendAgentChat" && (c.value as { attachments: string[] }).attachments.length === 0))
    .map((c) =>
      c.call === "writeSession"
        ? [new TextDecoder().decode((c.value as { data: Uint8Array }).data), (c.value as { submit: boolean }).submit]
        : [(c.value as { text: string }).text + "\r", true],
    );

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
    // Steps fold into one card on a phone; a failed step stays in view, open on its error.
    // The step running now is the status line's, not a row of the card.
    const card = c.getByRole("button", { name: /Working · 1 step/ });
    expect(card.getAttribute("aria-expanded")).toBe("false");
    const bash = c.getByRole("button", { name: /Ran go test/ });
    expect(bash.textContent).toMatch(/failed/);
    expect(c.getByLabelText("Bash error").textContent).toBe("FAIL");
    fireEvent.click(card);
    expect(card.getAttribute("aria-expanded")).toBe("true");
    expect(c.queryByRole("button", { name: /Editing remote.go/ })).toBeNull();
    // The status line: the step and a timer.
    expect(c.getByRole("status").textContent).toMatch(/^Editing remote.go · \d+:\d\d$/);

    // While it works and nothing is typed, Send is Stop (Esc).
    const stop = c.getByRole("button", { name: "Stop" });
    expect(stop.getAttribute("title")).toBe("Stop (Esc)");
    expect(chat()!.textContent).not.toMatch(/Esc stops/);
    fireEvent.click(stop);
    await waitFor(() => expect(written(d)).toEqual([["\x1b", false]]));

    // On a touch keyboard Return is a new line; Send sends text and Enter through the daemon (send_agent_chat), which
    // closes a panel open in the terminal first.
    const box = c.getByRole("textbox", { name: /Message/ });
    fireEvent.change(box, { target: { value: "Also add a test" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(written(d)).toHaveLength(1);
    fireEvent.click(c.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(written(d)).toHaveLength(2));
    expect(written(d)[1]).toEqual(["Also add a test\r", true]);
    expect(d.callsOf("sendAgentChat")).toEqual([expect.objectContaining({ agentId: a.id, text: "Also add a test", attachments: [] })]);
    // Shown as sent until the transcript records it.
    expect(c.getByText(/waiting for the agent to record it/)).toBeTruthy();
    d.setChat(a.id, { messages: [{ index: 4, role: ChatRole.USER, text: "Also add a test", atUnixMs: BigInt(Date.now()) }] });
    await waitFor(() => expect(c.queryByText(/waiting for the agent to record it/)).toBeNull());
    expect(c.getAllByText("Also add a test")).toHaveLength(1);
  });

  it("a menu without numbers (Claude Code's trust prompt): a choice types its keys, arrows then Enter", async () => {
    phone();
    const { d, a } = seeded();
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    const enc = new TextEncoder();
    d.setChat(a.id, {
      state: {
        kind: "claude-code",
        status: AgentStatus.NEEDS_INPUT,
        sessionId: a.sessionId,
        statusDetail: "Waiting for input in the terminal",
        options: [
          { number: 1, label: "No, exit", keys: enc.encode("\r") },
          { number: 2, label: "Yes, I trust this folder", keys: enc.encode("\x1b[B\r") },
        ],
      },
    });
    const ask = await within(chat()!).findByRole("group", { name: /needs your input/ });
    fireEvent.click(within(ask).getByRole("button", { name: "2. Yes, I trust this folder" }));
    await waitFor(() => expect(d.callsOf("writeSession")).toHaveLength(1));
    expect(written(d)).toEqual([["\x1b[B\r", false]]);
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
    // The CLI's prompt in words: who wants to run what.
    expect(ask.querySelector(".chat-ask-q")!.textContent).toBe("Claude Code wants to run rm -rf build");
    // A tap is not a key: the "(esc)" hint goes.
    expect(within(ask).getByRole("button", { name: "2. No, and tell Claude what to do differently" })).toBeTruthy();
    // Typing answers through the choice that takes words.
    const box = within(chat()!).getByRole("textbox", { name: /Message/ }) as HTMLTextAreaElement;
    expect(box.disabled).toBe(false);
    expect(box.placeholder).toBe("Or type another answer…");
    fireEvent.click(within(ask).getByRole("button", { name: /^2/ }));
    await waitFor(() => expect(d.callsOf("writeSession")).toHaveLength(1));
    expect(written(d)).toEqual([["2", false]]);
    d.setChat(a.id, { state: { kind: "claude-code", status: AgentStatus.WORKING, sessionId: a.sessionId } });
    await waitFor(() => expect(within(chat()!).queryByRole("group", { name: /needs your input/ })).toBeNull());
    // A menu with no such choice: typed text waits (Enter in the terminal would pick the highlighted one).
    d.setChat(a.id, {
      state: { kind: "claude-code", status: AgentStatus.NEEDS_INPUT, sessionId: a.sessionId, statusDetail: "Which way?", options: [{ number: 1, label: "Redirect" }, { number: 2, label: "Keep both" }] },
    });
    const q = await within(chat()!).findByRole("group", { name: /needs your input/ });
    expect(q.querySelector(".chat-ask-label")!.textContent).toBe("Claude Code asks");
    expect(q.querySelector(".chat-ask-text")!.textContent).toBe("Which way?");
    expect((within(chat()!).getByRole("textbox", { name: /Message/ }) as HTMLTextAreaElement).disabled).toBe(true);
  });

  it("leaves the bare free-text choice to the composer and shortens home paths in choices", async () => {
    const { d, a } = seeded();
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    d.setChat(a.id, {
      state: { kind: "claude-code", status: AgentStatus.NEEDS_INPUT, sessionId: a.sessionId, statusDetail: "Allow Bash: rm x", options: [{ number: 1, label: "Yes" }, { number: 2, label: "Yes, and don't ask again for rm commands in /home/dev/aven/fix-login" }, { number: 3, label: "Type something." }] },
    });
    const ask = await within(chat()!).findByRole("group", { name: /needs your input/ });
    expect(within(ask).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["1. Yes", "2. Yes, and don't ask again for rm commands in ~/aven/fix-login"]);
    expect((within(chat()!).getByRole("textbox", { name: /Message/ }) as HTMLTextAreaElement).placeholder).toBe("Or type another answer…");
  });

  it("types the words after the choice that takes them", async () => {
    const { d, a } = seeded();
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    d.setChat(a.id, {
      state: { kind: "claude-code", status: AgentStatus.NEEDS_INPUT, sessionId: a.sessionId, statusDetail: "Allow Bash: rm -rf build", options: [{ number: 1, label: "Yes" }, { number: 2, label: "No, and tell Claude what to do differently (esc)" }] },
    });
    const c = within(chat()!);
    await c.findByRole("group", { name: /needs your input/ });
    const box = c.getByRole("textbox", { name: /Message/ });
    fireEvent.change(box, { target: { value: "delete only build/tmp" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(written(d)).toEqual([["2", false], ["delete only build/tmp\r", true]]), { timeout: 2000 });
  });

  describe("a question with several parts", () => {
    const enc = new TextEncoder();
    const page = (a: { sessionId: string }, index: number, more: object = {}, id = "toolu_1") => ({
      kind: "claude-code",
      status: AgentStatus.NEEDS_INPUT,
      sessionId: a.sessionId,
      statusDetail: "Which word?",
      options:
        index === 2
          ? [{ number: 1, label: "Submit answers" }, { number: 2, label: "Cancel" }]
          : [
              { number: 1, label: index ? "In the menu" : "Dismiss (Recommended)", description: index ? "One place." : "" },
              { number: 2, label: index ? "On the card" : "Skip" },
              { number: 3, label: "", freeText: true, keys: enc.encode("3") },
            ],
      question: {
        id,
        index,
        items: [
          { header: "Word", question: "Which word?", answered: index > 0, answer: index === 2 ? "Dismiss (Recommended)" : "" },
          { header: "Placement", question: "Where should it sit?", answered: index > 1, answer: index === 2 ? "in the footer" : "" },
        ],
      },
      ...more,
    });
    const setup = async () => {
      const { d, a } = seeded();
      start(d);
      await openWorktree();
      await waitFor(() => expect(chat()).toBeTruthy());
      return { d, a, c: within(chat()!) };
    };
    const labelOf = () => chat()!.querySelector(".chat-ask-label")?.textContent;

    it("shows the question the terminal is on, the answers so far, then the review", async () => {
      const { d, a, c } = await setup();
      d.setChat(a.id, { state: page(a, 0, {}, "walk") });
      await waitFor(() => expect(labelOf()).toBe("Claude Code asks · Question 1 of 2 · Word"));
      expect(c.queryByText("The terminal holds unsent text.")).toBeNull();
      const first = c.getByRole("button", { name: "1. Dismiss (Recommended)" });
      fireEvent.click(first);
      // A second tap before the terminal moves on would answer the next question.
      fireEvent.click(first);
      await waitFor(() => expect(written(d)).toEqual([["1", false]]));
      d.setChat(a.id, { state: page(a, 1, {}, "walk") });
      await waitFor(() => expect(labelOf()).toBe("Claude Code asks · Question 2 of 2 · Placement"));
      expect(chat()!.querySelector(".chat-ask-text")!.textContent!.trim()).toBe("Where should it sit?");
      expect(within(c.getByRole("list", { name: "Answered" })).getByText("Word: Dismiss")).toBeTruthy();
      expect(c.getByRole("button", { name: "1. In the menu" }).textContent).toContain("One place.");
      // Words go through the choice that takes them; no "Sent" bubble waits for a record that never comes.
      const box = c.getByRole("textbox", { name: /Message/ });
      fireEvent.change(box, { target: { value: "in the footer" } });
      fireEvent.keyDown(box, { key: "Enter" });
      await waitFor(() => expect(written(d)).toEqual([["1", false], ["3", false], ["in the footer\r", true]]), { timeout: 2000 });
      expect(c.queryByText(/waiting for the agent to record/)).toBeNull();
      d.setChat(a.id, { state: page(a, 2, {}, "walk") });
      await waitFor(() => expect(labelOf()).toBe("Claude Code asks · Review your answers"));
      expect([...chat()!.querySelectorAll(".chat-ask-review > div")].map((x) => x.textContent)).toEqual(["WordDismiss", "Placementin the footer"]);
      fireEvent.click(c.getByRole("button", { name: "1. Submit answers" }));
      await waitFor(() => expect(written(d).at(-1)).toEqual(["1", false]));
    });

    it("says only that a question is answered when it was answered in the terminal", async () => {
      const { d, a, c } = await setup();
      d.setChat(a.id, { state: page(a, 1, {}, "elsewhere") });
      expect(await c.findByText("Word: answered")).toBeTruthy();
    });

    it("words typed in the terminal are part of the panel, and Send asks first", async () => {
      const { d, a, c } = await setup();
      const s = page(a, 1, { draft: true }, "typed");
      s.options[2] = { ...s.options[2]!, label: "in the" };
      d.setChat(a.id, { state: s });
      const panel = await c.findByRole("group", { name: /needs your input/ });
      expect(within(panel).getByText("Typed in the terminal, not entered: “in the”")).toBeTruthy();
      expect(within(panel).getByRole("button", { name: "Show terminal" })).toBeTruthy();
      expect(c.queryByText("The terminal holds unsent text.")).toBeNull();
      const box = c.getByRole("textbox", { name: /Message/ });
      fireEvent.change(box, { target: { value: "footer" } });
      fireEvent.keyDown(box, { key: "Enter" });
      expect(await c.findByRole("button", { name: "Send anyway" })).toBeTruthy();
      expect(written(d)).toEqual([]);
    });

    it("checks several and goes on with Next", async () => {
      const { d, a, c } = await setup();
      const s = page(a, 0, {}, "any");
      const q = { ...s.question, multiSelect: true, nextLabel: "Next", nextKeys: enc.encode("\x1b[B\r") };
      d.setChat(a.id, { state: { ...s, question: q } });
      const box = await c.findByRole("checkbox", { name: "2. Skip" });
      expect(box.getAttribute("aria-checked")).toBe("false");
      fireEvent.click(box);
      await waitFor(() => expect(written(d)).toEqual([["2", false]]));
      d.setChat(a.id, { state: { ...s, question: q, options: s.options.map((o) => ({ ...o, checked: o.number === 2 })) } });
      await waitFor(() => expect(c.getByRole("checkbox", { name: "2. Skip" }).getAttribute("aria-checked")).toBe("true"));
      fireEvent.click(c.getByRole("button", { name: "Next" }));
      await waitFor(() => expect(written(d).at(-1)).toEqual(["\x1b[B\r", false]));
      d.setChat(a.id, { state: page(a, 1, {}, "any") });
      expect(await c.findByText("Word: Skip")).toBeTruthy();
    });
  });

  describe("a stopped agent", () => {
    const taken = (a: { sessionId: string }, input = TakenBackInput.TEXT) => ({
      kind: "claude-code",
      status: AgentStatus.IDLE,
      statusDetail: "Interrupted",
      sessionId: a.sessionId,
      transcriptFound: true,
      draft: true,
      takenBackIndex: 0,
      takenBackInput: input,
    });
    async function sent() {
      const { d, a } = seeded();
      d.setChat(a.id, {
        messages: [{ index: 0, role: ChatRole.USER, text: "Reply with QUICKSTOP" }],
        state: { kind: "claude-code", status: AgentStatus.WORKING, sessionId: a.sessionId, transcriptFound: true },
        replace: true,
      });
      start(d);
      await openWorktree();
      await waitFor(() => expect(chat()).toBeTruthy());
      const c = within(chat()!);
      await c.findByText("Reply with QUICKSTOP");
      return { d, a, c, box: () => c.getByRole<HTMLTextAreaElement>("textbox", { name: /Message/ }) };
    }

    it("reads the step it cut off as stopped, not failed, and the stop as a quiet line", async () => {
      const { d, a } = seeded();
      d.setChat(a.id, {
        messages: [
          { index: 0, role: ChatRole.USER, text: "Run it" },
          { index: 1, role: ChatRole.TOOL, tool: { name: "Bash", summary: "Ran sleep 60", input: "sleep 60", done: true, stopped: true } },
          { index: 2, role: ChatRole.SYSTEM, text: "You stopped Claude Code" },
        ],
        state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true },
        replace: true,
      });
      start(d);
      await openWorktree();
      await waitFor(() => expect(chat()).toBeTruthy());
      const row = await within(chat()!).findByRole("button", { name: /Ran sleep 60/ });
      expect(row.textContent).toMatch(/stopped$/);
      expect(chat()!.querySelector(".chat-row-bad")).toBeNull();
      expect(within(chat()!).getByText("You stopped Claude Code").className).toBe("chat-system");
    });

    it("says so before Claude Code has recorded the stop", async () => {
      const { d, a, c } = await sent();
      d.setChat(a.id, {
        messages: [{ index: 1, role: ChatRole.TOOL, tool: { name: "Bash", summary: "Ran sleep 60", input: "sleep 60" } }],
        state: { kind: "claude-code", status: AgentStatus.IDLE, statusDetail: "Interrupted", sessionId: a.sessionId, transcriptFound: true },
      });
      await c.findByText("You stopped Claude Code");
      expect(c.getByRole("button", { name: /Ran sleep 60/ }).textContent).toMatch(/stopped$/);
      // Its record arrives: still one line.
      d.setChat(a.id, { messages: [{ index: 2, role: ChatRole.SYSTEM, text: "You stopped Claude Code" }] });
      await waitFor(() => expect(c.getAllByText("You stopped Claude Code")).toHaveLength(1));
    });

    it("brings a message stopped before any reply back into the empty composer", async () => {
      const { d, a, c, box } = await sent();
      fireEvent.click(c.getByRole("button", { name: "Stop" }));
      await waitFor(() => expect(written(d)).toEqual([["\x1b", false]]));
      d.setChat(a.id, { state: taken(a) });
      await waitFor(() => expect(box().value).toBe("Reply with QUICKSTOP"));
      expect(d.callsOf("takeBackAgentChat")).toHaveLength(1);
      expect(chat()!.querySelector(".chat-bubble")).toBeNull();
      expect(c.queryByText(/terminal's input|unsent text/)).toBeNull();
      // Sent again, it goes at once: the terminal holds nothing to mix with.
      fireEvent.click(c.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(written(d)).toHaveLength(2));
    });

    it("moves nothing by itself when it was stopped elsewhere; Move it here does", async () => {
      const { d, a, c, box } = await sent();
      d.setChat(a.id, { state: taken(a) });
      await c.findByText("Your stopped message is in the terminal's input.");
      expect(chat()!.querySelector(".chat-bubble")).toBeNull();
      expect(d.callsOf("takeBackAgentChat")).toHaveLength(0);
      fireEvent.change(box(), { target: { value: "and be brief" } });
      fireEvent.click(c.getByRole("button", { name: "Move it here" }));
      await waitFor(() => expect(box().value).toBe("Reply with QUICKSTOP\n\nand be brief"));
      expect(c.queryByText(/terminal's input/)).toBeNull();
    });

    it("keeps text typed meanwhile, and says why a move failed", async () => {
      const { d, a, c, box } = await sent();
      fireEvent.click(c.getByRole("button", { name: "Stop" }));
      fireEvent.change(box(), { target: { value: "new words" } });
      d.setChat(a.id, { state: taken(a) });
      await c.findByText("Your stopped message is in the terminal's input.");
      expect(d.callsOf("takeBackAgentChat")).toHaveLength(0);
      d.chatFail = "it changed";
      fireEvent.click(c.getByRole("button", { name: "Move it here" }));
      await waitFor(() => expect(c.getByRole("alert").textContent).toMatch(/Could not move it: .*it changed/));
      expect(box().value).toBe("new words");
      expect(c.getByRole("button", { name: "Move it here" })).toBeTruthy();
    });

    it("leaves a message the terminal shows folded there", async () => {
      const { d, a, c } = await sent();
      fireEvent.click(c.getByRole("button", { name: "Stop" }));
      d.setChat(a.id, { state: taken(a, TakenBackInput.FOLDED) });
      const note = (await c.findByText("Your stopped message is in the terminal's input.")).closest("p")!;
      expect(within(note).queryByRole("button", { name: "Move it here" })).toBeNull();
      expect(within(note).getByRole("button", { name: "Show terminal" })).toBeTruthy();
      expect(d.callsOf("takeBackAgentChat")).toHaveLength(0);
    });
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
    expect(written(d)).toHaveLength(0);
    fireEvent.click(c.getByRole("button", { name: "Send anyway" }));
    await waitFor(() => expect(written(d)).toHaveLength(1));
    // The note's way out: the terminal, to see or clear the text.
    fireEvent.click(c.getByRole("button", { name: "Show terminal" }));
    await waitFor(() => expect(chat()).toBeNull());
  });

  it("is the default on desktop too; the strip's Terminal / Chat toggle flips it, moves focus and is kept across a reload", async () => {
    const { d, a } = seeded();
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    expect(main().querySelector(".agent-banner")).toBeNull();
    // One button at the strip's end, naming the other view; nothing floats over the pane.
    const toggle = within(main()).getByRole("button", { name: "Show Claude Code as a terminal" });
    expect(toggle.textContent).toBe("Terminal");
    expect(toggle.closest(".wt-strip-actions")).toBeTruthy();
    expect(main().querySelector(".pane-view-switch")).toBeNull();

    fireEvent.click(toggle);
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
    const back = within(main()).getByRole("button", { name: "Show Claude Code as a chat" });
    expect(back.textContent).toBe("Chat");
    fireEvent.click(back);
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

      const flip = (to: string) => fireEvent.click(within(main()).getByRole("button", { name: `Show Claude Code as a ${to}` }));
      flip("terminal");
      await waitFor(() => expect(resizes()).toHaveLength(1));
      const first = resizes()[0]!;
      flip("chat");
      await new Promise((r) => setTimeout(r, 200));
      expect(resizes()).toHaveLength(1);
      flip("terminal");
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
    expect(within(main()).queryByRole("button", { name: /as a (chat|terminal)/ })).toBeNull();
    expect(chat()).toBeNull();
  });

  it("on a phone the toggle is the icon alone, named for what it shows", async () => {
    phone();
    const { d } = seeded();
    start(d);
    await openWorktree();
    const toggle = await within(main()).findByRole("button", { name: "Show Claude Code as a terminal" });
    expect(toggle.querySelector(".view-toggle-text")).toBeTruthy();
    expect(toggle.querySelector("svg")).toBeTruthy();
  });

  it("groups steps in a card with counts, a diff for an edit and output cut to ten lines", async () => {
    const { d, a } = seeded();
    const at = (s: number) => BigInt(Date.UTC(2026, 11, 21, 8, 0, s));
    const out = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
    d.setChat(a.id, {
      replace: true,
      messages: [
        { index: 0, role: ChatRole.USER, text: "Fix login", atUnixMs: at(0) },
        { index: 1, role: ChatRole.TOOL, atUnixMs: at(1), tool: { name: "Read", summary: "Read session.ts", input: "/w/src/session.ts", done: true } },
        { index: 2, role: ChatRole.TOOL, atUnixMs: at(5), tool: { name: "Edit", summary: "Edited session.ts", input: "/w/src/session.ts\n- const a = 1;\n- const b = 2;\n+ const a = 3;", output: "ok", done: true } },
        { index: 3, role: ChatRole.TOOL, atUnixMs: at(10), tool: { name: "Bash", summary: "Ran pnpm test", input: "pnpm test", output: out, done: true } },
        { index: 4, role: ChatRole.TOOL, atUnixMs: at(20), tool: { name: "Task", summary: "Ran a sub-agent: Find callers", input: "find", output: "3 callers", done: true, steps: 4, durationMs: 21000n } },
        { index: 5, role: ChatRole.ASSISTANT, text: "Fixed.", atUnixMs: at(72) },
        { index: 6, role: ChatRole.SYSTEM, text: 'Background command "Watch CI" completed (exit code 0)', atUnixMs: at(80) },
      ],
      state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true },
    });
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    const c = within(chat()!);
    const head = await c.findByRole("button", { name: /Worked for 1m 11s/ });
    expect(head.textContent).toBe("Worked for 1m 11s · 4 steps Read 1 · Edited 1 · Ran 1 · Agent 1");
    // The newest card shows its rows on desktop.
    expect(head.getAttribute("aria-expanded")).toBe("true");
    const edit = c.getByRole("button", { name: /Edited session.ts/ });
    expect(edit.parentElement!.textContent).toMatch(/\+1 −2$/);
    fireEvent.click(edit);
    const diff = c.getByRole("group", { name: "Edited session.ts: changes" });
    expect([...diff.querySelectorAll(".chat-diff-line")].map((l) => [l.className.split(" ")[1], l.textContent])).toEqual([
      ["del", "−removed: const a = 1;"],
      ["del", "−removed: const b = 2;"],
      ["add", "+added: const a = 3;"],
    ]);
    fireEvent.click(c.getByRole("button", { name: /Ran pnpm test/ }));
    const result = c.getByLabelText("Bash result");
    expect(result.textContent!.split("\n")).toHaveLength(10);
    fireEvent.click(c.getByRole("button", { name: "20 more lines · Show all" }));
    expect(c.getByLabelText("Bash result").textContent!.split("\n")).toHaveLength(30);
    // A sub-agent: a nested row with its own step count.
    expect(c.getByRole("button", { name: /Agent Find callers/ }).textContent).toMatch(/4 steps · 21s$/);
    // Claude Code's own notice: one quiet line, not a bubble.
    const note = c.getByText(/Background command "Watch CI" completed/);
    expect(note.closest(".chat-system")).toBeTruthy();
    expect(note.closest(".chat-bubble")).toBeNull();
  });

  it("shows images as thumbnails that open full size; Esc closes", async () => {
    const { d, a } = seeded();
    d.setChat(a.id, {
      replace: true,
      messages: [
        { index: 0, role: ChatRole.USER, text: "[Image #1] this is broken", images: [{ part: 0, mediaType: "image/png", bytes: 10n, width: 1280, height: 800 }] },
        { index: 1, role: ChatRole.TOOL, tool: { name: "Read", summary: "Read shot.png", input: "/w/shot.png", done: true }, images: [{ part: 0, mediaType: "image/png", bytes: 10n, width: 640, height: 400 }] },
      ],
      state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true },
    });
    d.chatImages.set(`${a.id}/0/0`, new Uint8Array([1, 2, 3]));
    d.chatImages.set(`${a.id}/1/0`, new Uint8Array([4, 5]));
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    const c = within(chat()!);
    // The bubble drops Claude Code's "[Image #1]" mark: the image shows beside it.
    expect(await c.findByText("this is broken")).toBeTruthy();
    const thumb = c.getByRole("button", { name: "Open Your image full size" });
    await waitFor(() => expect(thumb.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/));
    const row = c.getByRole("button", { name: /Read shot.png/ });
    expect(row.parentElement!.textContent).toMatch(/image, 640×400$/);
    fireEvent.click(row);
    expect(c.getByRole("button", { name: "Open shot.png full size" })).toBeTruthy();
    expect(d.callsOf("readChatImage")).toHaveLength(2);

    fireEvent.click(thumb);
    const viewer = await screen.findByRole("dialog", { name: "Your image" });
    await waitFor(() => expect(within(viewer).getByRole("img", { name: "Your image" })).toBeTruthy());
    expect(within(viewer).getByRole("link", { name: "Save" }).getAttribute("download")).toBe("image-0-1.png");
    // The Read row's call is only its path: not repeated under the thumbnail.
    expect(c.queryByLabelText("Read call")).toBeNull();
    expect(within(viewer).getByRole("link", { name: "Open original" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Your image" })).toBeNull());
    // Fetched once per image.
    expect(d.callsOf("readChatImage")).toHaveLength(2);
  });

  it("attaches a pasted image, shows it removable, and sends it with the text through the daemon", async () => {
    const { d, a } = seeded();
    d.setChat(a.id, { state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true } });
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    const c = within(chat()!);
    const box = c.getByRole("textbox", { name: "Message Claude Code" });
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])], "shot.png", { type: "image/png" });
    fireEvent.paste(box, { clipboardData: { files: [png], types: ["Files"] } });
    const list = await c.findByRole("list", { name: "Images to send" });
    expect(within(list).getByRole("img", { name: "shot.png" })).toBeTruthy();
    // A second one, then removed.
    fireEvent.paste(box, { clipboardData: { files: [new File([new Uint8Array([0xff, 0xd8, 0xff])], "b.jpg", { type: "image/jpeg" })], types: ["Files"] } });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(2));
    fireEvent.click(within(list).getByRole("button", { name: "Remove b.jpg" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    // Not an image: refused.
    fireEvent.paste(box, { clipboardData: { files: [new File(["x"], "notes.txt", { type: "text/plain" })], types: ["Files"] } });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);

    fireEvent.change(box, { target: { value: "what is wrong?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(d.callsOf("sendAgentChat")).toHaveLength(1));
    const attached = d.callsOf("attachChatImage") as { agentId: string; data: Uint8Array }[];
    expect(attached.map((x) => [x.agentId, [...x.data]])).toEqual([[a.id, [0x89, 0x50, 0x4e, 0x47, 1, 2]]]);
    expect(d.callsOf("sendAgentChat")).toEqual([expect.objectContaining({ agentId: a.id, text: "what is wrong?", attachments: [`/home/u/.aven/attachments/${a.sessionId}/1.png`] })]);
    expect(d.callsOf("writeSession")).toHaveLength(0);
    expect(c.queryByRole("list", { name: "Images to send" })).toBeNull();
    // Pending until the transcript has it, with "[Image #1]" in its text.
    expect(c.getByText(/waiting for the agent to record it/)).toBeTruthy();
    d.setChat(a.id, { messages: [{ index: 4, role: ChatRole.USER, text: "[Image #1] what is wrong?", atUnixMs: BigInt(Date.now()), images: [{ part: 0, mediaType: "image/png" }] }] });
    await waitFor(() => expect(c.queryByText(/waiting for the agent to record it/)).toBeNull());
  });

  it("composer keys on desktop: Enter sends, Shift+Enter is a new line, Esc stops while it works", async () => {
    const { d, a } = seeded();
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    const c = within(chat()!);
    const box = await c.findByRole("textbox", { name: "Message Claude Code" });
    expect((box as HTMLTextAreaElement).placeholder).toBe("Message Claude Code — Enter to send, Shift+Enter for a new line, / for commands, @ for files");
    fireEvent.keyDown(box, { key: "Escape" });
    await waitFor(() => expect(written(d)).toEqual([["\x1b", false]]));
    fireEvent.change(box, { target: { value: "one" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(written(d)).toHaveLength(1);
    // With text typed while it works, the button is Send (the CLI queues it).
    expect(c.getByRole("button", { name: "Send" })).toBeTruthy();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(written(d)[1]).toEqual(["one\r", true]));
    expect(a.sessionId).toBeTruthy();
  });

  it("shows the model and effort under the composer; its popover sets them, not while the agent works", async () => {
    const { d, a } = seeded();
    d.setChat(a.id, { state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true, model: "claude-opus-5-5", effort: "medium", permissionMode: "default" } });
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    const c = within(chat()!);
    const btn = await c.findByRole("button", { name: "Model Opus 5.5, effort Medium, permissions Ask. Change" });
    expect(btn.textContent).toBe("Opus 5.5 · Medium");
    fireEvent.click(btn);
    const pop = c.getByRole("dialog", { name: "Model and effort" });
    expect(within(pop).getByRole("button", { name: /Opus 5.5/ }).getAttribute("aria-pressed")).toBe("true");
    expect(within(within(pop).getByRole("group", { name: "Effort" })).getByRole("button", { name: "Medium" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(within(pop).getByRole("group", { name: "Effort" })).getByRole("button", { name: "High" }));
    await waitFor(() => expect(d.callsOf("setAgentChatMode")).toEqual([expect.objectContaining({ agentId: a.id, effort: "high", model: "", permissionMode: "" })]));
    fireEvent.click(within(pop).getByRole("button", { name: /^Sonnet/ }));
    await waitFor(() => expect(d.callsOf("setAgentChatMode")).toHaveLength(2));
    expect(d.callsOf("setAgentChatMode")[1]).toMatchObject({ model: "sonnet" });
    fireEvent.click(within(within(pop).getByRole("group", { name: "Permissions" })).getByRole("button", { name: "Auto" }));
    await waitFor(() => expect(d.callsOf("setAgentChatMode")[2]).toMatchObject({ permissionMode: "auto" }));
    // A refusal shows in the popover.
    d.chatFail = "Plan is not in this Claude Code's Shift+Tab cycle";
    fireEvent.click(within(within(pop).getByRole("group", { name: "Permissions" })).getByRole("button", { name: "Plan" }));
    expect((await within(pop).findByRole("alert")).textContent).toMatch(/Shift\+Tab cycle/);
    // Working: shown, not changeable.
    d.setChat(a.id, { state: { kind: "claude-code", status: AgentStatus.WORKING, sessionId: a.sessionId, transcriptFound: true, model: "claude-opus-5-5", effort: "medium" } });
    await waitFor(() => expect(within(pop).getByText("Change it once the agent stops working.")).toBeTruthy());
    expect((within(pop).getByRole("button", { name: "High" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(within(pop).getByRole("button", { name: "High" }), { key: "Escape" });
    await waitFor(() => expect(c.queryByRole("dialog", { name: "Model and effort" })).toBeNull());
  });

  it("lists the CLI's own models, keeps an older current one as a ticked row, and shows no version it was not told", async () => {
    const { d, a } = seeded();
    const st = { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true, effort: "medium", permissionMode: "default" };
    d.setChat(a.id, { state: { ...st, model: "claude-opus-5-5", models: SAMPLE_MODELS } });
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    const c = within(chat()!);
    fireEvent.click(await c.findByRole("button", { name: /^Model Opus 5.5/ }));
    const group = within(c.getByRole("dialog", { name: "Model and effort" })).getByRole("group", { name: "Model" });
    const rows = () => within(group).getAllByRole("button").map((b) => `${b.getAttribute("aria-pressed") === "true" ? "✓ " : ""}${b.textContent!.trim()}`);
    const list = ["Opus 5.6 For complex work and everyday tasks", "Sonnet 5.6 Most efficient for simpler tasks", "Fable 5.2 Requires usage credits", "Haiku 5.5 Fastest for quick answers"];
    // A session from before the update: its model ticked, the newest Opus above it to pick.
    expect(rows()).toEqual([list[0], "✓ Opus 5.5", ...list.slice(1)]);
    fireEvent.click(within(group).getByRole("button", { name: /Opus 5.6/ }));
    await waitFor(() => expect(d.callsOf("setAgentChatMode")).toEqual([expect.objectContaining({ model: "opus" })]));
    // On the newest: one Opus row. The CLI's list changes with its update.
    d.setChat(a.id, { state: { ...st, model: "claude-opus-5-6", models: SAMPLE_MODELS } });
    await waitFor(() => expect(rows()).toEqual([`✓ ${list[0]}`, ...list.slice(1)]));
    d.setChat(a.id, { state: { ...st, model: "claude-opus-5-6", models: [{ alias: "opus", id: "claude-opus-6", name: "Opus 6", description: "New" }] } });
    await waitFor(() => expect(rows()).toEqual(["Opus 6 New", "✓ Opus 5.6"]));
    // Not told: the aliases without versions, but for the current model's.
    d.setChat(a.id, { state: { ...st, model: "claude-opus-5-6" } });
    await waitFor(() => expect(rows()).toEqual(["✓ Opus 5.6 most capable", "Sonnet faster, uses less", "Haiku quickest"]));
  });

  it("offers Skip permissions, marks it current, and says why it is off when the agent was not started with it", async () => {
    const { d, a } = seeded();
    const st = { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true, model: "claude-opus-5-5", effort: "medium" };
    d.setChat(a.id, { state: { ...st, permissionMode: "bypassPermissions" } });
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    const c = within(chat()!);
    const btn = await c.findByRole("button", { name: "Model Opus 5.5, effort Medium, permissions Skip permissions. Change" });
    fireEvent.click(btn);
    const pop = c.getByRole("dialog", { name: "Model and effort" });
    const skip = within(pop).getByRole("button", { name: /Skip permissions/ });
    expect(skip.getAttribute("aria-pressed")).toBe("true");
    expect(within(within(pop).getByRole("group", { name: "Permissions" })).queryAllByRole("button", { pressed: true })).toHaveLength(0);
    // From Ask it can be picked.
    d.setChat(a.id, { state: { ...st, permissionMode: "default" } });
    await waitFor(() => expect(skip.getAttribute("aria-pressed")).toBe("false"));
    fireEvent.click(skip);
    await waitFor(() => expect(d.callsOf("setAgentChatMode")).toEqual([expect.objectContaining({ permissionMode: "bypassPermissions" })]));
    // Not in this agent's Shift+Tab cycle: disabled, with the reason.
    d.setChat(a.id, { state: { ...st, permissionMode: "default", skipPermissionsUnavailable: true } });
    await waitFor(() => expect((skip as HTMLButtonElement).disabled).toBe(true));
    expect(within(pop).getByText(/offers it only when started with --dangerously-skip-permissions/).id).toBe(skip.getAttribute("aria-describedby"));
  });

  it("shows a compaction as a divider with the sizes and the summary behind Show summary, never as the user's words", async () => {
    const { d, a } = seeded();
    d.setChat(a.id, {
      messages: [
        { index: 4, role: ChatRole.SYSTEM, text: "Conversation compacted", compaction: { trigger: "auto", preTokens: 369499n, postTokens: 22520n, summary: "1. Primary Request:\n   - Fix the flaky test." } },
      ],
      state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true },
    });
    start(d);
    await openWorktree();
    await waitFor(() => expect(chat()).toBeTruthy());
    const c = within(chat()!);
    const divider = await c.findByRole("group", { name: "Conversation compacted · 369k → 23k tokens" });
    expect(divider.closest(".chat-msg.user")).toBeNull();
    expect(chat()!.querySelectorAll(".chat-bubble")).toHaveLength(1); // only "Fix the flaky test"
    expect(divider.textContent).not.toContain("Fix the flaky test.");
    const show = within(divider).getByRole("button", { name: "Show summary" });
    expect(show.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(show);
    expect(within(divider).getByRole("button", { name: "Hide summary" }).getAttribute("aria-expanded")).toBe("true");
    expect(divider.querySelector(".chat-compact-summary")!.textContent).toContain("Fix the flaky test.");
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
  it("keeps the agent's panels across frames and a new transcript, and places them by time among the blocks", () => {
    const panel = (command: string, at: number) => ({ command, text: command, cut: false, atUnixMs: BigInt(at) });
    let c = applyFrame(emptyChat, { messages: [{ index: 0, atUnixMs: 1000n }], total: 1, replace: false, panels: [panel("/usage", 1500)] } as never);
    c = applyFrame(c, { messages: [{ index: 1, atUnixMs: 2000n }], total: 2, replace: false, panels: [] } as never);
    expect(c.panels.map((p) => p.command)).toEqual(["/usage"]);
    c = applyFrame(c, { messages: [{ index: 0, atUnixMs: 3000n }], total: 1, replace: true, panels: [] } as never);
    expect(c.panels).toHaveLength(1);
    const bs = blocks([{ index: 0, atUnixMs: 1000n }, { index: 1, atUnixMs: 0n }, { index: 2, atUnixMs: 2000n }] as never);
    const rows = withPanels(bs, [panel("/status", 500), panel("/usage", 1500), panel("/help", 9000)] as never);
    expect(rows.map((r) => (r.kind === "panel" ? r.panel.command : `#${(r.block as { message: { index: number } }).message.index}`))).toEqual([
      "/status",
      "#0",
      "#1",
      "/usage",
      "#2",
      "/help",
    ]);
  });
  it("words a running step in the present and drops key hints from choices", () => {
    expect(runningText("Ran go test ./...")).toBe("Running go test ./...");
    expect(runningText("Edited remote.go")).toBe("Editing remote.go");
    expect(runningText("Ranked results")).toBe("Ranked results");
    expect(optionLabel("No, and tell Claude what to do differently (esc)")).toBe("No, and tell Claude what to do differently");
    expect(optionLabel("Yes, allow all edits during this session (shift+tab)")).toBe("Yes, allow all edits during this session");
    expect(optionLabel("Yes")).toBe("Yes");
  });

  it("splits a step into its row and counts steps by kind", () => {
    expect(stepParts("Ran go test ./...")).toEqual({ verb: "Ran", target: "go test ./...", code: true });
    expect(stepParts("Searched for refreshToken")).toEqual({ verb: "Searched", target: "refreshToken", code: true });
    expect(stepParts("Used create_pull_request (github): Fix")).toEqual({ verb: "Used", target: "create_pull_request (github): Fix", code: false });
    expect(stepParts("Ran a sub-agent: Find callers", "Task")).toEqual({ verb: "Agent", target: "Find callers", code: false });
    const t = (summary: string, name = "") => ({ role: ChatRole.TOOL, tool: { summary, name } }) as never;
    expect(stepCounts([t("Read a.ts"), t("Read b.ts"), t("Searched for x"), t("Edited a.ts"), t("Edited b.ts"), t("Ran pnpm test")])).toBe("Read 2 · Searched 1 · Edited 2 · Ran 1");
    expect(duration(72_000)).toBe("1m 12s");
    expect(duration(125_000)).toBe("2m 05s");
    expect(duration(400)).toBe("1s");
    expect(duration(3_840_000)).toBe("1h 04m");
    expect(timer(24_500)).toBe("0:24");
    expect(timer(3_723_000)).toBe("1:02:03");
    expect(stepsTook([{ atUnixMs: 1000n }, { atUnixMs: 5000n }] as never, { atUnixMs: 73_000n } as never)).toBe(72_000);
    // A message sent while the steps ran is recorded after them with the time it was sent.
    expect(stepsTook([{ atUnixMs: 1000n }, { atUnixMs: 61_000n }] as never, { atUnixMs: 41_000n } as never)).toBe(60_000);
    expect(stepsTook([{ atUnixMs: 0n }] as never, undefined)).toBe(0);
  });

  it("renders edits as diffs: Edit, Write and a Codex patch", () => {
    expect(stepDiff("Edit", "/w/a.ts\n- old\n+ new\n+ more")).toEqual({
      lines: [{ kind: "del", text: "old" }, { kind: "add", text: "new" }, { kind: "add", text: "more" }],
      added: 2,
      removed: 1,
    });
    expect(stepDiff("Write", "/w/b.ts\nline 1\nline 2")).toMatchObject({ added: 2, removed: 0 });
    const patch = "*** Begin Patch\n*** Update File: x.go\n@@ func x\n-a\n+b\n c\n*** End Patch";
    expect(stepDiff("apply_patch", patch)).toEqual({
      lines: [{ kind: "file", text: "x.go" }, { kind: "hunk", text: "@@ func x" }, { kind: "del", text: "a" }, { kind: "add", text: "b" }, { kind: "ctx", text: "c" }],
      added: 1,
      removed: 1,
    });
    expect(stepDiff("Bash", "ls")).toBeNull();
  });

  it("labels the model and effort without the word effort", () => {
    const s = (o: object) => ({ model: "", effort: "", permissionMode: "", ...o }) as never;
    expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(modelLabel("claude-3-5-sonnet-20241022")).toBe("Sonnet 3.5");
    expect(modelLabel("Sonnet 5.5")).toBe("Sonnet 5.5");
    expect(modelLabel("gpt-5-codex")).toBe("gpt-5-codex");
    expect(modeText(s({ model: "claude-opus-5-5", effort: "medium" }))).toBe("Opus 5.5 · Medium");
    expect(modeText(s({ model: "claude-opus-5-5", effort: "xhigh" }))).toBe("Opus 5.5 · XHigh");
    expect(modeText(s({ model: "claude-haiku-5-5" }))).toBe("Haiku 5.5");
    expect(modeText(s({}))).toBe("");
    expect(modeAria(s({ model: "claude-opus-5-5", effort: "medium" }), true)).toBe("Model Opus 5.5, effort Medium. Change");
    expect(modeAria(s({ model: "gpt-5-codex", effort: "high" }), false)).toBe("Model gpt-5-codex, effort High.");
  });

  it("ticks one model row for every form the current model comes in", () => {
    const on = (model: string, models: object[] = SAMPLE_MODELS) => modelChoices({ model, models } as never).filter((r) => r.on).map((r) => `${r.alias}:${r.label}`);
    expect(on("claude-sonnet-5-6[1m]")).toEqual(["sonnet:Sonnet 5.6"]);
    expect(on("Sonnet 5.6")).toEqual(["sonnet:Sonnet 5.6"]);
    expect(on("sonnet")).toEqual(["sonnet:Sonnet 5.6"]);
    expect(on("sonnet", [])).toEqual(["sonnet:Sonnet"]);
    expect(on("claude-haiku-4-5-20251001")).toEqual([":Haiku 4.5"]);
    expect(on("claude-fable-5-2", [])).toEqual([":Fable 5.2"]);
    expect(on("")).toEqual([]);
  });

  it("reads prompts: the permission asked, the choice that takes words, image marks", () => {
    expect(askParts("Allow Bash: rm -rf node_modules/.cache")).toEqual({ action: "wants to run", arg: "rm -rf node_modules/.cache" });
    expect(askParts("Allow Edit: src/a.ts")).toEqual({ action: "wants to edit", arg: "src/a.ts" });
    expect(askParts("Which way should old links work?")).toBeNull();
    expect(typedOption([{ number: 1, label: "Yes" }, { number: 3, label: "No, and tell Claude what to do differently (esc)" }])?.number).toBe(3);
    expect(typedOption([{ number: 1, label: "Yes" }])).toBeUndefined();
    expect(withoutImageMarks("[Image #33] [Image #34] here're on mac")).toBe("here're on mac");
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
  it("keeps a sent message settled when an earlier one is taken back", () => {
    const now = Date.now();
    const user = (index: number, text: string, at: number) => ({ index, role: ChatRole.USER, text, atUnixMs: BigInt(at) });
    // "why two pane" was sent, recorded and taken back (Esc); then the corrected message is sent.
    let c = applyFrame(emptyChat, { messages: [user(0, "look", now - 60_000), user(1, "why two pane", now)], total: 2, replace: false } as never);
    expect(settlePending([{ id: 1, text: "why two pane", at: now }], c.messages)).toEqual([]);
    const next = [{ id: 2, text: "why two panes", at: now + 5_000 }];
    expect(settlePending(next, c.messages)).toHaveLength(1);
    // Its record replaces the one taken back, at the same index.
    c = applyFrame(c, { messages: [user(0, "look", now - 60_000), user(1, "why two panes", now + 5_100)], total: 2, replace: true } as never);
    expect(c.messages.map((m) => m.text)).toEqual(["look", "why two panes"]);
    expect(settlePending(next, c.messages)).toEqual([]);
  });
  it("settles a pending message the CLI recorded changed, so it never sits under the replies", () => {
    const now = Date.now();
    const text = "why i type /usage in chat, it doesn't show the panel";
    const p = [{ id: 1, text, at: now }];
    // Claude Code 2.1.35x wraps a paste in pasted_content tags.
    const wrapped = `<pasted_content id="04b6">\n${text}\n</pasted_content id="04b6">`;
    expect(settlePending(p, [{ index: 0, role: ChatRole.USER, text: wrapped, atUnixMs: BigInt(now + 500) }] as never)).toEqual([]);
    // Recorded differently still: the next user record after the send settles it.
    expect(settlePending(p, [{ index: 0, role: ChatRole.USER, text: "something else", atUnixMs: BigInt(now + 3_000) }] as never)).toEqual([]);
    // A record from before the send does not.
    expect(settlePending(p, [{ index: 0, role: ChatRole.USER, text: "something else", atUnixMs: BigInt(now - 30_000) }] as never)).toHaveLength(1);
    // Two pending, one record that matches the second by text: the text match wins, the first stays.
    const two = [{ id: 1, text: "first message here", at: now }, { id: 2, text: "second message here", at: now + 100 }];
    expect(settlePending(two, [{ index: 0, role: ChatRole.USER, text: "second message here", atUnixMs: BigInt(now + 1_000) }] as never).map((x) => x.id)).toEqual([1]);
  });
});
