import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentSkillTarget, AgentStatus, DispatchStatus, OrchestrationMessageType } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, openFromSidebar, sidebar } from "../test/nav.js";

afterEach(() => localStorage.clear());

/** A coordinator agent in fix-login that started two workers: one running, one done. */
function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" }]);
  const p = d.addProject({ path: "/home/dev/src/aven" });
  const login = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const wa = d.addWorktree({ projectId: p.id, path: "/w/redirect-tests", branch: "redirect-tests" });
  const wb = d.addWorktree({ projectId: p.id, path: "/w/login-copy", branch: "login-copy" });
  const coord = d.addAgent({ worktreeId: login.id, kind: "claude-code", status: AgentStatus.IDLE });
  const a = d.addAgent({ worktreeId: wa.id, kind: "claude-code", status: AgentStatus.WORKING, parentAgentId: coord.id });
  const b = d.addAgent({ worktreeId: wb.id, kind: "claude-code", status: AgentStatus.IDLE, parentAgentId: coord.id });
  const running = d.addDispatch({ coordinatorAgentId: coord.id, coordinatorSessionId: coord.sessionId, workerAgentId: a.id, worktreeId: wa.id, taskTitle: "Add redirect tests" });
  const done = d.addDispatch({
    coordinatorAgentId: coord.id,
    workerAgentId: b.id,
    worktreeId: wb.id,
    taskTitle: "Fix login copy",
    status: DispatchStatus.DONE,
    summary: "Copy fixed.",
  });
  return { d, login, coord, a, b, running, done };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

const rows = () => [...sidebar().querySelectorAll<HTMLButtonElement>(".nav-row.worktree")];
const row = (name: string) => rows().find((r) => r.querySelector(".mono")?.textContent === name)!;
/** Worktree rows as "name@depth", in sidebar order. */
const tree = () => rows().map((r) => `${r.querySelector(".mono")?.textContent}@${(r.closest("li") as HTMLElement).style.getPropertyValue("--depth")}`);

describe("Workers in the sidebar", () => {
  it("nests a coordinator's workers' worktrees under its worktree, with the task, Stop and a disclosure", async () => {
    const { d, running } = seeded();
    start(d);
    // One row per worker: its worktree, under the coordinator's, never again at top level.
    await waitFor(() => expect(tree()).toEqual(["main@0", "fix-login@0", "redirect-tests@1", "login-copy@1"]));
    expect(sidebar().querySelectorAll(".nav-row.worker")).toHaveLength(0);
    const run = row("redirect-tests");
    expect(run.title.split("\n")[1]).toBe("Worker task: Add redirect tests");
    expect(row("login-copy").title).toContain("Worker task: Fix login copy (reported done)");
    expect(document.getElementById(run.getAttribute("aria-describedby")!)!.textContent).toContain("Worker task: Add redirect tests");
    expect(row("fix-login").getAttribute("aria-expanded")).toBe("true");
    expect(run.hasAttribute("aria-expanded")).toBe(false);

    // Left from a worker's worktree goes up to its coordinator's; Left there folds, Right unfolds and goes in.
    run.focus();
    fireEvent.keyDown(run, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(row("fix-login"));
    fireEvent.keyDown(row("fix-login"), { key: "ArrowLeft" });
    await waitFor(() => expect(tree()).toEqual(["main@0", "fix-login@0"]));
    expect(row("fix-login").getAttribute("aria-expanded")).toBe("false");
    // Remembered per device.
    expect(JSON.parse(localStorage.getItem("aven.nav")!).closedWorktrees).toEqual([expect.stringMatching(/\/wt/)]);
    fireEvent.keyDown(row("fix-login"), { key: "ArrowRight" });
    await waitFor(() => expect(tree()).toHaveLength(4));
    fireEvent.keyDown(row("fix-login"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(row("redirect-tests"));
    // The mouse's disclosure.
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Hide workers of fix-login" }));
    await waitFor(() => expect(tree()).toHaveLength(2));
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Show workers of fix-login" }));
    await waitFor(() => expect(tree()).toHaveLength(4));

    fireEvent.click(row("redirect-tests"));
    await waitFor(() => expect(main().textContent).toContain("redirect-tests"));

    // Stop from the row menu, while it runs only.
    fireEvent.contextMenu(row("login-copy"));
    expect(screen.queryByRole("menuitem", { name: "Stop worker" })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    fireEvent.contextMenu(row("redirect-tests"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop worker" }));
    await waitFor(() => expect(d.dispatches.get(running.id)?.status).toBe(DispatchStatus.STOPPED));
    // Done or stopped, the worktree is still that worker's branch: it stays nested.
    await waitFor(() => expect(row("redirect-tests").title).toContain("(stopped)"));
    expect(tree()).toEqual(["main@0", "fix-login@0", "redirect-tests@1", "login-copy@1"]);
  });

  it("puts a worker's worktree back at top level when its coordinator's worktree is gone, and nests to depth 2", async () => {
    const { d, login, a } = seeded();
    const p = [...d.projects.values()][0]!;
    const deep = d.addWorktree({ projectId: p.id, path: "/w/deep-check", branch: "deep-check" });
    const c = d.addAgent({ worktreeId: deep.id, kind: "claude-code", status: AgentStatus.WORKING, parentAgentId: a.id });
    d.addDispatch({ coordinatorAgentId: a.id, coordinatorSessionId: a.sessionId, workerAgentId: c.id, worktreeId: deep.id, taskTitle: "Check deep", depth: 2 });
    d.addWorktree({ projectId: p.id, path: "/w/mine", branch: "mine" });
    start(d);
    await waitFor(() => expect(tree()).toEqual(["main@0", "fix-login@0", "redirect-tests@1", "deep-check@2", "login-copy@1", "mine@0"]));
    act(() => {
      d.worktrees.delete(login.id);
      d.emit({ case: "worktreeRemoved", value: login.id });
    });
    await waitFor(() => expect(tree()).toEqual(["main@0", "redirect-tests@0", "deep-check@1", "login-copy@0", "mine@0"]));
  });
});

describe("Worker notices", () => {
  it("adds worker-done, questions and failures to the inbox, opening the coordinator's terminal", async () => {
    const { d, coord, running } = seeded();
    start(d);
    await waitFor(() => expect(sidebar().textContent).toContain("redirect-tests"));
    act(() => void d.addMessage({ dispatchId: running.id, type: OrchestrationMessageType.QUESTION, subject: "Keep the old API?", body: "Keep the old API?", toAgentId: coord.id }));
    act(() => void d.addMessage({ dispatchId: running.id, type: OrchestrationMessageType.WORKER_DONE, subject: "Done: Add redirect tests", body: "Tests added.\nAll green.", toAgentId: coord.id }));
    const bell = () => within(sidebar()).getByRole("button", { name: /^Notifications/ });
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 2 unread"));
    fireEvent.click(bell());
    const panel = within(sidebar()).getByRole("dialog", { name: /^Notifications/ });
    const rows = [...panel.querySelectorAll<HTMLButtonElement>(".notice")];
    expect(rows.map((n) => n.querySelector(".notice-head")?.textContent)).toEqual(["Add redirect tests (unread)", "Add redirect tests (unread)"]);
    expect(rows.map((n) => n.querySelector(".notice-verb")?.textContent)).toEqual(["Worker finished", "Worker asks"]);
    expect(rows[1]!.querySelector(".notice-detail")?.textContent).toBe("Keep the old API?");
    expect(rows[0]!.textContent).toContain("aven / redirect-tests");
    expect(rows[0]!.textContent).toContain("Tests added.");
    fireEvent.click(rows[1]!);
    await waitFor(() => expect(main().textContent).toContain("fix-login"));
  });
});

describe("Settings › Agents", () => {
  it("switches agent actions, sets the memory threshold and cap, and installs the skill on click", async () => {
    const { d } = seeded();
    start(d);
    await openFromSidebar("Settings");
    const allow = await screen.findByRole("checkbox", { name: /Let agents start worktrees and agents/ });
    await waitFor(() => expect((allow as HTMLInputElement).checked).toBe(true));
    fireEvent.click(allow);
    await waitFor(() => expect(d.orchestration.allowAgentActions).toBe(false));

    const mem = screen.getByLabelText("Free memory needed") as HTMLInputElement;
    expect(mem.value).toBe("2");
    fireEvent.change(mem, { target: { value: "3.5" } });
    await waitFor(() => expect(d.orchestration.minFreeMemoryBytes).toBe(BigInt(3.5 * 1024 ** 3)));
    const cap = screen.getByLabelText("Most workers per agent") as HTMLInputElement;
    expect(cap.value).toBe("");
    fireEvent.change(cap, { target: { value: "4" } });
    await waitFor(() => expect(d.orchestration.maxWorkers).toBe(4));

    // Nothing is written until the click.
    expect(d.agentSkills.targets.every((t) => !t.installed)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Install the Aven skill for Claude Code" }));
    await screen.findByRole("button", { name: "Remove the Aven skill from Claude Code" });
    expect(d.agentSkills.targets.find((t) => t.target === AgentSkillTarget.CLAUDE_CODE)?.installed).toBe(true);
    expect(d.agentSkills.targets.find((t) => t.target === AgentSkillTarget.CODEX)?.installed).toBe(false);
    expect(screen.getByText("~/.codex/AGENTS.md")).toBeTruthy();
    expect(screen.getByText("~/.claude/skills/aven-*/SKILL.md")).toBeTruthy();
  });
});
