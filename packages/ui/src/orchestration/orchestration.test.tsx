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

const workerRows = () => [...sidebar().querySelectorAll<HTMLButtonElement>(".nav-row.worker")];

describe("Workers in the sidebar", () => {
  it("lists a coordinator's workers under its worktree, opens and stops them", async () => {
    const { d, running } = seeded();
    start(d);
    await waitFor(() => expect(workerRows()).toHaveLength(2));
    const list = within(sidebar()).getByRole("list", { name: "Workers" });
    // Under the coordinator's worktree row.
    expect(list.closest("li")!.querySelector(".nav-row.worktree")!.textContent).toContain("fix-login");
    expect(workerRows().map((r) => r.textContent).sort()).toEqual(["Add redirect tests", "Fix login copy"]);
    const run = workerRows().find((r) => r.textContent === "Add redirect tests")!;
    expect(within(run).getByRole("img").getAttribute("aria-label")).toBe("Worker working");
    const fin = workerRows().find((r) => r.textContent === "Fix login copy")!;
    expect(within(fin).getByRole("img").getAttribute("aria-label")).toBe("Worker reported done");
    expect(fin.title).toContain("Copy fixed.");
    // Only the running one can be stopped.
    expect(within(list).getAllByRole("button", { name: /^Stop worker/ })).toHaveLength(1);

    // Left from a worker goes up to its worktree.
    run.focus();
    fireEvent.keyDown(run, { key: "ArrowLeft" });
    expect(document.activeElement?.textContent).toContain("fix-login");

    fireEvent.click(run);
    await waitFor(() => expect(main().textContent).toContain("redirect-tests"));

    fireEvent.click(within(list).getByRole("button", { name: 'Stop worker "Add redirect tests"' }));
    await waitFor(() => expect(d.dispatches.get(running.id)?.status).toBe(DispatchStatus.STOPPED));
    await waitFor(() => expect(within(list).queryAllByRole("button", { name: /^Stop worker/ })).toHaveLength(0));
  });
});

describe("Worker notices", () => {
  it("adds worker-done, questions and failures to the inbox, opening the coordinator's terminal", async () => {
    const { d, coord, running } = seeded();
    start(d);
    await waitFor(() => expect(workerRows()).toHaveLength(2));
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
