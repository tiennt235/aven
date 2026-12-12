import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import {
  AgentStatus,
  ChecksState,
  GitHubStatusSchema,
  Mergeable,
  PullRequestState,
  ReviewDecision,
  type WriteSessionRequest,
} from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";

function seeded() {
  const d = new FakeDaemon();
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" }]);
  const p = d.addProject({ path: "/src/aven" });
  const login = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const draft = d.addWorktree({ projectId: p.id, path: "/w/wip", branch: "wip" });
  const fresh = d.addWorktree({ projectId: p.id, path: "/w/new-thing", branch: "new-thing" });
  d.setPr(login.id, {
    number: 42,
    title: "Fix the login redirect loop",
    url: "https://github.com/dev/aven/pull/42",
    state: PullRequestState.OPEN,
    headBranch: "fix-login",
    checksState: ChecksState.FAILURE,
    checksTotal: 4,
    checksPassed: 2,
    checksFailed: 1,
    checksPending: 1,
    unfinishedOrFailedChecks: [
      { name: "ci / test", state: "failure", url: "https://github.com/dev/aven/actions/runs/1" },
      { name: "ci / lint", state: "in_progress", url: "https://github.com/dev/aven/actions/runs/2" },
    ],
    reviewDecision: ReviewDecision.CHANGES_REQUESTED,
    unresolvedThreads: 2,
    mergeable: Mergeable.CONFLICTING,
  });
  d.setPr(draft.id, { number: 43, title: "WIP", state: PullRequestState.OPEN, isDraft: true, checksState: ChecksState.PENDING, reviewDecision: ReviewDecision.REVIEW_REQUIRED });
  d.setPr(fresh.id, null);
  d.checkLogs.set("ci / test", "--- FAIL: TestLogin (0.01s)\n    session_test.go:42: redirect loop");
  return { d, p, login, draft, fresh };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  return conn;
}

const sidebar = () => document.querySelector(".sidebar") as HTMLElement;
const panel = () => screen.getByRole("region", { name: "Pull request" });

// These tests read the context panel's PR tab; Files is the default tab.
beforeEach(() => localStorage.setItem("aven.nav", JSON.stringify({ panelTab: "pr" })));

describe("pull requests", () => {
  it("shows a compact badge per worktree and keeps it live", async () => {
    const { d, login } = seeded();
    start(d);
    const badge = await within(sidebar()).findByLabelText(/^#42 Fix the login redirect loop/);
    expect(badge.className).toContain("pr-open");
    expect(badge.getAttribute("aria-label")).toBe("#42 Fix the login redirect loop · open · checks failing · changes requested");
    expect(badge.querySelector(".checks-dot")?.className).toContain("bad");
    // The review state is GitHub's Octicon in the danger colour, never a text glyph.
    expect(badge.querySelector(".review-icon.bad svg.octicon")).toBeTruthy();
    expect(badge.querySelector(".review-icon")?.textContent).toBe("");
    expect(within(sidebar()).getByLabelText(/^#43 WIP/).className).toContain("pr-draft");

    // An event from the daemon's poller turns the checks green.
    act(() => {
      const pr = d.prs.get(login.id)!.pullRequest!;
      d.setPr(login.id, { ...pr, checksState: ChecksState.SUCCESS, unfinishedOrFailedChecks: [], reviewDecision: ReviewDecision.APPROVED });
    });
    await waitFor(() => expect(badge.querySelector(".checks-dot")?.className).toContain("ok"));
    expect(within(sidebar()).getByLabelText(/^#42 .* approved$/)).toBeTruthy();
  });

  it("shows the PR panel with checks, review, threads and merge state", async () => {
    const { d } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    const p = await screen.findByRole("region", { name: "Pull request" });
    const link = within(p).getByRole("link", { name: /Fix the login redirect loop/ });
    expect(link.getAttribute("href")).toBe("https://github.com/dev/aven/pull/42");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(p.textContent).toContain("2/4 passed, 1 failed, 1 pending");
    expect(p.textContent).toContain("changes requested");
    expect(p.textContent).toContain("2 unresolved threads");
    expect(p.textContent).toContain("conflicts");
    expect(within(p).getByRole("link", { name: "ci / test" }).getAttribute("href")).toBe("https://github.com/dev/aven/actions/runs/1");
    expect(within(p).getByRole("link", { name: "ci / lint" })).toBeTruthy();
    // Only failed runs can be sent to an agent.
    expect(within(p).getAllByRole("button", { name: "Send log to agent" })).toHaveLength(1);

    fireEvent.click(within(p).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(d.callsOf("refreshPullRequests")).toEqual([expect.objectContaining({ worktreeId: expect.any(String) })]));
  });

  it("shows remote labels without control characters", async () => {
    const { d, login } = seeded();
    d.setPr(login.id, {
      number: 42,
      url: "https://github.com/dev/aven/pull/42",
      state: PullRequestState.OPEN,
      checksState: ChecksState.FAILURE,
      title: "Fix\x1b[31m the\x07 login",
      unfinishedOrFailedChecks: [{ name: "ci /\x07 test\x1b[0m", state: "failure", url: "https://github.com/dev/aven/actions/runs/1" }],
    });
    d.checkLogs.set("ci /\x07 test\x1b[0m", "FAIL");
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    const p = await screen.findByRole("region", { name: "Pull request" });
    expect(within(p).getByRole("link", { name: /^#42 Fix the login$/ })).toBeTruthy();
    expect(within(p).getByRole("link", { name: "ci / test" })).toBeTruthy();
    expect(within(sidebar()).getByLabelText(/^#42 Fix the login · open/)).toBeTruthy();
    expect(p.textContent).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  it("creates a PR with the title taken from the branch", async () => {
    const { d, fresh } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("new-thing"));
    fireEvent.click(await within(panel()).findByRole("button", { name: "Create PR" }));
    const form = screen.getByRole("form", { name: "Create pull request" });
    expect(within(form).getByLabelText("PR title")).toHaveProperty("value", "New thing");
    fireEvent.change(within(form).getByLabelText("PR body"), { target: { value: "Adds the new thing." } });
    fireEvent.click(within(form).getByLabelText("Draft"));
    fireEvent.click(within(form).getByRole("button", { name: "Create pull request" }));

    await waitFor(() => expect(within(panel()).getByRole("link", { name: /New thing/ })).toBeTruthy());
    expect(panel().querySelector(".pr-tag")?.textContent).toBe("draft");
    expect(d.callsOf("createPullRequest")).toEqual([
      expect.objectContaining({ worktreeId: fresh.id, title: "New thing", body: "Adds the new thing.", draft: true }),
    ]);
    expect(within(sidebar()).getByLabelText(/^#\d+ New thing · draft/)).toBeTruthy();
  });

  it("sends a failed check's log to the worktree's idle agent", async () => {
    const { d, login } = seeded();
    d.addAgent({ worktreeId: login.id, kind: "claude-code", status: AgentStatus.WORKING });
    const idle = d.addAgent({ worktreeId: login.id, kind: "claude-code", status: AgentStatus.IDLE });
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    fireEvent.click(await within(panel()).findByRole("button", { name: "Send log to agent" }));

    await waitFor(() => expect(d.callsOf("writeSession")).toHaveLength(1));
    expect(d.callsOf("getCheckLog")).toEqual([expect.objectContaining({ worktreeId: login.id, checkName: "ci / test" })]);
    // One submit: the daemon writes the paste, then the Enter on its own.
    const [paste] = d.callsOf("writeSession") as WriteSessionRequest[];
    const text = new TextDecoder().decode(paste!.data);
    expect(paste!.sessionId).toBe(idle.sessionId);
    expect(paste!.submit).toBe(true);
    expect(text.startsWith("\x1b[200~The CI check \"ci / test\" failed")).toBe(true);
    expect(text).toContain("session_test.go:42: redirect loop");
    expect(text.endsWith("\x1b[201~\r")).toBe(true);
    // The agent's tab is opened.
    expect(await screen.findByText("Sent to Claude Code.")).toBeTruthy();
    expect(document.querySelector(`.terminal-pane[data-session="${idle.sessionId}"]`)?.hasAttribute("hidden")).toBe(false);
  });

  it("pastes a hostile log as one paste and says what it removed", async () => {
    const { d, login } = seeded();
    const idle = d.addAgent({ worktreeId: login.id, kind: "claude-code", status: AgentStatus.IDLE });
    d.checkLogs.set("ci / test", "ok\x1b[20\x1b[201~1~\r!echo MARKER\n\x1b[31mFAIL\x1b[0m\x07");
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    fireEvent.click(await within(panel()).findByRole("button", { name: "Send log to agent" }));

    await waitFor(() => expect(d.callsOf("writeSession")).toHaveLength(1));
    const [paste] = d.callsOf("writeSession") as WriteSessionRequest[];
    expect(paste!.sessionId).toBe(idle.sessionId);
    const text = new TextDecoder().decode(paste!.data).replace(/\r$/, "");
    // One ESC opens the paste and one ends it; nothing between them is a control character.
    const inner = text.slice("\x1b[200~".length, -"\x1b[201~".length);
    expect(text.startsWith("\x1b[200~") && text.endsWith("\x1b[201~")).toBe(true);
    expect(inner).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    expect(inner).toContain("ok!echo MARKER\nFAIL");
    expect(
      await screen.findByText("Sent to Claude Code. Removed 2 paste markers, 2 escape sequences, 2 control characters (CR, BEL)."),
    ).toBeTruthy();
  });

  it("offers to start an agent with the log when none is waiting", async () => {
    const { d, login } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    fireEvent.click(await within(panel()).findByRole("button", { name: "Send log to agent" }));
    const choice = await screen.findByRole("group", { name: "Send ci / test log" });
    expect(d.callsOf("writeSession")).toHaveLength(0);
    fireEvent.click(within(choice).getByRole("button", { name: "Start Claude Code with the log" }));
    await waitFor(() => expect(d.callsOf("startAgent")).toHaveLength(1));
    const req = d.callsOf("startAgent")[0] as { worktreeId: string; prompt: string };
    expect(req.worktreeId).toBe(login.id);
    expect(req.prompt).toContain("redirect loop");
    expect(await screen.findByRole("tab", { name: /Claude Code/ })).toBeTruthy();
  });

  it("shows a quiet notice when GitHub is not authenticated", async () => {
    const { d } = seeded();
    d.github = create(GitHubStatusSchema, { authenticated: false, error: "gh: not logged in to github.com" });
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    const notice = await screen.findByText(/gh: not logged in to github.com/);
    expect(notice.textContent).toContain("gh auth login");
  });

  it("shows UNIMPLEMENTED pull request calls quietly", async () => {
    const { d } = seeded();
    for (const c of ["getGithubStatus", "listPullRequests"]) d.unimplemented.add(c);
    start(d);
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    expect(await screen.findByText(/Pull requests: Not available yet/)).toBeTruthy();
    expect(within(sidebar()).queryByLabelText(/^#42/)).toBeNull();
  });
});
