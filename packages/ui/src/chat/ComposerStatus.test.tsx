import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";
import { artifactMeta, lastLine, runningFor } from "./model.js";

const realMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
});

const chat = () => main().querySelector<HTMLElement>(".chat:not([hidden])")!;
const row = () => chat().querySelector<HTMLElement>(".chat-extras");

async function open(state: Record<string, unknown>, narrow = false) {
  window.matchMedia = ((q: string) => ({ ...realMatchMedia(q), matches: narrow && (q.includes("max-width: 720px") || q.includes("pointer: coarse")) })) as typeof window.matchMedia;
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true }]);
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const a = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.IDLE });
  const base = { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true };
  d.setChat(a.id, { messages: [], state: { ...base, ...state } });
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  fireEvent.click(await within(sidebar()).findByText("fix-login"));
  await waitFor(() => expect(chat()?.querySelector(".chat-compose")).toBeTruthy());
  return { d, a, base };
}

const shell = (id: string, command: string, description = "") => ({ id, command, description, startedAtUnixMs: BigInt(Date.now() - 12 * 60_000) });
const two = { runningShells: 3, shells: [shell("b1", "gh run watch 5", "Watch the release"), shell("b2", "sleep 600")] };

describe("the composer's footer items", () => {
  it("shows only what exists", async () => {
    const { d, a, base } = await open({});
    expect(row()).toBeNull();
    d.setChat(a.id, { state: { ...base, pullRequest: { number: 193, url: "https://github.com/o/r/pull/193" }, runningShells: 1, shells: [shell("b1", "sleep 9")] } });
    const pr = await screen.findByRole("link", { name: "Pull request #193, open on GitHub" });
    expect([pr.getAttribute("href"), pr.textContent]).toEqual(["https://github.com/o/r/pull/193", "PR #193"]);
    expect(within(row()!).getByRole("button", { name: "1 background shell running" }).textContent).toBe("1 shell");
    expect(within(row()!).queryByRole("button", { name: /artifact/ })).toBeNull();
  });

  it("uses short labels on a phone", async () => {
    await open({ pullRequest: { number: 193, url: "https://github.com/o/r/pull/193" }, runningShells: 1, publishedArtifacts: 9 }, true);
    await waitFor(() => expect([...row()!.querySelectorAll(".chat-extra")].map((x) => x.textContent)).toEqual(["#193", "1", "9"]));
  });

  it("lists the shells with their last line, and stops one after asking", async () => {
    const { d } = await open(two);
    d.shellOutputs.set("b1", "one\nPackage (macOS) queued\n");
    fireEvent.click(await screen.findByRole("button", { name: "3 background shells running" }));
    const pop = within(screen.getByRole("dialog", { name: "Background shells" }));
    expect(await pop.findByText("Watch the release · 12 min · “Package (macOS) queued”")).toBeTruthy();
    expect(pop.getByText(/1 more, listed only in the terminal/)).toBeTruthy();

    fireEvent.click(pop.getByRole("button", { name: "Stop sleep 600" }));
    const ask = within(pop.getByRole("group", { name: "Stop sleep 600?" }));
    expect(document.activeElement).toBe(ask.getByRole("button", { name: "Cancel" }));
    expect(d.callsOf("stopAgentShell")).toHaveLength(0);
    d.shellFail = "its terminal has unsent text";
    fireEvent.click(ask.getByRole("button", { name: "Stop" }));
    expect((await pop.findByRole("alert")).textContent).toMatch(/Not stopped: .*unsent text/);
    d.shellFail = "";
    fireEvent.click(pop.getByRole("button", { name: "Stop sleep 600" }));
    fireEvent.click(within(pop.getByRole("group", { name: "Stop sleep 600?" })).getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(pop.queryByText("sleep 600")).toBeNull());
    expect(d.callsOf("stopAgentShell").at(-1)).toMatchObject({ shellId: "b2" });
    expect(screen.getByText("Stopped sleep 600")).toBeTruthy();
  });

  it("closes the list on Escape without stopping the agent", async () => {
    const { d } = await open({ ...two, status: AgentStatus.WORKING });
    const button = await screen.findByRole("button", { name: "3 background shells running" });
    button.focus();
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Background shells" })).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(d.callsOf("writeSession")).toHaveLength(0);
  });

  it("shows a shell's output and says when it ended", async () => {
    const { d, a, base } = await open(two);
    d.shellOutputs.set("b1", "one\ntwo\n");
    fireEvent.click(await screen.findByRole("button", { name: "3 background shells running" }));
    fireEvent.click(screen.getByRole("button", { name: "Output of Watch the release" }));
    const dlg = within(await screen.findByRole("dialog", { name: "Watch the release" }));
    await waitFor(() => expect(dlg.getByLabelText("Output").textContent).toBe("one\ntwo\n"));
    expect(dlg.getByText("Running for 12 min")).toBeTruthy();
    d.setChat(a.id, { state: base });
    expect(await dlg.findByText("Ended")).toBeTruthy();
    expect(dlg.getByLabelText("Output").textContent).toBe("one\ntwo\n");
  });

  it("lists the artifacts newest first, the rest behind N more", async () => {
    const at = BigInt(new Date("2020-03-04T10:00:00").getTime());
    const artifacts = ["A", "B", "C", "D", "E"].map((title) => ({ title, url: `https://claude.ai/artifact/${title}`, updatedAtUnixMs: at, audience: "owner" }));
    await open({ publishedArtifacts: 5, artifacts });
    fireEvent.click(await screen.findByRole("button", { name: "5 artifacts from this chat" }));
    const pop = within(screen.getByRole("dialog", { name: "Artifacts from this chat" }));
    expect(pop.getAllByRole("link").map((l) => l.getAttribute("aria-label"))).toEqual(["Open A", "Open B", "Open C"]);
    expect(pop.getByRole("link", { name: "Open A" }).getAttribute("href")).toBe("https://claude.ai/artifact/A");
    fireEvent.click(pop.getByRole("button", { name: "2 more…" }));
    expect(pop.getAllByRole("link")).toHaveLength(5);
    await waitFor(() => expect(document.activeElement).toBe(pop.getByRole("link", { name: "Open D" })));
  });
});

it("words times, last lines and audiences", () => {
  expect([500, 45_000, 12 * 60_000, 64 * 60_000].map(runningFor)).toEqual(["1s", "45s", "12 min", "1h 04m"]);
  expect([lastLine("a\n b \n\n"), lastLine("")]).toEqual(["b", ""]);
  const now = new Date("2026-12-30T12:00:00").getTime();
  expect(artifactMeta({ updatedAtUnixMs: BigInt(now), audience: "owner" }, now)).toMatch(/^Updated .+ · private$/);
  expect(artifactMeta({ updatedAtUnixMs: BigInt(now - 3 * 86400_000), audience: "" }, now)).toMatch(/27/);
  expect(artifactMeta({ updatedAtUnixMs: 0n, audience: "org" }, now)).toBe("shared with the organization");
});
