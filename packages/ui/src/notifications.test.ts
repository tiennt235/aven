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
import { addNotices, deriveNotices, isUnread, MAX_NOTICES, type Notice } from "./notifications.js";
import type { StoreState } from "./store.js";

const project = create(ProjectSchema, { id: "p1", name: "aven" });
const worktree = create(WorktreeSchema, { id: "w1", projectId: "p1", branch: "fix-login" });

function state(
  p: {
    loaded?: boolean;
    agents?: Agent[];
    prs?: WorktreePullRequest[];
    transfers?: Transfer[];
    dispatches?: Dispatch[];
    messages?: OrchestrationMessage[];
  } = {},
): StoreState {
  return {
    loaded: p.loaded ?? true,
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

  it("reports an agent needing input, finishing and failing, with place and target", () => {
    const before = state({ agents: [agent(AgentStatus.WORKING)] });
    const [n] = deriveNotices("", before, state({ agents: [agent(AgentStatus.NEEDS_INPUT, { statusDetail: "Allow Bash(ls)?", updatedAtUnixMs: 11n })] }), 1000);
    expect(n).toMatchObject({
      kind: "needs-input",
      machine: "",
      title: "claude-code needs input",
      where: "aven / fix-login",
      detail: "Allow Bash(ls)?",
      atUnixMs: 1000,
      target: { kind: "session", machine: "", worktreeId: "w1", sessionId: "s1" },
    });
    expect(deriveNotices("", before, state({ agents: [agent(AgentStatus.DONE)] }))[0]?.kind).toBe("agent-done");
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
    expect(remote?.machine).toBe("m1");
    expect(remote?.target).toMatchObject({ machine: "m1" });
    expect(host?.id).not.toBe(remote?.id);
  });

  it("reports PR checks turning failing or passing and changes requested, only on a PR already seen", () => {
    const pending = state({ prs: [pr(ChecksState.PENDING)] });
    const [fail] = deriveNotices("", pending, state({ prs: [pr(ChecksState.FAILURE)] }));
    expect(fail).toMatchObject({ kind: "checks-failing", title: "Checks failing on #128", detail: "2 of 5 failed · Fix login", target: { kind: "worktree", worktreeId: "w1" } });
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
    expect(done).toMatchObject({ kind: "transfer-done", where: "report.pdf", route: ["", "m1"], target: { kind: "transfers", transferId: "t1" } });
    const [failed] = deriveNotices("", running, state({ transfers: [transfer(TransferState.FAILED, "disk full")] }));
    expect(failed).toMatchObject({ kind: "transfer-failed", detail: "disk full" });
    const finished = state({ transfers: [transfer(TransferState.DONE)] });
    expect(deriveNotices("", finished, state({ transfers: [transfer(TransferState.DONE)] }))).toEqual([]);
    expect(deriveNotices("", running, state({ transfers: [transfer(TransferState.CANCELLED)] }))).toEqual([]);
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

describe("addNotices", () => {
  const n = (id: string, at = 1): Notice => ({ id, kind: "agent-done", machine: "", title: id, where: "", detail: "", atUnixMs: at, target: { kind: "transfers", transferId: "" } });

  it("puts new ones first and drops repeats", () => {
    const a = addNotices([], [n("1"), n("2")]);
    expect(a.map((x) => x.id)).toEqual(["2", "1"]);
    const b = addNotices(a, [n("2"), n("3"), n("3")]);
    expect(b.map((x) => x.id)).toEqual(["3", "2", "1"]);
    expect(addNotices(b, [n("1")])).toBe(b);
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
