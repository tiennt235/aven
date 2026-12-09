import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AssistantActionStatus } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";
import { getThemeState, resetThemes } from "../theme/engine.js";

// Action cards (docs/specs/assistant.md §5): what will run, where, every
// parameter, then Run / Dismiss; states pending, running, done, failed,
// dismissed; actionable after reload and in other windows.

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  const p = d.addProject({ path: "/home/dev/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  return { d, wt };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  return render(<App connection={conn} />);
}

const loaded = () => within(sidebar()).findByText("fix-login");
const thePanel = () => within(screen.getByRole("complementary", { name: "AVEN assistant" }));
const card = (title: string) => thePanel().findByRole("region", { name: title });
const resolves = (d: FakeDaemon) => d.callsOf("resolveAssistantAction") as { actionId: string; run: boolean }[];

async function openPanel() {
  fireEvent.click(within(sidebar()).getByRole("button", { name: /^Ask AVEN/ }));
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "AVEN assistant" })).not.toBeNull());
}

function ask(text: string) {
  const box = thePanel().getByRole("textbox", { name: "Message AVEN" });
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
}

const input = {
  tool: "send_agent_input",
  title: "Send input to agent claude-code on fix-login",
  machineName: "laptop (host)",
  paramsJson: JSON.stringify({ agent_id: "agt_1", agent: "claude-code on fix-login", session_id: "ses_1", text: "yes\nthen run `make test`\n" + "x".repeat(600), submit: true }),
};

/** A thread whose reply proposed `a`, already stored (as after a reload). */
function storedCard(d: FakeDaemon, a: Parameters<FakeDaemon["assistant"]["addAction"]>[2]) {
  const th = d.assistant.addThread("Answer the agent", [
    { role: "user", text: "Answer the agent" },
    { role: "assistant", text: "I proposed an answer." },
  ]);
  const action = d.assistant.addAction(th.id, 2, a);
  localStorage.setItem("aven.assistant", JSON.stringify({ width: 400, threadId: th.id }));
  return { th, action };
}

describe("assistant action cards", () => {
  it("shows what will run, then Run goes running → done with an in-app link", async () => {
    const { d, wt } = seeded();
    d.assistant.script = () => [
      { action: { tool: "start_agent", title: "Start agent reviewer on fix-login", machineName: "laptop (host)", paramsJson: JSON.stringify({ worktree_id: wt.id, worktree: "fix-login", profile: "reviewer", kind: "claude-code", prompt: "Review the auth change", skip_permissions: true }) } },
      { text: "I proposed starting the reviewer." },
    ];
    let finish: (() => void) | null = null;
    d.assistant.outcome = (a) => {
      finish = () => d.assistant.finishAction(a.id, { resultJson: JSON.stringify({ summary: "Started agent agt_9", link: `aven://worktree/${wt.id}` }) });
      return null;
    };
    start(d);
    await loaded();
    await openPanel();
    ask("start the reviewer on fix-login");
    const c = within(await card("Start agent reviewer on fix-login"));
    expect(c.getByText("Waiting for you")).toBeTruthy();
    expect(c.getByText("on laptop (host)")).toBeTruthy();
    const params = [...c.getAllByRole("term")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(params).toEqual([
      ["Worktree", "fix-login"],
      ["Profile", "reviewer"],
      ["Kind", "claude-code"],
      ["Prompt", "Review the auth change"],
      ["Skips permission prompts", "yes"],
    ]);
    expect(resolves(d)).toHaveLength(0);

    fireEvent.click(c.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(c.getByText("Running")).toBeTruthy());
    expect((c.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled).toBe(true);
    expect((c.getByRole("button", { name: "Dismiss" }) as HTMLButtonElement).disabled).toBe(true);
    // A second click while it runs sends nothing.
    fireEvent.click(c.getByRole("button", { name: "Run" }));
    expect(resolves(d)).toEqual([expect.objectContaining({ run: true })]);

    act(() => finish!());
    await thePanel().findByText("Started agent agt_9");
    const done = within(await card("Start agent reviewer on fix-login"));
    expect(done.getByText("Done")).toBeTruthy();
    expect(done.queryByRole("button", { name: "Run" })).toBeNull();
    fireEvent.click(done.getByRole("button", { name: "Open worktree" }));
    await waitFor(() => expect(within(main()).getAllByText("fix-login").length).toBeGreaterThan(0));
  });

  it("shows the full text of send_agent_input, scrollable and focusable", async () => {
    const { d } = seeded();
    storedCard(d, input);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card(input.title));
    const text = c.getByLabelText("Text");
    expect(text.tagName).toBe("PRE");
    expect(text.textContent).toBe("yes\nthen run `make test`\n" + "x".repeat(600));
    expect(text.tabIndex).toBe(0);
    expect(c.getByText("Then Enter").nextElementSibling?.textContent).toBe("yes");
  });

  it("says what the daemon removed from send_agent_input text", async () => {
    const { d } = seeded();
    const cleaned = {
      ...input,
      paramsJson: JSON.stringify({ ...JSON.parse(input.paramsJson), text: "echo ok", removed: "1 escape sequence, 1 control character (CR)" }),
    };
    storedCard(d, cleaned);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card(input.title));
    expect(c.getByText("Removed").nextElementSibling?.textContent).toBe("1 escape sequence, 1 control character (CR)");
  });

  it("shows no Removed row when nothing was removed", async () => {
    const { d } = seeded();
    storedCard(d, input);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card(input.title));
    expect(c.queryByText("Removed")).toBeNull();
  });

  it("a failed run shows the error; Dismiss leaves a muted card and runs nothing", async () => {
    const { d } = seeded();
    const { th } = storedCard(d, input);
    d.assistant.addAction(th.id, 2, { tool: "stop_agent", title: "Stop agent codex", machineName: "laptop (host)", paramsJson: '{"agent_id":"agt_2","agent":"codex"}' });
    d.assistant.outcome = () => ({ error: "session ses_1 has exited" });
    start(d);
    await loaded();
    await openPanel();
    const send = within(await card(input.title));
    fireEvent.click(send.getByRole("button", { name: "Run" }));
    await send.findByText("session ses_1 has exited");
    expect(send.getByText("Failed")).toBeTruthy();
    expect(send.getByRole("alert").textContent).toContain("It did not run through");

    const stop = within(await card("Stop agent codex"));
    fireEvent.click(stop.getByRole("button", { name: "Dismiss" }));
    await stop.findByText(/Dismissed\. Nothing ran\./);
    expect(stop.queryByRole("button", { name: "Run" })).toBeNull();
    expect(resolves(d).map((r) => r.run)).toEqual([true, false]);
    expect([...d.assistant.actions.values()].map((a) => a.status)).toEqual([AssistantActionStatus.FAILED, AssistantActionStatus.DISMISSED]);
  });

  it("a pending card stays actionable after reload, and follows another window's click", async () => {
    const { d } = seeded();
    const { action } = storedCard(d, input);
    const second = { tool: "stop_agent", title: "Stop agent codex", machineName: "laptop (host)", paramsJson: '{"agent_id":"agt_2","agent":"codex"}' };
    const other = d.assistant.addAction(action.threadId, 2, second);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card(input.title));
    expect((c.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled).toBe(false);

    // Another window runs the second card: this one shows it done.
    const phone = fakeConnection(d).connect();
    await phone.resolveAssistantAction(other.id, true);
    const s = within(await card("Stop agent codex"));
    await s.findByText("Ran stop_agent");
    expect(s.queryByRole("button", { name: "Run" })).toBeNull();
    // A click there that arrives late returns the state as it is.
    expect((await phone.resolveAssistantAction(other.id, false)).status).toBe(AssistantActionStatus.DONE);
  });

  it("cards are focusable, Run and Dismiss are plain buttons, and no key runs an action", async () => {
    const { d } = seeded();
    storedCard(d, input);
    start(d);
    await loaded();
    await openPanel();
    const el = await card(input.title);
    expect(el.tabIndex).toBe(0);
    el.focus();
    expect(document.activeElement).toBe(el);
    const buttons = within(el).getAllByRole("button");
    expect(buttons.map((b) => [b.textContent, b.tabIndex])).toEqual([
      ["Run", 0],
      ["Dismiss", 0],
    ]);
    for (const key of ["Enter", " ", "r", "Enter"]) {
      fireEvent.keyDown(el, { key });
      fireEvent.keyDown(el, { key, ctrlKey: true });
      fireEvent.keyDown(el, { key, metaKey: true });
    }
    fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(resolves(d)).toHaveLength(0);
  });

  it("a new card while the panel is closed adds an inbox notice that opens the thread", async () => {
    const { d } = seeded();
    d.assistant.script = () => [{ hold: true }];
    start(d);
    await loaded();
    // Another window's run proposes a card; this window's panel is closed.
    const other = fakeConnection(d).connect();
    other.assistantSend({ text: "Answer the agent" }, () => {});
    await waitFor(() => expect(d.assistant.runs.size).toBe(1));
    act(() => void d.assistant.live().action(input));
    const bell = within(sidebar()).getByRole("button", { name: /^Notifications/ });
    await waitFor(() => expect(bell.getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    fireEvent.click(bell);
    const notice = within(sidebar()).getByRole("button", { name: /AVEN proposes an action/ });
    expect(notice.textContent).toContain(input.title);
    fireEvent.click(notice);
    await card(input.title);
    act(() => d.assistant.live().done());
  });
});

describe("theme cards", () => {
  afterEach(() => resetThemes());
  const dusk = {
    name: "Dusk",
    mode: "dark",
    extends: "Aven Green",
    dark: { background: "#14121a", "aven-accent": "#b48cff" },
  };

  it("create_theme previews the theme, shows its JSON collapsed, and Run saves and applies it here", async () => {
    const { d } = seeded();
    storedCard(d, { tool: "create_theme", title: "Create theme Dusk and apply it", machineName: "laptop (host)", paramsJson: JSON.stringify({ theme: dusk, apply: true }) });
    d.assistant.outcome = () => ({ resultJson: JSON.stringify({ summary: "Saved theme Dusk and applied it", applied_by: "client" }) });
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card("Create theme Dusk and apply it"));
    expect(c.getByText(/Preview of Dusk, dark/)).toBeTruthy();
    expect(c.getByText("Theme JSON").closest("details")!.open).toBe(false);
    expect(c.getByLabelText("Theme JSON").textContent).toContain('"#b48cff"');
    fireEvent.click(c.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(getThemeState().applied.theme.id).toBe("user:dusk"));
    expect(document.getElementById("aven-theme")!.textContent).toContain("--aven-accent: #b48cff");
    expect(resolves(d)).toEqual([expect.objectContaining({ run: true })]);
  });

  it("refuses to run a theme this device cannot load, and Dismiss changes nothing", async () => {
    const { d } = seeded();
    const { th } = storedCard(d, { tool: "create_theme", title: "Create theme Bad", machineName: "laptop (host)", paramsJson: JSON.stringify({ theme: { name: "Bad", mode: "dark", dark: { background: "#000000" } } }) });
    d.assistant.addAction(th.id, 2, { tool: "apply_theme", title: "Apply theme Clay", machineName: "laptop (host)", paramsJson: JSON.stringify({ theme_id: "clay", theme: "Clay" }) });
    start(d);
    await loaded();
    await openPanel();
    const bad = within(await card("Create theme Bad"));
    expect(bad.getByRole("list", { name: "Problems" }).textContent).toMatch(/missing/);
    fireEvent.click(bad.getByRole("button", { name: "Run" }));
    await bad.findByText(/^Not run:/);
    expect(resolves(d)).toEqual([]);

    const clay = within(await card("Apply theme Clay"));
    expect(clay.getByText(/Preview of Clay/)).toBeTruthy();
    fireEvent.click(clay.getByRole("button", { name: "Dismiss" }));
    await clay.findByText(/Dismissed\. Nothing ran\./);
    expect(getThemeState().applied.theme.id).toBe("aven-green");
  });
});
