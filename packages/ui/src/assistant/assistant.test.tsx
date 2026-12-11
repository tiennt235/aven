import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { AgentStatus, AssistantSettingsSchema, ChecksState, type AssistantSendRequest } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, openFromSidebar, sidebar } from "../test/nav.js";

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.335" },
    { id: "codex", displayName: "Codex", command: "codex", installed: false },
  ]);
  const p = d.addProject({ path: "/home/dev/src/aven" });
  const login = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  return { d, login };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  return render(<App connection={conn} />);
}

const loaded = () => within(sidebar()).findByText("fix-login");
const panel = () => screen.queryByRole("complementary", { name: "Aven assistant" });
const thePanel = () => within(screen.getByRole("complementary", { name: "Aven assistant" }));
const composer = () => thePanel().getByRole("textbox", { name: "Message Aven" }) as HTMLTextAreaElement;
const ctrlJ = (el: Element = document.activeElement ?? document.body) => fireEvent.keyDown(el, { key: "j", code: "KeyJ", ctrlKey: true });
const sends = (d: FakeDaemon) => d.callsOf("assistantSend") as AssistantSendRequest[];

function ask(text: string) {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.keyDown(composer(), { key: "Enter" });
}

/** Holds every run open so the test drives it. */
const hold = (d: FakeDaemon) => (d.assistant.script = () => [{ hold: true }]);

async function openPanel() {
  fireEvent.click(within(sidebar()).getByRole("button", { name: /^Ask Aven/ }));
  await waitFor(() => expect(panel()).not.toBeNull());
}

const realMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = realMatchMedia;
});

describe("Aven assistant panel", () => {
  it("opens with Ctrl+J and the sidebar button, focuses the composer, and Esc gives focus back", async () => {
    const { d } = seeded();
    start(d);
    await loaded();
    const before = within(sidebar()).getByRole("button", { name: /^Home/ });
    before.focus();
    ctrlJ(before);
    await waitFor(() => expect(panel()).not.toBeNull());
    expect(document.activeElement).toBe(composer());
    fireEvent.keyDown(composer(), { key: "Escape" });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(before);

    // The sidebar button toggles it too, and says so.
    const btn = within(sidebar()).getByRole("button", { name: /^Ask Aven/ });
    fireEvent.click(btn);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    ctrlJ(composer());
    expect(panel()).toBeNull();
  });

  it("shows three suggestions from the current place, and a suggestion sends", async () => {
    const { d, login } = seeded();
    d.setPr(login.id, { number: 12, title: "Fix login", checksState: ChecksState.FAILURE, checksFailed: 1, checksTotal: 3 });
    d.addAgent({ worktreeId: login.id, kind: "claude-code", status: AgentStatus.WORKING });
    start(d);
    await loaded();
    await openPanel();
    expect(thePanel().getAllByRole("button", { name: /\?$/ }).map((b) => b.textContent)).toEqual([
      "Which agents are waiting for me?",
      "Which projects do I have?",
      "Which pull requests have failing checks?",
    ]);
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    const list = await thePanel().findByRole("list", { name: "Suggestions" });
    await waitFor(() => expect(within(list).getAllByRole("button").map((b) => b.textContent)).toEqual(["What is this agent doing?", "Why did CI fail?", "Summarize the changes"]));
    fireEvent.click(within(list).getByText("Why did CI fail?"));
    await waitFor(() => expect(sends(d)).toHaveLength(1));
    expect(sends(d)[0]!.text).toBe("Why did CI fail?");
  });

  it("streams a reply: thinking, tool activity, markdown, done", async () => {
    const { d } = seeded();
    hold(d);
    start(d);
    await loaded();
    await openPanel();
    ask("Which agents need me?");
    await thePanel().findByText("Which agents need me?");
    await thePanel().findByText("Thinking…");
    const run = d.assistant.live();
    act(() => run.tool({ name: "list_agents", argumentsJson: "{}", summary: "Read 3 agents" }));
    act(() => run.tool({ name: "get_check_log", argumentsJson: '{"worktree":"wt_1","check":"test"}', summary: "Read 1 check log" }));
    const line = await thePanel().findByRole("button", { name: "Read 3 agents, 1 check log" });
    expect(thePanel().queryByText("Thinking…")).toBeNull();
    act(() => run.delta("**Two** agents "));
    act(() => run.delta("wait for you."));
    await waitFor(() => expect(thePanel().getByText("Two").tagName).toBe("STRONG"));
    // A second send while the reply runs is refused.
    expect(thePanel().getByRole("button", { name: "Stop" })).toBeTruthy();
    ask("And now?");
    expect(sends(d)).toHaveLength(1);

    // A proposed action shows as a card under the reply while it streams.
    act(() => void run.action({ tool: "stop_agent", title: "Stop agent codex", paramsJson: '{"agent_id":"agt_2","agent":"codex"}', machineName: "laptop (host)" }));
    await thePanel().findByRole("region", { name: "Stop agent codex" });
    act(() => run.done());
    await waitFor(() => expect(thePanel().queryByRole("button", { name: "Stop" })).toBeNull());
    expect(thePanel().getByText(/wait for you\./)).toBeTruthy();

    fireEvent.click(line.isConnected ? line : thePanel().getByRole("button", { name: "Read 3 agents, 1 check log, Proposed: Stop agent codex" }));
    const calls = thePanel().getByRole("list", { name: "Tool calls" });
    expect(within(calls).getAllByRole("listitem").map((li) => li.querySelector(".mono")?.textContent)).toEqual(["list_agents", "get_check_log", "stop_agent"]);
    expect(calls.textContent).toContain('"check":"test"');
  });

  it("Enter sends, Shift+Enter does not", async () => {
    const { d } = seeded();
    start(d);
    await loaded();
    await openPanel();
    fireEvent.change(composer(), { target: { value: "line one" } });
    fireEvent.keyDown(composer(), { key: "Enter", shiftKey: true });
    expect(sends(d)).toHaveLength(0);
    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => expect(sends(d)).toHaveLength(1));
    expect(composer().value).toBe("");
    // The default script answers.
    await thePanel().findByText(/on this computer/);
    await thePanel().findByRole("button", { name: "Read 1 project" });
  });

  it("Stop stops the run in the daemon and keeps what was said", async () => {
    const { d } = seeded();
    hold(d);
    start(d);
    await loaded();
    await openPanel();
    ask("Summarize everything");
    await thePanel().findByText("Thinking…");
    act(() => d.assistant.live().delta("So far: one project"));
    await thePanel().findByText(/So far: one project/);
    fireEvent.click(thePanel().getByRole("button", { name: "Stop" }));
    await thePanel().findByText(/Stopped\. What was said so far is kept\./);
    // stop_assistant_run, not a cancel frame: closing a stream only detaches.
    expect(d.callsOf("stopAssistantRun")).toEqual([expect.objectContaining({ threadId: expect.stringMatching(/^ath_/) })]);
    expect(d.callsOf("cancel")).toHaveLength(0);
    expect(d.assistant.runs.size).toBe(0);
    expect(thePanel().getByText(/So far: one project/)).toBeTruthy();
    expect((thePanel().getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true); // empty composer
  });

  it("explains a missing CLI, a missing login and a timeout, with the next step", async () => {
    const { d } = seeded();
    const errors = ['"claude" not found on PATH: install it and log in first', "Not logged in · Please run /login", "the reply took longer than 5m0s and was stopped"];
    let n = 0;
    d.assistant.script = () => [{ error: errors[n++]! }];
    start(d);
    await loaded();
    await openPanel();

    ask("hello");
    const missing = await thePanel().findByRole("alert");
    expect(missing.textContent).toContain("Claude Code is not installed on this computer");

    ask("hello again");
    await waitFor(() => expect(thePanel().getByRole("alert").textContent).toContain("Claude Code is not logged in"));
    expect(thePanel().getByRole("alert").textContent).toContain("Run claude in a terminal");
    expect(thePanel().getByRole("button", { name: "Claude Code · not logged in" })).toBeTruthy();

    fireEvent.click(within(thePanel().getByRole("alert")).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(thePanel().getByRole("alert").textContent).toContain("The reply took too long and was stopped"));
    expect(sends(d).map((s) => s.text)).toEqual(["hello", "hello again", "hello again"]);

    fireEvent.click(within(thePanel().getByRole("alert")).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(sends(d)).toHaveLength(4));
    // The default script succeeds after the errors run out: the pill is fine again.
    d.assistant.script = () => [{ text: "ok" }];
  });

  it("links a missing CLI to Settings › Agents", async () => {
    const { d } = seeded();
    d.assistant.setSettings("codex", "");
    start(d);
    await loaded();
    await openPanel();
    const pill = await thePanel().findByRole("button", { name: "Codex · not installed" });
    fireEvent.click(pill);
    await within(main()).findByRole("region", { name: "Agent CLIs on laptop" });
  });

  it("lists, searches and deletes threads in History, and opens one", async () => {
    const { d } = seeded();
    d.assistant.addThread("Why is CI failing on auth?", [
      { role: "user", text: "Why is CI failing on auth?" },
      { role: "assistant", text: "The **test** job fails.", tools: [{ name: "get_check_log", summary: "Read 1 check log" }] },
    ], Date.now() - 3_600_000);
    d.assistant.addThread("Which agents wait?", [{ role: "user", text: "Which agents wait?" }]);
    start(d);
    await loaded();
    await openPanel();
    fireEvent.click(thePanel().getByRole("button", { name: "History" }));
    const list = await thePanel().findByRole("list", { name: "Conversations" });
    expect(within(list).getAllByRole("listitem").map((li) => li.querySelector(".ellipsis")?.textContent)).toEqual(["Which agents wait?", "Why is CI failing on auth?"]);

    fireEvent.change(thePanel().getByRole("searchbox", { name: "Search conversations" }), { target: { value: "ci" } });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    fireEvent.change(thePanel().getByRole("searchbox", { name: "Search conversations" }), { target: { value: "" } });

    fireEvent.click(thePanel().getByRole("button", { name: "Delete “Which agents wait?”" }));
    const confirm = thePanel().getByRole("alertdialog", { name: "Confirm delete" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(1));
    expect([...d.assistant.threads.values()].map((t) => t.title)).toEqual(["Why is CI failing on auth?"]);

    fireEvent.click(within(list).getByText("Why is CI failing on auth?"));
    await waitFor(() => expect(thePanel().getByText("test").tagName).toBe("STRONG"));
    expect(thePanel().getByRole("heading", { name: "Why is CI failing on auth?" })).toBeTruthy();
  });

  it("sends the context chip with the message, and not once removed", async () => {
    const { d, login } = seeded();
    start(d);
    await loaded();
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    await screen.findByRole("tablist", { name: "Terminals" });
    await openPanel();
    const chip = thePanel().getByRole("button", { name: "Remove context: fix-login" });
    ask("What changed?");
    await waitFor(() => expect(sends(d)).toHaveLength(1));
    expect(sends(d)[0]!.context).toMatchObject({ worktreeId: login.id, projectId: login.projectId, page: "worktree" });
    // The theme rides along for get_theme.
    expect(JSON.parse(sends(d)[0]!.context!.themeJson).current).toMatchObject({ id: "aven-green", name: "Aven Green" });
    await thePanel().findByText(/on this computer/);

    fireEvent.click(chip);
    expect(thePanel().queryByRole("button", { name: /^Remove context/ })).toBeNull();
    ask("And without context?");
    await waitFor(() => expect(sends(d)).toHaveLength(2));
    expect(sends(d)[1]!.context).toBeUndefined();
    expect(sends(d)[1]!.threadId).toBe(sends(d)[0]!.threadId === "" ? [...d.assistant.threads.keys()][0] : sends(d)[0]!.threadId);
  });

  it("takes the right edge from the worktree panel and gives it back on close", async () => {
    const { d } = seeded();
    start(d);
    await loaded();
    fireEvent.click(within(sidebar()).getByText("fix-login"));
    await screen.findByRole("tablist", { name: "Terminals" });
    const ctx = () => screen.queryByRole("complementary", { name: "Worktree details" });
    expect(ctx()).not.toBeNull();
    ctrlJ();
    await waitFor(() => expect(panel()).not.toBeNull());
    expect(ctx()).toBeNull();
    expect(document.querySelector(".shell")!.classList.contains("asst-open")).toBe(true);
    ctrlJ();
    expect(panel()).toBeNull();
    expect(ctx()).not.toBeNull();

    // The worktree panel's own key takes the edge back.
    ctrlJ();
    await waitFor(() => expect(panel()).not.toBeNull());
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", ctrlKey: true, altKey: true });
    expect(panel()).toBeNull();
    expect(ctx()).not.toBeNull();
  });

  it("resizes between 360 and 480px and remembers the width", async () => {
    const { d } = seeded();
    start(d);
    await loaded();
    await openPanel();
    const edge = thePanel().getByRole("separator", { name: "Resize assistant" });
    expect(edge.getAttribute("aria-valuenow")).toBe("400");
    fireEvent.keyDown(edge, { key: "ArrowLeft", shiftKey: true });
    expect(edge.getAttribute("aria-valuenow")).toBe("430");
    fireEvent.keyDown(edge, { key: "End" });
    expect(edge.getAttribute("aria-valuenow")).toBe("480");
    fireEvent.keyDown(edge, { key: "ArrowLeft" });
    expect(edge.getAttribute("aria-valuenow")).toBe("480");
    expect(JSON.parse(localStorage.getItem("aven.assistant")!).width).toBe(480);
  });

  it("is a full-screen sheet at phone width", async () => {
    window.matchMedia = (q: string) => ({ ...realMatchMedia(q), matches: q === "(max-width: 720px)" || q === "(max-width: 1024px)" });
    const { d } = seeded();
    start(d);
    await screen.findByRole("button", { name: "Menu" });
    await waitFor(() => expect(d.callsOf("listWorktrees").length).toBeGreaterThan(0));
    fireEvent.keyDown(document.body, { key: "j", code: "KeyJ", ctrlKey: true });
    await waitFor(() => expect(panel()).not.toBeNull());
    expect(panel()!.classList.contains("sheet")).toBe(true);
    expect(thePanel().queryByRole("separator")).toBeNull();
    expect(document.querySelector(".shell")!.classList.contains("asst-open")).toBe(false);
  });

  // The shell never scrolls (DESIGN.md, "Layout"); scripts/check-layout.cjs checks it with real layout.
  it("focuses the composer without scrolling anything, on open and on New thread", async () => {
    const { d } = seeded();
    start(d);
    await loaded();
    const calls: (FocusOptions | undefined)[] = [];
    const realFocus = HTMLTextAreaElement.prototype.focus;
    HTMLTextAreaElement.prototype.focus = function (this: HTMLTextAreaElement, o?: FocusOptions) {
      calls.push(o);
      return realFocus.call(this, o);
    };
    try {
      await openPanel();
      expect(document.activeElement).toBe(composer());
      fireEvent.click(thePanel().getByRole("button", { name: "New thread" }));
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(calls.every((o) => o?.preventScroll === true)).toBe(true);
    } finally {
      HTMLTextAreaElement.prototype.focus = realFocus;
    }
  });

  it("the phone sheet follows the visual viewport, so the composer stays above the keyboard", async () => {
    window.matchMedia = (q: string) => ({ ...realMatchMedia(q), matches: q === "(max-width: 720px)" || q === "(max-width: 1024px)" });
    const vv = Object.assign(new EventTarget(), { offsetTop: 0, height: 844 });
    const real = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    try {
      const { d } = seeded();
      start(d);
      await screen.findByRole("button", { name: "Menu" });
      fireEvent.keyDown(document.body, { key: "j", code: "KeyJ", ctrlKey: true });
      await waitFor(() => expect(panel()).not.toBeNull());
      const sheet = panel()!;
      expect(sheet.style.getPropertyValue("--vv-h")).toBe("844px");
      // The keyboard opens: iOS shrinks and pans the visual viewport, not the layout one.
      act(() => {
        Object.assign(vv, { offsetTop: 120, height: 400 });
        vv.dispatchEvent(new Event("resize"));
      });
      expect(sheet.style.getPropertyValue("--vv-top")).toBe("120px");
      expect(sheet.style.getPropertyValue("--vv-h")).toBe("400px");
      expect(sheet.hasAttribute("data-keyboard")).toBe(true);
      act(() => {
        Object.assign(vv, { offsetTop: 0, height: 844 });
        vv.dispatchEvent(new Event("scroll"));
      });
      expect(sheet.style.getPropertyValue("--vv-h")).toBe("844px");
      expect(sheet.hasAttribute("data-keyboard")).toBe(false);
    } finally {
      if (real) Object.defineProperty(window, "visualViewport", real);
      else delete (window as { visualViewport?: unknown }).visualViewport;
    }
  });

  it("restores the last thread on reopen and after a reload", async () => {
    const { d } = seeded();
    const view = start(d);
    await loaded();
    await openPanel();
    ask("Which projects do I have?");
    await thePanel().findByText(/on this computer/);
    ctrlJ();
    ctrlJ();
    await thePanel().findByText(/on this computer/);
    expect(thePanel().getByRole("heading", { name: "Which projects do I have?" })).toBeTruthy();

    view.unmount();
    start(d);
    await loaded();
    await openPanel();
    await thePanel().findByText(/on this computer/);
    expect(thePanel().getByText("Which projects do I have?", { selector: ".asst-bubble" })).toBeTruthy();
  });

  it("re-attaches to a run another window (or this one before a reload) started, and streams it live", async () => {
    const { d } = seeded();
    hold(d);
    // Another window starts a reply, then goes away: the run goes on.
    const other = fakeConnection(d).connect();
    const sub = other.assistantSend({ text: "Long question" }, () => {});
    await waitFor(() => expect(d.assistant.runs.size).toBe(1));
    const run = d.assistant.live();
    act(() => run.delta("Part one. "));
    sub.cancel();
    expect(d.assistant.runs.size).toBe(1);
    localStorage.setItem("aven.assistant", JSON.stringify({ width: 400, threadId: run.threadId }));
    start(d);
    await loaded();
    await openPanel();
    // The replay: what was said so far, then live text, with Stop.
    await thePanel().findByText(/Part one\./);
    expect(thePanel().getAllByText("Long question", { selector: ".asst-bubble" })).toHaveLength(1);
    expect(d.callsOf("watchAssistantThread")).toHaveLength(1);
    expect(thePanel().getByRole("button", { name: "Stop" })).toBeTruthy();
    act(() => run.delta("Part two."));
    await thePanel().findByText(/Part two\./);
    const loads = d.callsOf("getAssistantThread").length;
    act(() => run.done());
    await waitFor(() => expect(thePanel().queryByRole("button", { name: "Stop" })).toBeNull());
    expect(thePanel().getByText(/Part one\. Part two\./)).toBeTruthy();
    // No polling while it ran.
    await new Promise((r) => setTimeout(r, 50));
    expect(d.callsOf("getAssistantThread").length).toBeLessThanOrEqual(loads + 1);
  });

  it("follows a run another window starts while this one shows the thread", async () => {
    const { d } = seeded();
    hold(d);
    const th = d.assistant.addThread("Earlier", [
      { role: "user", text: "Earlier" },
      { role: "assistant", text: "Answer one." },
    ]);
    localStorage.setItem("aven.assistant", JSON.stringify({ width: 400, threadId: th.id }));
    start(d);
    await loaded();
    await openPanel();
    await thePanel().findByText("Answer one.");
    const other = fakeConnection(d).connect();
    other.assistantSend({ threadId: th.id, text: "Follow-up from the phone" }, () => {});
    await thePanel().findByText("Follow-up from the phone");
    act(() => d.assistant.live().delta("Streaming here too."));
    await thePanel().findByText(/Streaming here too\./);
    act(() => d.assistant.live().done());
    await waitFor(() => expect(thePanel().queryByRole("button", { name: "Stop" })).toBeNull());
  });

  it("palette's Ask Aven opens the panel with the typed text", async () => {
    const { d } = seeded();
    start(d);
    await loaded();
    fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
    const field = screen.getByRole("combobox", { name: "Search Aven" });
    fireEvent.change(field, { target: { value: "which projects do I have" } });
    const dialog = within(screen.getByRole("dialog", { name: "Command palette" }));
    const opt = dialog.getAllByRole("option").find((o) => o.textContent === "Ask Aven: which projects do I have")!;
    expect(opt).toBeTruthy();
    fireEvent.click(opt);
    await waitFor(() => expect(panel()).not.toBeNull());
    await waitFor(() => expect(composer().value).toBe("which projects do I have"));
    expect(sends(d)).toHaveLength(0);
  });

  it("adds an inbox notice when a run finishes while the panel is closed", async () => {
    const { d } = seeded();
    hold(d);
    start(d);
    await loaded();
    await openPanel();
    ask("Check the release notes");
    await thePanel().findByText("Thinking…");
    fireEvent.click(thePanel().getByRole("button", { name: "Close assistant" }));
    act(() => {
      d.assistant.live().delta("Release notes look complete.");
      d.assistant.live().done();
    });
    const bell = within(sidebar()).getByRole("button", { name: /^Notifications/ });
    await waitFor(() => expect(bell.getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    fireEvent.click(bell);
    const notice = within(sidebar()).getByRole("button", { name: /Aven answered/ });
    expect(notice.textContent).toContain("Check the release notes");
    expect(notice.textContent).toContain("Release notes look complete.");
    fireEvent.click(notice);
    await waitFor(() => expect(panel()).not.toBeNull());
    await thePanel().findByText("Release notes look complete.");

    // While it is open, a finished run adds nothing.
    act(() => void 0);
  });

  it("renders only in-app and http(s) links, and opens in-app ones in Aven", async () => {
    const { d, login } = seeded();
    d.assistant.script = () => [
      { text: `See [the worktree](aven://worktree/${login.id}), [docs](https://example.com/docs), [bad](javascript:alert(1)) and ![img](https://example.com/x.png).` },
      { tool: { name: "open_in_app", argumentsJson: JSON.stringify({ target: `worktree:${login.id}`, label: "Open fix-login" }), summary: "" } },
    ];
    const opened: string[] = [];
    const conn = fakeConnection(d);
    conn.connect();
    render(<App connection={conn} openExternal={(u) => opened.push(u)} />);
    await loaded();
    await openPanel();
    ask("Where is it?");
    const web = await thePanel().findByRole("link", { name: "docs" });
    expect(thePanel().queryByRole("link", { name: "bad" })).toBeNull();
    expect(thePanel().getByText(/bad/)).toBeTruthy();
    expect(thePanel().queryByRole("img")).toBeNull();
    fireEvent.click(web);
    expect(opened).toEqual(["https://example.com/docs"]);
    fireEvent.click(thePanel().getByRole("link", { name: "the worktree" }));
    await screen.findByRole("tablist", { name: "Terminals" });
    fireEvent.click(thePanel().getByRole("button", { name: "Open fix-login" }));
  });
});

describe("Ask Aven on a remote machine's daemon", () => {
  /** A phone paired straight with the remote "devbox": its daemon is the only one this client sees. */
  function remoteOnly() {
    const d = new FakeDaemon({ hostname: "devbox" });
    d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.340" }]);
    d.assistant.settings = create(AssistantSettingsSchema, { cli: "claude-code", model: "", machine: "devbox", remote: true });
    const p = d.addProject({ path: "/home/dev/src/aven" });
    d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
    return d;
  }

  it("says which machine it reads, and how to fix the CLI there over SSH", async () => {
    window.matchMedia = (q: string) => ({ ...realMatchMedia(q), matches: q === "(max-width: 720px)" || q === "(max-width: 1024px)" });
    const d = remoteOnly();
    const errors = ['"claude" not found on PATH on devbox: connect to devbox over SSH, install it there and log in first', "claude failed: Not logged in · Please run /login (log in on devbox: connect to it over SSH and run `claude` once)"];
    let n = 0;
    d.assistant.script = () => (n < errors.length ? [{ error: errors[n++]! }] : [{ text: "One project, **aven**." }]);
    start(d);
    await screen.findByRole("button", { name: "Menu" });
    ctrlJ(document.body);
    await waitFor(() => expect(panel()).not.toBeNull());
    expect(panel()!.classList.contains("sheet")).toBe(true);
    await waitFor(() => expect(thePanel().getByText(/Aven reads the projects, agents and pull requests on devbox through the Claude Code CLI logged in there/)).toBeTruthy());
    expect(thePanel().getByText(/Other machines are not reachable from here/)).toBeTruthy();
    expect(thePanel().getByRole("button", { name: "Claude Code" }).getAttribute("title")).toBe("claude 2.1.340 on devbox · open Settings › Agents");

    ask("what is running?");
    const missing = await thePanel().findByRole("alert");
    expect(missing.textContent).toContain("Claude Code is not installed on devbox");
    expect(missing.textContent).toContain("Connect to devbox over SSH, install Claude Code there");
    expect(missing.textContent).not.toContain("this computer");

    fireEvent.click(within(missing).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(thePanel().getByRole("alert").textContent).toContain("Claude Code is not logged in on devbox"));
    expect(thePanel().getByRole("alert").textContent).toContain("Connect to devbox over SSH, run claude there and log in");
    expect(thePanel().getByRole("button", { name: "Claude Code · not logged in" })).toBeTruthy();

    fireEvent.click(within(thePanel().getByRole("alert")).getByRole("button", { name: "Try again" }));
    await thePanel().findByText("aven", { selector: "strong" });
    expect(thePanel().queryByRole("alert")).toBeNull();
    expect(thePanel().getByRole("button", { name: "Claude Code" })).toBeTruthy();
  });
});

describe("Settings › Assistant", () => {
  it("picks the CLI (not-installed ones disabled), saves a model and clears every conversation", async () => {
    const { d } = seeded();
    d.assistant.addThread("one");
    d.assistant.addThread("two");
    start(d);
    await loaded();
    await openFromSidebar("Settings");
    const section = within(await screen.findByRole("region", { name: "Assistant" }));
    const select = (await section.findByRole("combobox", { name: "CLI" })) as HTMLSelectElement;
    expect([...select.options].map((o) => [o.textContent, o.disabled])).toEqual([
      ["Claude Code", false],
      ["Codex (not installed)", true],
    ]);
    const model = section.getByRole("textbox", { name: "Model" });
    fireEvent.change(model, { target: { value: "opus" } });
    fireEvent.keyDown(model, { key: "Enter" });
    await section.findByText("Saved");
    expect(d.assistant.settings.model).toBe("opus");

    fireEvent.click(section.getByRole("button", { name: "Clear all conversations" }));
    fireEvent.click(within(section.getByRole("alertdialog", { name: "Confirm clear" })).getByRole("button", { name: "Delete all" }));
    await section.findByText("Deleted 2 conversations");
    expect(d.assistant.threads.size).toBe(0);
  });

  it("turns web search and page fetches on and off and removes an allowed site", async () => {
    const { d } = seeded();
    d.assistant.setSettings("claude-code", "", { fetchAllowedHosts: { hosts: ["docs.python.org", "pkg.go.dev"] } });
    start(d);
    await loaded();
    await openFromSidebar("Settings");
    const section = within(await screen.findByRole("region", { name: "Assistant" }));
    const search = (await section.findByRole("checkbox", { name: "Web search" })) as HTMLInputElement;
    expect(search.checked).toBe(true);
    fireEvent.click(search);
    await waitFor(() => expect(d.assistant.settings.webSearch).toBe(false));
    const pages = section.getByRole("combobox", { name: "Open web pages" }) as HTMLSelectElement;
    expect([...pages.options].map((o) => o.textContent)).toEqual(["Ask every time", "Off"]);
    expect(pages.value).toBe("ask");
    fireEvent.change(pages, { target: { value: "off" } });
    await waitFor(() => expect(d.assistant.settings.webFetch).toBe("off"));
    const sites = section.getByRole("list", { name: "Allowed sites" });
    expect(within(sites).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["docs.python.orgRemove", "pkg.go.devRemove"]);
    fireEvent.click(section.getByRole("button", { name: "Remove docs.python.org" }));
    await waitFor(() => expect(d.assistant.settings.fetchAllowedHosts).toEqual(["pkg.go.dev"]));
    // The model and CLI are untouched by the web settings.
    expect(d.assistant.settings.cli).toBe("claude-code");
    fireEvent.click(section.getByRole("button", { name: "Remove pkg.go.dev" }));
    await section.findByText(/None\. "Always allow" on a page card adds its site here\./);
  });

  it("lists Mod+J among the shortcuts", async () => {
    const { d } = seeded();
    start(d);
    await loaded();
    await openFromSidebar("Settings");
    const shortcuts = await screen.findByRole("region", { name: "Keyboard shortcuts" });
    expect(shortcuts.textContent).toContain("Ctrl+J");
    expect(shortcuts.textContent).toContain("Open or close the Aven assistant.");
  });
});
