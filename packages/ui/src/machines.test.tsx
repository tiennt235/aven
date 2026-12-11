import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, AvenClient, MachineState, RemoteDaemonUpdateState } from "@aven/protocol";
import { App } from "./App.js";
import { Fleet } from "./fleet.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, openFromSidebar, sidebar, switchMachine } from "./test/nav.js";

/** A host with one project and a remote machine "build" with its own project. */
function seeded() {
  const host = new FakeDaemon({ hostname: "laptop" });
  host.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true }]);
  const hp = host.addProject({ path: "/src/aven" });
  const hostWt = [...host.worktrees.values()].find((w) => w.projectId === hp.id)!;

  const build = new FakeDaemon({ hostname: "build-01" });
  const rp = build.addProject({ path: "/srv/api" });
  const remoteWt = build.addWorktree({ projectId: rp.id, path: "/srv/w/perf", branch: "perf" });
  const m = host.addMachine({ name: "build", target: { case: "ssh", value: { host: "build-01", user: "ci", port: 2222 } } }, build);
  host.sshHosts = [
    { $typeName: "aven.v1.SshConfigHost", alias: "gpu-box", hostname: "10.0.0.7", user: "dev", port: 0 },
    { $typeName: "aven.v1.SshConfigHost", alias: "mac-mini", hostname: "mac-mini.local", user: "", port: 0 },
  ];
  return { host, build, m, hostWt, remoteWt };
}

function until(cond: () => boolean, ms = 5000): Promise<void> {
  return waitFor(() => expect(cond()).toBe(true), { timeout: ms });
}

describe("Fleet", () => {
  it("runs one store per connected machine through forMachine", async () => {
    const { host, build, m } = seeded();
    const fleet = new Fleet({ resyncDelayMs: 0 });
    fleet.setClient(new AvenClient(host.connect()));
    await until(() => fleet.host.getState().loaded);
    expect(fleet.has(m.id)).toBe(false); // disconnected: no store yet
    expect(fleet.host.getState().machines.get(m.id)?.name).toBe("build");

    host.connectMachine(m.id);
    await until(() => fleet.has(m.id) && fleet.store(m.id).getState().loaded);
    const remote = fleet.store(m.id);
    expect([...remote.getState().projects.values()].map((p) => p.path)).toEqual(["/srv/api"]);
    expect(remote.getState().info?.hostname).toBe("build-01");
    expect([...fleet.host.getState().projects.values()].map((p) => p.path)).toEqual(["/src/aven"]);
    expect(build.callsOf("watchEvents")).toHaveLength(1);

    // Each machine's events reach only its own store.
    const late = build.addProject({ path: "/srv/late" });
    await until(() => remote.getState().projects.has(late.id));
    expect(fleet.host.getState().projects.has(late.id)).toBe(false);
    const hostLate = host.addProject({ path: "/src/late" });
    await until(() => fleet.host.getState().projects.has(hostLate.id));
    expect(remote.getState().projects.has(hostLate.id)).toBe(false);

    // Disconnect pauses the remote store (last state kept); reconnect re-lists.
    host.disconnectMachine(m.id);
    await until(() => remote.getState().client === null);
    expect(remote.getState().projects.size).toBe(2);
    build.silently(() => build.addProject({ path: "/srv/while-away" }));
    host.connectMachine(m.id);
    await until(() => [...remote.getState().projects.values()].some((p) => p.path === "/srv/while-away"));
    expect(fleet.entries().map((e) => e.id)).toEqual(["", m.id]);

    // Removing the machine drops its store.
    await fleet.host.removeMachine(m.id);
    expect(fleet.has(m.id)).toBe(false);
    expect(fleet.entries()).toHaveLength(1);
    fleet.dispose();
  });
});

describe("machines UI", () => {
  function start(d: FakeDaemon, pickDirectory?: () => Promise<string | null>) {
    const conn = fakeConnection(d);
    conn.connect();
    render(<App connection={conn} pickDirectory={pickDirectory} />);
    return conn;
  }

  it("lists machines with their state and follows machine events", async () => {
    const { host, m } = seeded();
    start(host);
    await openFromSidebar("Machines");
    const row = (await within(main()).findByText("build")).closest("button")!;
    expect(row.title).toBe("ci@build-01:2222 · disconnected");
    expect(row.querySelector(".dot")?.className).toContain("idle");

    // Drive each state explicitly: no timers, so nothing races under load.
    act(() => host.setMachineState(m.id, MachineState.CONNECTING, "uploading avend"));
    await waitFor(() => expect(row.textContent).toContain("uploading avend"));
    expect(row.querySelector(".dot")?.className).toContain("connecting");
    act(() => host.setMachineState(m.id, MachineState.CONNECTED));
    await waitFor(() => expect(row.querySelector(".dot")?.className).toContain("connected"));

    act(() => host.setMachineState(m.id, MachineState.ERROR, "ssh: connection refused"));
    await waitFor(() => expect(row.textContent).toContain("ssh: connection refused"));
    act(() => void host.addMachine({ name: "other" }));
    expect(await within(main()).findByText("other")).toBeTruthy();
  });

  it("does not show a remote's last state as current while the host link is down", async () => {
    const { host, m } = seeded();
    host.connectMachine(m.id);
    const conn = start(host);
    await openFromSidebar("Machines");
    const row = (await within(main()).findByText("build")).closest("button")!;
    await waitFor(() => expect(row.querySelector(".dot")?.className).toContain("connected"));
    act(() => conn.disconnect());
    await waitFor(() => expect(row.querySelector(".dot")?.className).toContain("idle"));
    expect(row.title).toContain("unknown: laptop is not connected");
  });

  it("adds a machine from ~/.ssh/config and shows its projects", async () => {
    const { host } = seeded();
    start(host, async () => "/picked");
    await openFromSidebar("Machines");
    fireEvent.click(await screen.findByRole("button", { name: "Add machine" }));
    const form = screen.getByRole("form", { name: "Add machine" });
    fireEvent.click(await within(form).findByRole("button", { name: "gpu-box" }));
    expect(within(form).getByLabelText("SSH host")).toHaveProperty("value", "gpu-box");
    fireEvent.click(within(form).getByRole("button", { name: "Add machine" }));

    await waitFor(() => expect(host.callsOf("addMachine")).toHaveLength(1));
    expect(host.callsOf("addMachine")[0]).toMatchObject({ name: "gpu-box", connect: true, target: { case: "ssh", value: { host: "gpu-box" } } });
    // It is selected and connected; Home shows it empty: add a project with a typed path only.
    await waitFor(() => expect(within(sidebar()).getByRole("button", { name: /^Workspace:/ }).textContent).toContain("gpu-box"));
    fireEvent.click(within(sidebar()).getByRole("button", { name: /^Home/ }));
    const group = await within(main()).findByRole("region", { name: "Projects on gpu-box" });
    fireEvent.click(await within(group).findByRole("button", { name: "Add project…" }));
    const dialog = await screen.findByRole("dialog", { name: "Add project" });
    expect((within(dialog).getByLabelText("Machine") as HTMLSelectElement).selectedOptions[0]!.textContent).toContain("gpu-box");
    const empty = within(dialog).getByRole("form", { name: "Add existing folder" });
    // The system dialog is the host's; remotes browse in the app.
    expect(within(empty).queryByRole("button", { name: "System dialog…" })).toBeNull();
    fireEvent.change(within(empty).getByLabelText("Repository path"), { target: { value: "/home/dev/repo" } });
    fireEvent.click(within(empty).getByRole("button", { name: "Add project" }));
    expect(await within(sidebar()).findByText("repo")).toBeTruthy();
    const machineId = [...host.machines.values()].find((x) => x.name === "gpu-box")!.id;
    expect([...host.remotes.get(machineId)!.projects.values()].map((p) => p.path)).toEqual(["/home/dev/repo"]);
    expect(host.callsOf("addProject")).toHaveLength(0);
  });

  it("connects, disconnects and removes a machine from its page", async () => {
    const { host, m } = seeded();
    start(host);
    await switchMachine("build");
    await openFromSidebar("Machines");
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    expect(await within(sidebar()).findByText("api")).toBeTruthy(); // the remote's project
    expect(within(sidebar()).queryByText("aven")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(await screen.findByText(/build is not connected/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove machine" }));
    await waitFor(() => expect(host.machines.has(m.id)).toBe(false));
    await waitFor(() => expect(within(sidebar()).getByRole("button", { name: /^Workspace:/ }).textContent).not.toContain("build"));
    expect(await within(sidebar()).findByText("aven")).toBeTruthy(); // back on the host
  });

  it("says when a machine's old avend waits to update, and restarts it on request", async () => {
    const { host, m } = seeded();
    host.connectMachine(m.id);
    host.setMachineUpdate(m.id, "v0.5.7", {
      state: RemoteDaemonUpdateState.WAITING,
      fromVersion: "v0.5.7",
      toVersion: "v0.5.24",
      terminals: 2,
      agents: 1,
    });
    start(host);
    await switchMachine("build");
    await openFromSidebar("Machines");
    expect(await screen.findByText("avend v0.5.7 runs here; it updates to v0.5.24 when its last terminal and agent end.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restart now (stops 2 terminals and 1 agent)" }));
    await waitFor(() => expect(host.restarts).toEqual([m.id]));
    await waitFor(() => expect(screen.queryByText(/runs here; it updates/)).toBeNull());

    // The in-place error, then a restart that came back old.
    act(() =>
      host.setMachineUpdate(m.id, "v0.5.7", {
        state: RemoteDaemonUpdateState.WAITING,
        fromVersion: "v0.5.7",
        toVersion: "v0.5.24",
        terminals: 1,
        error: "avend v0.5.24 is older than the running v0.5.30",
      }),
    );
    expect(await screen.findByText(/Updating it in place failed: avend v0\.5\.24 is older than the running v0\.5\.30\./)).toBeTruthy();
    act(() =>
      host.setMachineUpdate(m.id, "v0.5.7", {
        state: RemoteDaemonUpdateState.FAILED,
        fromVersion: "v0.5.7",
        toVersion: "v0.5.24",
        error: "it is still v0.5.7 after a restart",
      }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe("Updating avend to v0.5.24 failed: it is still v0.5.7 after a restart.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("shows an in-place update of a machine's avend once, in a toast and on its panel", async () => {
    const { host, m } = seeded();
    host.connectMachine(m.id);
    start(host);
    await switchMachine("build");
    await openFromSidebar("Machines");
    act(() =>
      host.setMachineUpdate(m.id, "v0.5.24", {
        state: RemoteDaemonUpdateState.UPGRADED,
        fromVersion: "v0.5.7",
        toVersion: "v0.5.24",
        kept: true,
        lost: ["port forward 3000"],
        atUnixMs: 5n,
      }),
    );
    const tail = "updated in place from v0.5.7 to v0.5.24; its terminals and agents kept running. Not kept: port forward 3000.";
    expect(await screen.findByText(`avend ${tail}`)).toBeTruthy(); // the panel
    expect(await screen.findByText(`avend on build ${tail}`)).toBeTruthy(); // the toast
    // Another event for the same update: no second toast.
    act(() => host.setMachineState(m.id, MachineState.CONNECTED));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getAllByText(`avend on build ${tail}`)).toHaveLength(1);
  });

  it("aggregates agents across machines and opens a remote one", async () => {
    const { host, build, m, hostWt, remoteWt } = seeded();
    host.addAgent({ worktreeId: hostWt.id, kind: "claude-code", status: AgentStatus.WORKING, prompt: "local work" });
    const remote = build.addAgent({ worktreeId: remoteWt.id, kind: "codex", status: AgentStatus.NEEDS_INPUT, statusDetail: "Approve rm -rf dist?" });
    host.connectMachine(m.id);
    start(host);

    await within(sidebar()).findByRole("button", { name: /^Home/ });
    const main = document.querySelector("main") as HTMLElement;
    // Home's Agents table lists both machines' agents, with a Machine column.
    const table = await within(main).findByRole("region", { name: "Agents" });
    await waitFor(() => expect(within(table).getAllByRole("row").some((r) => r.getAttribute("aria-label")?.startsWith("Codex"))).toBe(true));
    const rows = within(table).getAllByRole("row");
    const row = rows.find((r) => r.getAttribute("aria-label")?.startsWith("Codex"))!;
    expect(row.querySelector(".col-machine")?.textContent).toBe("build");
    expect(rows.find((r) => r.getAttribute("aria-label")?.startsWith("Claude Code"))!.querySelector(".col-machine")?.textContent).toBe("laptop");
    expect(within(sidebar()).getByRole("img", { name: "Needs you: 1 agent waiting for input" })).toBeTruthy();

    fireEvent.click(within(row).getByRole("button", { name: /^Open / }));
    expect(await screen.findByRole("heading", { name: "perf" })).toBeTruthy();
    expect(document.querySelector(`.terminal-pane[data-session="${remote.sessionId}"]`)?.hasAttribute("hidden")).toBe(false);
    // The terminal attached through the host to the remote daemon.
    await waitFor(() => expect(build.callsOf("attachSession")).toEqual([expect.objectContaining({ sessionId: remote.sessionId })]));
    expect(host.callsOf("attachSession")).toHaveLength(0);
  });
});
