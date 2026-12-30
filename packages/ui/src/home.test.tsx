import { beforeAll, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, ChecksState, PullRequestState, ReviewDecision } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, sidebar, openPage } from "./test/nav.js";
import { preloadViews } from "./preloadViews.js";

// "open here" needs the terminal shown: have its code there from the start.
beforeAll(preloadViews);

function seeded(opts: { remote?: boolean } = {}) {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" }]);
  const p = d.addProject({ path: "/src/aven" });
  const login = d.addWorktree({ projectId: p.id, path: "/w/aven/fix-login", branch: "team/fix-login" });
  const docs = d.addWorktree({ projectId: p.id, path: "/w/aven/docs", branch: "team/docs" });
  d.setPr(login.id, {
    number: 42,
    title: "Fix the login redirect loop",
    state: PullRequestState.OPEN,
    checksState: ChecksState.FAILURE,
    checksTotal: 4,
    checksPassed: 3,
    checksFailed: 1,
    reviewDecision: ReviewDecision.CHANGES_REQUESTED,
  });
  d.setPr(docs.id, { number: 43, title: "Docs", state: PullRequestState.OPEN, checksState: ChecksState.SUCCESS, reviewDecision: ReviewDecision.APPROVED });
  const waiting = d.addAgent({ worktreeId: login.id, kind: "claude-code", status: AgentStatus.NEEDS_INPUT, statusDetail: "Allow Bash(rm -rf dist)?" });
  const shell = d.addSession({ worktreeId: docs.id });
  const old = d.addSession({ worktreeId: docs.id, title: "make" });
  d.exitSession(old.id, 2);
  const codex = d.addAgent({ worktreeId: docs.id, kind: "codex", status: AgentStatus.WORKING, prompt: "Write docs" });
  const failed = d.addAgent({ worktreeId: docs.id, kind: "codex", status: AgentStatus.ERROR, statusDetail: "exit status 2" });
  d.exitSession(failed.sessionId, 2);
  let remote: FakeDaemon | undefined;
  if (opts.remote) {
    remote = new FakeDaemon({ hostname: "build-01" });
    const rp = remote.addProject({ path: "/srv/api" });
    remote.addSession({ worktreeId: [...remote.worktrees.values()].find((w) => w.projectId === rp.id)!.id });
    const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
    d.connectMachine(m.id);
  }
  return { d, p, login, docs, waiting, shell, old, codex, failed, remote: remote! };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

const needs = () => within(main()).getByRole("region", { name: /^Needs you/ });
const sessions = () => within(main()).getByRole("region", { name: "Agents" });
const sessionRows = () => within(within(sessions()).getAllByRole("rowgroup")[1]!).queryAllByRole("row");

describe("Home", () => {
  it("lists what needs the user first and opens each with its number key", async () => {
    const { d, waiting } = seeded();
    start(d);
    await waitFor(() => expect(within(needs()).queryAllByRole("button")).toHaveLength(3));
    const items = within(needs()).getAllByRole("button");
    expect(items.map((b) => b.querySelector(".needs-title")?.textContent)).toEqual(["Claude Code needs input", "#42 checks failing", "#42 changes requested"]);
    expect(items[0]!.textContent).toContain("aven / fix-login · Allow Bash(rm -rf dist)?");
    // The kind by its product name, with its mark.
    expect(items[0]!.querySelector(".needs-title .brand-mark[data-brand='claude']")).toBeTruthy();
    expect(items.map((b) => b.getAttribute("aria-keyshortcuts"))).toEqual(["1", "2", "3"]);

    fireEvent.keyDown(window, { key: "1", code: "Digit1" });
    await waitFor(() => expect(document.querySelector(".worktree-view:not([hidden]) > h1")?.textContent).toBe("fix-login"));
    const tab = within(screen.getByRole("tablist", { name: "Terminals" })).getByRole("tab", { selected: true });
    expect(tab.closest(".tab")).toBeTruthy();
    expect(document.querySelector(`.chat[data-pane-chat="${waiting.id}"]`)?.hasAttribute("hidden")).toBe(false);

    // Back Home: 2 opens the PR in the worktree's context panel.
    fireEvent.click(within(sidebar()).getByRole("button", { name: /^Home/ }));
    await within(main()).findByRole("region", { name: /^Needs you/ });
    fireEvent.keyDown(window, { key: "2", code: "Digit2" });
    const panel = await screen.findByRole("complementary", { name: "Worktree details" });
    expect(within(panel).getByRole("tab", { selected: true }).getAttribute("aria-label")).toBe("Pull request");
  });

  it("does not take number keys while typing in a field", async () => {
    const { d } = seeded();
    start(d);
    await waitFor(() => expect(within(needs()).queryAllByRole("button")).toHaveLength(3));
    const filter = within(sessions()).getByRole("combobox", { name: "Agent" });
    filter.focus();
    fireEvent.keyDown(filter, { key: "1", code: "Digit1" });
    expect(within(main()).getByRole("heading", { name: "Home", level: 1 })).toBeTruthy();
  });

  it("shows a line per project with what waits and its worktree, agent and PR counts, grouped by machine only when several are connected", async () => {
    const { d } = seeded();
    start(d);
    const projects = await within(main()).findByRole("region", { name: "Projects" });
    const row = await within(projects).findByRole("button", { name: /^aven/ });
    // The worktree tree is the sidebar's: Home shows the project's line only.
    expect(within(projects).queryByText("fix-login")).toBeNull();
    // "AV" is the project icon's monogram (an SVG, hidden from screen readers), then the name.
    await waitFor(() => expect(row.textContent).toBe("AVaven1 waiting3 worktrees · 2 agents · 2 open PRs"));
    expect(within(projects).queryByRole("region", { name: /^Projects on/ })).toBeNull();
    // It opens the main checkout.
    fireEvent.click(row);
    await waitFor(() => expect(document.querySelector(".worktree-view:not([hidden]) > h1")?.textContent).toBe("main"));
  });

  it("groups by machine with a second machine connected", async () => {
    const { d } = seeded({ remote: true });
    start(d);
    expect(await within(main()).findByRole("region", { name: "Projects on build-01" })).toBeTruthy();
    expect(within(main()).getByRole("region", { name: "Projects on laptop" })).toBeTruthy();
    // The Agents table names the machine then.
    await waitFor(() => expect(within(sessions()).getByRole("columnheader", { name: "Machine" })).toBeTruthy());
  });

  it("lists agents only, needs-you first, with filters by kind and state, ends one and clears exited ones", async () => {
    const { d, codex, failed } = seeded();
    start(d);
    await waitFor(() => expect(sessionRows()).toHaveLength(3));
    const rows = sessionRows();
    // Shells (zsh, make) are not listed; the agent waiting for the user comes first.
    expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual(["Claude Code · aven / fix-login", "Codex · aven / docs", "Codex · aven / docs"]);
    expect(rows.map((r) => r.querySelector(".session-state")?.textContent)).toEqual(["needs you", "working", "exited 2"]);
    expect(rows[0]!.querySelector(".session-state .dot.agent-needs-input")).toBeTruthy();
    expect(within(sessions()).queryByRole("columnheader", { name: "Machine" })).toBeNull();

    fireEvent.change(within(sessions()).getByRole("combobox", { name: "Agent" }), { target: { value: "claude-code" } });
    expect(sessionRows().map((r) => r.getAttribute("aria-label"))).toEqual(["Claude Code · aven / fix-login"]);
    fireEvent.change(within(sessions()).getByRole("combobox", { name: "Agent" }), { target: { value: "" } });
    fireEvent.change(within(sessions()).getByRole("combobox", { name: "State" }), { target: { value: "exited" } });
    expect(sessionRows()).toHaveLength(1);
    fireEvent.change(within(sessions()).getByRole("combobox", { name: "State" }), { target: { value: "" } });

    fireEvent.click(within(sessionRows()[1]!).getByRole("button", { name: "End Codex · aven / docs" }));
    await waitFor(() => expect(d.callsOf("killSession")).toContainEqual(expect.objectContaining({ sessionId: codex.sessionId, forget: false })));
    fireEvent.click(within(sessions()).getByRole("button", { name: /^Clear exited/ }));
    await waitFor(() => expect(d.callsOf("killSession")).toContainEqual(expect.objectContaining({ sessionId: failed.sessionId, forget: true })));
    // Past runs live here; the Bots page holds the bots and their templates, so there is no link to it.
    expect(within(sessions()).queryByRole("button", { name: "All agents" })).toBeNull();
  });

  it("drops the kind filter when only one kind of agent runs", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const p = d.addProject({ path: "/src/aven" });
    const main0 = [...d.worktrees.values()].find((w) => w.projectId === p.id)!;
    d.addAgent({ worktreeId: main0.id, kind: "claude-code", status: AgentStatus.WORKING });
    d.addSession({ worktreeId: main0.id });
    start(d);
    await waitFor(() => expect(sessionRows()).toHaveLength(1));
    expect(within(sessions()).queryByRole("combobox", { name: "Agent" })).toBeNull();
  });

  it("moves between session rows with the arrow keys and opens one with Enter, marking it open here", async () => {
    const { d } = seeded();
    start(d);
    await waitFor(() => expect(sessionRows()).toHaveLength(3));
    const rows = sessionRows();
    expect(rows.map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    act(() => rows[0]!.focus());
    fireEvent.keyDown(rows[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);
    expect(rows[1]!.tabIndex).toBe(0);
    expect(within(rows[0]!).getByRole("button", { name: /^Open/ }).tabIndex).toBe(-1);
    fireEvent.keyDown(rows[1]!, { key: "End" });
    expect(document.activeElement).toBe(rows[2]);

    const label = rows[0]!.getAttribute("aria-label")!;
    fireEvent.keyDown(rows[0]!, { key: "Enter" });
    await screen.findByRole("tablist", { name: "Terminals" });
    fireEvent.click(within(sidebar()).getByRole("button", { name: /^Home/ }));
    await waitFor(() => expect(sessionRows()).toHaveLength(3));
    // Leaving the worktree keeps its view mounted, hidden (keptViews.ts): its terminal is still open here.
    expect(within(sessions()).getByRole("row", { name: label }).textContent).toContain("open here");
  });

  it("shows machine status and knowledge waiting", async () => {
    const { d } = seeded({ remote: true });
    start(d);
    const status = await within(main()).findByRole("complementary", { name: "Status" });
    await waitFor(() => expect(within(status).getByText("2 of 2 connected")).toBeTruthy());
    expect(within(status).getByText("candidates waiting for review", { exact: false }).textContent).toContain("0");
    fireEvent.click(within(status).getByRole("button", { name: "Manage machines" }));
    expect(await within(main()).findByRole("heading", { name: "Machines", level: 1 })).toBeTruthy();
  });

  it("counts every Needs you item in the sidebar's Home badge, named by what they are", async () => {
    const { d } = seeded();
    start(d);
    await waitFor(() => expect(within(needs()).queryAllByRole("button")).toHaveLength(3));
    const badge = within(sidebar()).getByRole("img", { name: /^Needs you/ });
    expect(badge.textContent).toBe(within(needs()).getByRole("heading").querySelector(".badge")!.textContent);
    expect(badge.getAttribute("aria-label")).toBe("Needs you: 1 agent waiting for input, 1 pull request");
  });

  it("keeps the last known state when the link to the daemon drops, never a false all-clear", async () => {
    const { d } = seeded();
    const conn = fakeConnection(d);
    conn.connect();
    render(<App connection={conn} />);
    await waitFor(() => expect(within(needs()).queryAllByRole("button")).toHaveLength(3));
    const projects = within(main()).getByRole("region", { name: "Projects" });
    await within(projects).findByRole("button", { name: /^aven/ });
    act(() => conn.disconnect("connection reset by peer."));

    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toMatch(/^Not connected to the Aven daemon \(connection reset by peer\)\. Showing the last known state, as of \d\d?:\d\d/);
    expect(within(needs()).getAllByRole("button")).toHaveLength(3);
    expect(needs().textContent).toMatch(/Last known state, as of \d\d?:\d\d/);
    expect(needs().textContent).not.toContain("Nothing is waiting");
    // The sidebar badge and Needs you agree.
    expect(within(sidebar()).getByRole("img", { name: /^Needs you/ }).textContent).toBe("3");
    expect(within(projects).getByRole("button", { name: /^aven/ })).toBeTruthy();
    expect(within(sessions()).getAllByRole("row").length).toBeGreaterThan(1);
    // Nothing to end on a daemon that is not there.
    expect((within(sessions()).getByRole("button", { name: "End Codex · aven / docs" }) as HTMLButtonElement).disabled).toBe(true);
    const status = within(main()).getByRole("complementary", { name: "Status" });
    expect(within(status).getByText("not connected")).toBeTruthy();
  });

  it("says when nothing was waiting at the time the link dropped", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    d.addProject({ path: "/src/aven" });
    const conn = fakeConnection(d);
    conn.connect();
    render(<App connection={conn} />);
    await within(main()).findByRole("button", { name: /^aven/ });
    act(() => conn.disconnect());
    await waitFor(() => expect(needs().textContent).toMatch(/Nothing was waiting on you when the connection dropped at \d\d?:\d\d/));
  });

  it("claims nothing about what waits when the link drops before anything loaded", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const conn = fakeConnection(d);
    render(<App connection={conn} />);
    act(() => conn.disconnect());
    await waitFor(() => expect(needs().textContent).toContain("Not connected to the Aven daemon, so Aven cannot tell what is waiting."));
    expect(sessions().textContent).toContain("Not connected to the Aven daemon.");
    expect(sessions().textContent).not.toContain("No agents yet");
  });

  it("keeps an empty Home to one line per card: no agent filters, Add project a step below its help", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    start(d);
    const projects = await within(main()).findByRole("region", { name: "Projects" });
    const add = await within(projects).findByRole("button", { name: "Add project…" });
    expect(add.closest(".state-action")).toBeTruthy();
    expect(sessions().textContent).toContain("No agents yet.");
    expect(within(sessions()).queryByRole("group", { name: "Filter agents" })).toBeNull();
    expect(within(sessions()).queryByRole("button", { name: /Clear exited/ })).toBeNull();
  });

  it("puts the project lines in one Tab stop, with the arrow keys between them", async () => {
    const { d } = seeded({ remote: true });
    start(d);
    const projects = await within(main()).findByRole("region", { name: "Projects" });
    await within(projects).findByRole("region", { name: "Projects on build-01" });
    const rows = within(projects).getAllByRole("button", { name: /worktree/ });
    expect(rows.map((r) => r.tabIndex)).toEqual([0, -1]);
    act(() => rows[0]!.focus());
    fireEvent.keyDown(rows[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);
    expect(rows.map((r) => r.tabIndex)).toEqual([-1, 0]);
  });
});

describe("Projects page", () => {
  it("lists repos with worktree, agent and PR rollups and expands a project to its worktrees", async () => {
    const { d } = seeded();
    start(d);
    openPage("Projects");
    const expand = await within(main()).findByRole("button", { name: "aven" });
    const row = expand.closest("tr")!;
    await waitFor(() => expect(row.textContent).toContain("2 open"));
    expect(row.textContent).toContain("1 failing");
    expect(row.textContent).toContain("1 changes requested");
    expect(row.textContent).toContain("1 approved");
    expect(within(main()).queryByRole("button", { name: "fix-login" })).toBeNull();
    fireEvent.click(expand);
    const wt = within(main()).getByRole("button", { name: "fix-login" });
    expect(wt.closest("tr")!.textContent).toContain("Fix the login redirect loop");
    expect(wt.closest("tr")!.textContent).toContain("changes requested");
    fireEvent.click(wt);
    await waitFor(() => expect(document.querySelector(".worktree-view:not([hidden]) > h1")?.textContent).toBe("fix-login"));
  });

  it("adds a project", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    start(d);
    openPage("Projects");
    fireEvent.click(await within(main()).findByRole("button", { name: "Add project…" }));
    const form = within(await screen.findByRole("dialog", { name: "Add project" })).getByRole("form", { name: "Add existing folder" });
    fireEvent.change(within(form).getByLabelText("Repository path"), { target: { value: "/src/new" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add project" }));
    // The dialog closes and the new project's main checkout opens.
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add project" })).toBeNull());
    expect(await within(sidebar()).findByText("new")).toBeTruthy();
  });
});
