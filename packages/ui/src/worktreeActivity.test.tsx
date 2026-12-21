import { beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { AgentSchema, AgentStatus, WorktreeActivityKind, type Agent } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";
import { activityAge, activityFact, agentLines, markAgentsSeen, resetSeenAgents, worktreeLead } from "./worktreeActivity.js";

const MIN = 60_000;
const now = new Date(2026, 11, 11, 15, 0).getTime();

function agent(status: AgentStatus, kind = "claude-code", id = `agt_${Math.random()}`): Agent {
  return create(AgentSchema, { id, kind, status, worktreeId: "wt_1", updatedAtUnixMs: 1000n });
}

beforeEach(() => {
  localStorage.clear();
  resetSeenAgents();
});

describe("activityAge", () => {
  it("counts now, minutes, hours, days, weeks, then a short date", () => {
    expect(activityAge(0n, now)).toBe("");
    expect(activityAge(now - 30_000, now)).toBe("now");
    expect(activityAge(now + 5000, now)).toBe("now");
    expect(activityAge(now - 5 * MIN, now)).toBe("5m");
    expect(activityAge(now - 3 * 60 * MIN, now)).toBe("3h");
    expect(activityAge(now - 2 * 24 * 60 * MIN, now)).toBe("2d");
    expect(activityAge(now - 3 * 7 * 24 * 60 * MIN, now)).toBe("3w");
    expect(activityAge(new Date(2026, 10, 4, 9).getTime(), now)).toBe("Nov 4");
    expect(activityAge(new Date(2025, 10, 4, 9).getTime(), now)).toBe("Nov 4, 2025");
  });
});

describe("activityFact", () => {
  it("says the local time and what it was; the date joins it on other days", () => {
    const at = BigInt(new Date(2026, 11, 11, 14, 32).getTime());
    expect(activityFact({ lastActivityUnixMs: at, lastActivityKind: WorktreeActivityKind.TERMINAL }, now)).toBe("Last activity 14:32 · terminal output");
    const old = BigInt(new Date(2026, 10, 4, 9, 5).getTime());
    expect(activityFact({ lastActivityUnixMs: old, lastActivityKind: WorktreeActivityKind.COMMIT }, now)).toBe("Last activity Nov 4, 09:05 · commit");
    expect(activityFact({ lastActivityUnixMs: 0n, lastActivityKind: WorktreeActivityKind.UNSPECIFIED }, now)).toBe("");
  });
});

describe("worktreeLead", () => {
  it("shows the most urgent state: needs input, error, working, unseen done; nothing for idle", () => {
    expect(worktreeLead([], {})).toBeNull();
    expect(worktreeLead([agent(AgentStatus.IDLE)], {})).toBeNull();
    expect(worktreeLead([agent(AgentStatus.STARTING)], {})).toMatchObject({ state: "working", label: "Claude Code: working" });
    expect(worktreeLead([agent(AgentStatus.WORKING), agent(AgentStatus.NEEDS_INPUT, "codex")], {})).toMatchObject({
      state: "needs-input",
      status: AgentStatus.NEEDS_INPUT,
      label: "2 agents: 1 needs input, 1 working",
    });
    expect(worktreeLead([agent(AgentStatus.DONE), agent(AgentStatus.ERROR)], {})).toMatchObject({ state: "error", label: "2 agents: 1 error, 1 done" });
    // The sidebar row leaves errors out: the next state shows, else the branch glyph.
    expect(worktreeLead([agent(AgentStatus.DONE), agent(AgentStatus.ERROR)], {}, { errors: false })).toMatchObject({ state: "done", label: "Claude Code: done" });
    expect(worktreeLead([agent(AgentStatus.ERROR)], {}, { errors: false })).toBeNull();
  });

  it("names an agent by its title when it has one", () => {
    const a = create(AgentSchema, { ...agent(AgentStatus.NEEDS_INPUT), title: "Fix the login redirect loop", statusDetail: "Allow Bash: pnpm test" });
    expect(worktreeLead([a], {})?.label).toBe("Fix the login redirect loop: needs input");
    expect(agentLines([a], {})[0]).toMatch(/^Fix the login redirect loop: .* · Allow Bash: pnpm test$/);
  });

  it("drops a done agent once seen at that update, and brings it back when it finishes again", () => {
    const a = agent(AgentStatus.DONE, "claude-code", "agt_x");
    expect(worktreeLead([a], {})).toMatchObject({ state: "done", label: "Claude Code: done" });
    markAgentsSeen([a]);
    const seen = JSON.parse(localStorage.getItem("aven.seenAgents")!) as Record<string, string>;
    expect(worktreeLead([a], seen)).toBeNull();
    expect(agentLines([a], seen)).toEqual([]);
    expect(worktreeLead([create(AgentSchema, { ...a, updatedAtUnixMs: 2000n })], seen)).toMatchObject({ state: "done" });
  });
});

describe("sidebar worktree row", () => {
  function start(d: FakeDaemon) {
    const conn = fakeConnection(d);
    conn.connect();
    render(<App connection={conn} />);
  }

  it("leads with the agent state, ends with the last activity, and keeps the facts in the tooltip and description", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const p = d.addProject({ path: "/src/aven" });
    const at = BigInt(Date.now() - 5 * MIN);
    const fix = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login", dirty: true, lastActivityUnixMs: at, lastActivityKind: WorktreeActivityKind.TERMINAL });
    const ag = d.addAgent({ worktreeId: fix.id, kind: "claude-code", status: AgentStatus.NEEDS_INPUT, statusDetail: "Allow Bash?" });
    start(d);
    const row = (await within(sidebar()).findByText("fix-login")).closest("button")!;
    // One lead mark (no pencil, no trailing marks); its name says which agent and state.
    expect(within(row).getAllByRole("img").map((i) => i.getAttribute("aria-label"))).toEqual(["Claude Code: needs input"]);
    expect(row.querySelector(".dirty")).toBeNull();
    expect(row.querySelector(".wt-age")!.textContent).toBe("5m");
    expect(row.querySelector(".wt-age")!.getAttribute("aria-hidden")).toBe("true");
    const facts = row.getAttribute("title")!;
    expect(facts).toContain("Uncommitted changes");
    expect(facts).toContain("Claude Code: needs input · Allow Bash?");
    expect(facts).toMatch(/Last activity \d\d:\d\d · terminal output/);
    const desc = document.getElementById(row.getAttribute("aria-describedby")!)!;
    expect(desc.textContent).toContain("Uncommitted changes. Claude Code: needs input · Allow Bash? Last activity");
    expect(row.contains(desc)).toBe(false);

    // Working: a spinner with the same naming.
    d.setAgentStatus(ag.id, AgentStatus.WORKING);
    await waitFor(() => expect(row.querySelector(".wt-spinner")?.getAttribute("aria-label")).toBe("Claude Code: working"));

    // Failed: no error mark on the row; the tooltip still says it, with the error.
    d.setAgentStatus(ag.id, AgentStatus.ERROR, "API Error: Rate limit reached");
    await waitFor(() => expect(row.getAttribute("title")).toContain("Claude Code: error · API Error: Rate limit reached"));
    expect(within(row).queryByRole("img")).toBeNull();
    expect(row.querySelector(".wt-spinner")).toBeNull();
    expect(row.querySelector(".branch-glyph svg")).toBeTruthy();

    // Done: a check until the worktree is opened, then the branch glyph.
    d.setAgentStatus(ag.id, AgentStatus.DONE);
    await waitFor(() => expect(within(row).getByRole("img", { name: "Claude Code: done" })).toBeTruthy());
    fireEvent.click(row);
    await waitFor(() => expect(within(row).queryByRole("img")).toBeNull());
    expect(row.querySelector(".branch-glyph svg")).toBeTruthy();
    cleanup();
  });

  it("shows no time when the daemon knows none", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const p = d.addProject({ path: "/src/aven" });
    d.addWorktree({ projectId: p.id, path: "/w/fresh", branch: "fresh" });
    start(d);
    const row = (await within(sidebar()).findByText("fresh")).closest("button")!;
    expect(row.querySelector(".wt-age")).toBeNull();
    expect(row.getAttribute("title")).not.toContain("Last activity");
    cleanup();
  });
});
