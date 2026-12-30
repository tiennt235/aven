import { describe, expect, it } from "vitest";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  AgentSchema,
  AgentStatus,
  ChecksState,
  DispatchSchema,
  DispatchStatus,
  OrchestrationMessageSchema,
  OrchestrationMessageType,
  ProjectSchema,
  PullRequestSchema,
  ReviewDecision,
  SessionSchema,
  SessionState,
  TransferSchema,
  TransferState,
  WorktreePullRequestSchema,
  WorktreeSchema,
  type Agent,
  type Dispatch,
  type OrchestrationMessage,
  type Transfer,
  type WorktreePullRequest,
} from "@aven/protocol";
import { addNotices, answeredAgents, deriveNotices, dropAnswered, isUnread, MAX_NOTICES, type Notice } from "./notifications.js";
import { seenInTerminal } from "./useNotifications.js";
import { Store, type Section, type StoreState } from "./store.js";
import { AvenClient } from "@aven/protocol";
import { FakeDaemon } from "./test/fakeDaemon.js";

const project = create(ProjectSchema, { id: "p1", name: "aven" });
const worktree = create(WorktreeSchema, { id: "w1", projectId: "p1", branch: "fix-login" });

function state(
  p: {
    loaded?: boolean;
    /** The parts listed; default: every part when loaded, none otherwise. */
    listed?: Section[];
    agents?: Agent[];
    prs?: WorktreePullRequest[];
    transfers?: Transfer[];
    dispatches?: Dispatch[];
    messages?: OrchestrationMessage[];
  } = {},
): StoreState {
  return {
    loaded: p.loaded ?? true,
    listed: new Set(p.listed ?? ((p.loaded ?? true) ? ["agents", "prs", "messages", "transfers", "dispatches", "sessions", "projects", "worktrees"] : [])),
    projects: new Map([[project.id, project]]),
    worktrees: new Map([[worktree.id, worktree]]),
    agents: new Map((p.agents ?? []).map((a) => [a.id, a])),
    prs: new Map((p.prs ?? []).map((x) => [x.worktreeId, x])),
    transfers: new Map((p.transfers ?? []).map((t) => [t.id, t])),
    sessions: new Map(),
    dispatches: new Map((p.dispatches ?? []).map((d) => [d.id, d])),
    messages: new Map((p.messages ?? []).map((m) => [m.id, m])),
  } as unknown as StoreState;
}

const agent = (status: AgentStatus, extra: MessageInitShape<typeof AgentSchema> = {}) =>
  create(AgentSchema, { id: "a1", kind: "claude-code", worktreeId: "w1", sessionId: "s1", status, updatedAtUnixMs: 10n, ...extra });
const pr = (checksState: ChecksState, reviewDecision = ReviewDecision.NONE, number = 128) =>
  create(WorktreePullRequestSchema, {
    worktreeId: "w1",
    pullRequest: create(PullRequestSchema, { number, title: "Fix login", checksState, reviewDecision, checksFailed: 2, checksTotal: 5, updatedAtUnixMs: 20n }),
  });
const transfer = (s: TransferState, error = "") =>
  create(TransferSchema, { id: "t1", srcMachine: "", srcPath: "/home/dev/report.pdf", dstMachine: "m1", dstPath: "/tmp/report.pdf", state: s, error });

describe("deriveNotices", () => {
  it("says nothing on the first listing or before it", () => {
    const loaded = state({ agents: [agent(AgentStatus.NEEDS_INPUT)], prs: [pr(ChecksState.FAILURE)] });
    expect(deriveNotices("", undefined, loaded)).toEqual([]);
    expect(deriveNotices("", state({ loaded: false }), loaded)).toEqual([]);
    expect(deriveNotices("", loaded, loaded)).toEqual([]);
  });

  it("says nothing for a part that lists for the first time after failing", () => {
    // Agents, PRs, messages and transfers each: the part was missing (its listing failed), then it came back.
    const msg = create(OrchestrationMessageSchema, { id: "m1", dispatchId: "d1", type: OrchestrationMessageType.WORKER_DONE, body: "done" });
    const without = state({ listed: ["projects", "worktrees", "sessions", "dispatches"] });
    const back = state({
      agents: [agent(AgentStatus.NEEDS_INPUT)],
      prs: [pr(ChecksState.FAILURE)],
      messages: [msg],
      transfers: [transfer(TransferState.DONE)],
    });
    expect(deriveNotices("", without, back)).toEqual([]);
    expect(answeredAgents("", state({ agents: [agent(AgentStatus.NEEDS_INPUT)], listed: [] }), state())).toEqual([]);
    // Once listed, the same parts are news again.
    expect(deriveNotices("", state(), back).map((n) => n.kind)).toContain("needs-input");
  });

  it("reports an agent needing input, finishing and failing, with place and target", () => {
    const before = state({ agents: [agent(AgentStatus.WORKING)] });
    const [n] = deriveNotices("", before, state({ agents: [agent(AgentStatus.NEEDS_INPUT, { statusDetail: "Allow Bash(ls)?", updatedAtUnixMs: 11n })] }), 1000);
    expect(n).toMatchObject({
      kind: "needs-input",
      machine: "",
      title: "Claude Code",
      verb: "Needs input",
      where: "aven / fix-login",
      detail: "Allow Bash(ls)?",
      atUnixMs: 1000,
      target: { kind: "session", machine: "", worktreeId: "w1", sessionId: "s1" },
    });
    expect(deriveNotices("", before, state({ agents: [agent(AgentStatus.DONE)] }))[0]).toMatchObject({ kind: "agent-done", verb: "Finished" });
    expect(deriveNotices("", before, state({ agents: [agent(AgentStatus.ERROR)] }))[0]?.kind).toBe("agent-error");
    // Working, idle and starting are not news.
    expect(deriveNotices("", state({ agents: [agent(AgentStatus.NEEDS_INPUT)] }), state({ agents: [agent(AgentStatus.WORKING)] }))).toEqual([]);
  });

  it("labels instant agents and keeps machines apart", () => {
    const before = state({ agents: [agent(AgentStatus.WORKING, { instant: true, worktreeId: "" })] });
    const after = state({ agents: [agent(AgentStatus.NEEDS_INPUT, { instant: true, worktreeId: "" })] });
    const [host] = deriveNotices("", before, after);
    const [remote] = deriveNotices("m1", before, after);
    expect(host?.where).toBe("instant");
    // One started from a template is a bot.
    const bot = (st: AgentStatus) => state({ agents: [agent(st, { instant: true, worktreeId: "", profile: "helper" })] });
    expect(deriveNotices("", bot(AgentStatus.WORKING), bot(AgentStatus.NEEDS_INPUT))[0]?.where).toBe("bot");
    expect(remote?.machine).toBe("m1");
    expect(remote?.target).toMatchObject({ machine: "m1" });
    expect(host?.id).not.toBe(remote?.id);
  });

  it("reports PR checks turning failing or passing and changes requested, only on a PR already seen", () => {
    const pending = state({ prs: [pr(ChecksState.PENDING)] });
    const [fail] = deriveNotices("", pending, state({ prs: [pr(ChecksState.FAILURE)] }));
    expect(fail).toMatchObject({
      kind: "checks-failing",
      title: "#128 Fix login",
      verb: "Checks failing",
      where: "aven / fix-login",
      detail: "2 of 5 checks failed",
      target: { kind: "worktree", worktreeId: "w1" },
    });
    expect(deriveNotices("", pending, state({ prs: [pr(ChecksState.SUCCESS)] }))[0]?.kind).toBe("checks-passing");
    // From no checks to passing is not a change worth a notice.
    expect(deriveNotices("", state({ prs: [pr(ChecksState.NONE)] }), state({ prs: [pr(ChecksState.SUCCESS)] }))).toEqual([]);
    const [review] = deriveNotices("", pending, state({ prs: [pr(ChecksState.PENDING, ReviewDecision.CHANGES_REQUESTED)] }));
    expect(review?.kind).toBe("changes-requested");
    // A PR found for the first time, or a new PR number on the branch.
    expect(deriveNotices("", state(), state({ prs: [pr(ChecksState.FAILURE)] }))).toEqual([]);
    expect(deriveNotices("", pending, state({ prs: [pr(ChecksState.FAILURE, ReviewDecision.NONE, 129)] }))).toEqual([]);
  });

  it("reports a copy finishing or failing once", () => {
    const running = state({ transfers: [transfer(TransferState.RUNNING)] });
    const [done] = deriveNotices("", running, state({ transfers: [transfer(TransferState.DONE)] }));
    expect(done).toMatchObject({ kind: "transfer-done", title: "report.pdf", verb: "Copied", route: ["", "m1"], target: { kind: "transfers", transferId: "t1" } });
    const [failed] = deriveNotices("", running, state({ transfers: [transfer(TransferState.FAILED, "disk full")] }));
    expect(failed).toMatchObject({ kind: "transfer-failed", detail: "disk full" });
    const finished = state({ transfers: [transfer(TransferState.DONE)] });
    expect(deriveNotices("", finished, state({ transfers: [transfer(TransferState.DONE)] }))).toEqual([]);
    expect(deriveNotices("", running, state({ transfers: [transfer(TransferState.CANCELLED)] }))).toEqual([]);
  });
});

describe("agents first seen already ended", () => {
  it("are not news: a finish or failure must be seen live", () => {
    const empty = state();
    expect(deriveNotices("", empty, state({ agents: [agent(AgentStatus.DONE)] }))).toEqual([]);
    expect(deriveNotices("", empty, state({ agents: [agent(AgentStatus.ERROR, { statusDetail: "crashed" })] }))).toEqual([]);
    // A question still waiting is: someone has to answer it.
    expect(deriveNotices("", empty, state({ agents: [agent(AgentStatus.NEEDS_INPUT)] }))[0]?.kind).toBe("needs-input");
  });

  it("stay quiet when a re-listing finds agents the first listing missed", async () => {
    // The owner's report: agents that ended a day earlier came back as bare Finished rows.
    const d = new FakeDaemon({ unimplemented: ["listAgents"] });
    d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" }]);
    const p = d.addProject({ path: "/src/aven" });
    const wt = d.addWorktree({ projectId: p.id, path: "/w/general", branch: "general" });
    const a = d.addAgent({ worktreeId: wt.id, kind: "claude-code" });
    d.setAgentStatus(a.id, AgentStatus.DONE);
    const store = new Store({ resyncDelayMs: 0 });
    const notices: Notice[] = [];
    let prev = store.getState();
    store.subscribe(() => {
      const next = store.getState();
      notices.push(...deriveNotices("", prev, next));
      prev = next;
    });
    store.setClient(new AvenClient(d.connect()));
    await waitFor(() => store.getState().loaded);
    // The first listing loaded without its agents (the call failed); the next one has them.
    expect(store.getState().agents.size).toBe(0);
    d.unimplemented.delete("listAgents");
    d.failEvents();
    await waitFor(() => store.getState().agents.has(a.id));
    expect(notices).toEqual([]);
    store.dispose();
  });

  it("stay quiet when a failing listing recovers on its retry", async () => {
    const d = new FakeDaemon();
    const p = d.addProject({ path: "/src/aven" });
    const wt = d.addWorktree({ projectId: p.id, path: "/w/general", branch: "general" });
    const done = d.addAgent({ worktreeId: wt.id, kind: "claude-code" });
    d.setAgentStatus(done.id, AgentStatus.DONE);
    const asking = d.addAgent({ worktreeId: wt.id, kind: "claude-code" });
    d.setAgentStatus(asking.id, AgentStatus.NEEDS_INPUT, "Allow Bash(ls)?");
    d.failing.add("listAgents");
    d.failing.add("listPullRequests");
    const store = new Store({ relistBackoffScale: 0.001 });
    const notices: Notice[] = [];
    let prev = store.getState();
    store.subscribe(() => {
      const next = store.getState();
      notices.push(...deriveNotices("", prev, next));
      prev = next;
    });
    store.setClient(new AvenClient(d.connect()));
    await waitFor(() => d.callsOf("listAgents").length >= 2);
    d.failing.clear();
    await waitFor(() => store.getState().loaded);
    expect(store.getState().agents.size).toBe(2);
    // The question was waiting before the agents listed: the agent list shows it, no notice claims it just came.
    expect(notices).toEqual([]);
    store.dispose();
  });
});

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("what agent notices say", () => {
  const working = state({ agents: [agent(AgentStatus.WORKING, { title: "Fix the login redirect loop" })] });
  const after = (extra: MessageInitShape<typeof AgentSchema>, status = AgentStatus.IDLE, opts = {}, before = working) =>
    deriveNotices("", before, state({ agents: [agent(status, { title: "Fix the login redirect loop", updatedAtUnixMs: 11n, ...extra })] }), 1000, opts);

  it("titles a finished turn by the agent and says what it did", () => {
    const long = "Fixed the redirect loop: the session cookie was set on /auth instead of /, so every request bounced back to the login page.";
    const [n] = after({ statusDetail: long });
    expect(n).toMatchObject({ kind: "agent-done", title: "Fix the login redirect loop", verb: "Finished", where: "aven / fix-login", detail: long, group: ":agent:a1" });
  });

  it("says what a permission prompt or question asks", () => {
    const ask = (detail: string) => after({ statusDetail: detail }, AgentStatus.NEEDS_INPUT)[0];
    expect(ask("Allow Bash: pnpm test --filter auth")).toMatchObject({ verb: "Needs input", detail: "Allow Bash: pnpm test --filter auth" });
    expect(ask("Allow Edit: src/auth.ts")?.detail).toBe("Allow Edit: src/auth.ts");
    expect(ask("Allow WebFetch: https://example.com/docs")?.detail).toBe("Allow WebFetch: https://example.com/docs");
    expect(ask("github: Pick a repo")?.detail).toBe("github: Pick a repo");
  });

  it("drops the idle reminder after a finished turn (older daemons)", () => {
    const idle = state({ agents: [agent(AgentStatus.IDLE)] });
    expect(after({ statusDetail: "Claude is waiting for your input" }, AgentStatus.NEEDS_INPUT, {}, idle)).toEqual([]);
    // A real question after idle still counts.
    expect(after({ statusDetail: "Allow Bash: ls" }, AgentStatus.NEEDS_INPUT, {}, idle)).toHaveLength(1);
  });

  it("drops a turn the user interrupted", () => {
    expect(after({ statusDetail: "Interrupted" })).toEqual([]);
    expect(after({ statusDetail: "Interrupted" }, AgentStatus.IDLE, {}, state({ agents: [agent(AgentStatus.NEEDS_INPUT)] }))).toEqual([]);
  });

  it("drops an end caused on purpose, and an exit right after a finished turn", () => {
    expect(after({ endedOnPurpose: true, statusDetail: "stopped" }, AgentStatus.DONE)).toEqual([]);
    expect(after({ endedOnPurpose: true, statusDetail: "terminal session lost" }, AgentStatus.ERROR)).toEqual([]);
    expect(after({ statusDetail: "stopped" }, AgentStatus.DONE)).toEqual([]); // a daemon from before ended_on_purpose
    expect(after({}, AgentStatus.DONE, {}, state({ agents: [agent(AgentStatus.IDLE)] }))).toEqual([]);
    // Idle without a turn before it (started, restarted) is not "finished".
    expect(after({}, AgentStatus.IDLE, {}, state({ agents: [agent(AgentStatus.STARTING)] }))).toEqual([]);
  });

  it("keeps agent-opened sessions to questions and errors unless the setting is on", () => {
    const child = { parentAgentId: "agt_parent" };
    expect(after(child)).toEqual([]);
    expect(after(child, AgentStatus.DONE)).toEqual([]);
    expect(after(child, AgentStatus.NEEDS_INPUT)).toHaveLength(1);
    expect(after(child, AgentStatus.ERROR)).toHaveLength(1);
    expect(after(child, AgentStatus.IDLE, { notifyChildFinished: true })).toHaveLength(1);
  });

  it("never shows a worktree id", () => {
    const gone = (extra: MessageInitShape<typeof AgentSchema>) =>
      deriveNotices("", state({ agents: [agent(AgentStatus.WORKING, { worktreeId: "wt_c726mtdyhwxp", ...extra })] }), state({ agents: [agent(AgentStatus.NEEDS_INPUT, { worktreeId: "wt_c726mtdyhwxp", ...extra })] }))[0];
    expect(gone({})?.where).toBe("");
    expect(gone({ cwd: "/home/dev/aven" })?.where).toBe("aven");
    const prGone = (p: WorktreePullRequest) => ({ ...p, worktreeId: "wt_c726mtdyhwxp" });
    const [n] = deriveNotices("", state({ prs: [prGone(pr(ChecksState.PENDING))] }), state({ prs: [prGone(pr(ChecksState.SUCCESS))] }));
    expect(n).toMatchObject({ title: "#128 Fix login", verb: "Checks passing", where: "" });
  });

  it("falls back to the kind and the first prompt line without a title", () => {
    const [n] = deriveNotices("", state({ agents: [agent(AgentStatus.WORKING)] }), state({ agents: [agent(AgentStatus.ERROR, { prompt: "Review the PR\nmore", updatedAtUnixMs: 11n })] }));
    expect(n).toMatchObject({ title: "Claude Code", verb: "Failed", detail: "Review the PR" });
  });

  it("never leaves a Finished row bare: says how the CLI exited", () => {
    const before = state({ agents: [agent(AgentStatus.WORKING)] });
    const [n] = deriveNotices("", before, state({ agents: [agent(AgentStatus.DONE, { updatedAtUnixMs: 11n })] }));
    expect(n).toMatchObject({ title: "Claude Code", verb: "Finished", detail: "Exited" });
    const exited = { ...state({ agents: [agent(AgentStatus.DONE, { updatedAtUnixMs: 11n })] }), sessions: new Map([["s1", create(SessionSchema, { id: "s1", state: SessionState.EXITED, exitCode: 0 })]]) };
    expect(deriveNotices("", before, exited)[0]?.detail).toBe("Exited with code 0");
  });
});

describe("worker message notices", () => {
  const dispatch = (status: DispatchStatus) => create(DispatchSchema, { id: "d1", worktreeId: "w1", taskTitle: "Fix", status });
  const message = (type: OrchestrationMessageType, subject: string) =>
    create(OrchestrationMessageSchema, { id: "m1", dispatchId: "d1", type, subject, body: "b", toAgentId: "a1" });
  const kindOf = (status: DispatchStatus, m: OrchestrationMessage) =>
    deriveNotices("", state({ dispatches: [dispatch(status)] }), state({ dispatches: [dispatch(status)], messages: [m] }))[0]?.kind;

  it("takes the kind from the dispatch's status, whatever the subject says", () => {
    expect(kindOf(DispatchStatus.FAILED, message(OrchestrationMessageType.WORKER_DONE, "Done: but it failed"))).toBe("worker-failed");
    expect(kindOf(DispatchStatus.DONE, message(OrchestrationMessageType.WORKER_DONE, "Failed: a title"))).toBe("worker-done");
    expect(kindOf(DispatchStatus.STOPPED, message(OrchestrationMessageType.SYSTEM, "Failed: x"))).toBe("worker-done");
    expect(kindOf(DispatchStatus.FAILED, message(OrchestrationMessageType.SYSTEM, "Stopped: x"))).toBe("worker-failed");
    expect(kindOf(DispatchStatus.FAILED, message(OrchestrationMessageType.SYSTEM, "Ended by restart: x"))).toBe("worker-failed");
  });
});

describe("the user's messages (aven outside a terminal)", () => {
  const coord = agent(AgentStatus.IDLE, { title: "Plan the refactor" });
  const before = state({ agents: [coord] });

  it("shows an agent's reply to the user as from that agent, opening its terminal", () => {
    const reply = create(OrchestrationMessageSchema, { id: "m2", type: OrchestrationMessageType.REPLY, subject: "Re: Updater", body: "On it.\nMore later.", fromAgentId: "a1", fromSessionId: "s1", toUser: true });
    const [n] = deriveNotices("", before, state({ agents: [coord], messages: [reply] }));
    expect(n).toMatchObject({ kind: "agent-reply", title: "Plan the refactor", verb: "Replied to you", where: "aven / fix-login", detail: "On it." });
    expect(n?.target).toEqual({ kind: "session", machine: "", worktreeId: "w1", sessionId: "s1" });
  });

  it("makes no notice of what the user sent, even a question", () => {
    const sent = create(OrchestrationMessageSchema, { id: "m1", type: OrchestrationMessageType.QUESTION, subject: "Which branch?", fromUser: true, toAgentId: "a1", toSessionId: "s1" });
    expect(deriveNotices("", before, state({ agents: [coord], messages: [sent] }))).toEqual([]);
  });
});

describe("addNotices", () => {
  const n = (id: string, at = 1, group?: string): Notice => ({
    id,
    kind: "agent-done",
    machine: "",
    title: id,
    verb: "Finished",
    where: "",
    detail: "",
    atUnixMs: at,
    target: { kind: "transfers", transferId: "" },
    group,
  });

  it("puts new ones first and drops repeats", () => {
    const a = addNotices([], [n("1"), n("2")]);
    expect(a.map((x) => x.id)).toEqual(["2", "1"]);
    const b = addNotices(a, [n("2"), n("3"), n("3")]);
    expect(b.map((x) => x.id)).toEqual(["3", "2", "1"]);
    expect(addNotices(b, [n("1")])).toBe(b);
  });

  it("keeps one row per group, its latest state; the count covers unread rows only", () => {
    const a = addNotices([], [n("1", 1, "g"), n("x", 1), n("2", 2, "g")]);
    expect(a.map((x) => [x.id, x.count ?? 1])).toEqual([
      ["2", 2],
      ["x", 1],
    ]);
    const b = addNotices(a, [n("3", 3, "g")]);
    expect(b.map((x) => [x.id, x.count ?? 1])).toEqual([
      ["3", 3],
      ["x", 1],
    ]);
    // A read row drops too; the next one starts a new count.
    const c = addNotices(b, [n("4", 4, "g")], (x) => x.id !== "3");
    expect(c.map((x) => [x.id, x.count ?? 1])).toEqual([
      ["4", 1],
      ["x", 1],
    ]);
    // Rows without a group (transfers, workers, the assistant) each keep their own row.
    expect(addNotices(c, [n("y", 5)]).map((x) => x.id)).toEqual(["y", "4", "x"]);
  });

  it("keeps at most MAX_NOTICES", () => {
    const many = Array.from({ length: MAX_NOTICES + 5 }, (_, i) => n(String(i)));
    expect(addNotices([], many)).toHaveLength(MAX_NOTICES);
  });

  it("counts unread after readAt unless opened", () => {
    expect(isUnread(n("1", 5), { readAt: 4, ids: [] })).toBe(true);
    expect(isUnread(n("1", 5), { readAt: 5, ids: [] })).toBe(false);
    expect(isUnread(n("1", 5), { readAt: 0, ids: ["1"] })).toBe(false);
  });
});

describe("watched agents", () => {
  const watching = (id: string) => id === "s1";

  it("makes no notice for a change in a terminal the owner is watching", () => {
    const before = state({ agents: [agent(AgentStatus.WORKING)] });
    for (const status of [AgentStatus.NEEDS_INPUT, AgentStatus.IDLE, AgentStatus.ERROR]) {
      const after = state({ agents: [agent(status, { statusDetail: "x", updatedAtUnixMs: 11n })] });
      expect(deriveNotices("", before, after, 1000, { watching })).toEqual([]);
      // Another terminal in front, or the window unfocused: notified as before.
      expect(deriveNotices("", before, after, 1000, { watching: () => false })).toHaveLength(1);
    }
  });

  it("leaves PR, copy and worker notices alone", () => {
    const before = state({ prs: [pr(ChecksState.PENDING)] });
    expect(deriveNotices("", before, state({ prs: [pr(ChecksState.FAILURE)] }), 1000, { watching: () => true })).toHaveLength(1);
  });

  it("reads an agent's unread rows once its terminal is watched", () => {
    const row = (id: string, sessionId: string, kind: Notice["kind"] = "agent-done"): Notice => ({
      id,
      kind,
      machine: "",
      title: id,
      verb: "",
      where: "",
      detail: "",
      atUnixMs: 1,
      target: { kind: "session", machine: "", worktreeId: "w1", sessionId },
    });
    const list = [row("a", "s1"), row("b", "s2"), row("c", "s1", "worker-done"), row("d", "s1", "needs-input")];
    expect(seenInTerminal(list, (n) => n.id !== "d", watching)).toEqual(["a"]);
    expect(seenInTerminal(list, () => true, watching)).toEqual(["a", "d"]);
  });
});

describe("answered questions", () => {
  const waiting = state({ agents: [agent(AgentStatus.NEEDS_INPUT)] });

  it("finds agents that stopped waiting: working, finished, failed or gone", () => {
    for (const status of [AgentStatus.WORKING, AgentStatus.IDLE, AgentStatus.DONE, AgentStatus.ERROR]) {
      expect(answeredAgents("m1", waiting, state({ agents: [agent(status)] }))).toEqual(["m1:agent:a1"]);
    }
    expect(answeredAgents("m1", waiting, state())).toEqual(["m1:agent:a1"]);
    expect(answeredAgents("m1", waiting, state({ agents: [agent(AgentStatus.NEEDS_INPUT, { updatedAtUnixMs: 12n })] }))).toEqual([]);
    expect(answeredAgents("m1", undefined, waiting)).toEqual([]);
  });

  it("drops the agent's Needs input row and nothing else", () => {
    const [ask] = deriveNotices("", state({ agents: [agent(AgentStatus.WORKING)] }), waiting, 1);
    const other: Notice = { ...ask!, id: "o", group: ":agent:a2" };
    const done: Notice = { ...ask!, id: "d", kind: "agent-done" };
    expect(dropAnswered([ask!, other], [":agent:a1"]).map((n) => n.id)).toEqual(["o"]);
    expect(dropAnswered([done], [":agent:a1"]).map((n) => n.id)).toEqual(["d"]);
    const list = [other];
    expect(dropAnswered(list, [])).toBe(list);
  });
});
