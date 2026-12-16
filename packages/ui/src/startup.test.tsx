import { beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MachineState } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, sidebar } from "./test/nav.js";

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  return conn;
}

/** A host ("laptop") with one project, and a remote "build" with /srv/api and its perf worktree, selected. */
function fleet(state: MachineState, detail = "") {
  const host = new FakeDaemon({ hostname: "laptop" });
  host.addProject({ path: "/src/aven" });
  const build = new FakeDaemon({ hostname: "build" });
  const api = build.addProject({ path: "/srv/api" });
  const perf = build.addWorktree({ projectId: api.id, path: "/srv/w/perf", branch: "perf" });
  const m = host.addMachine({ name: "build" }, build);
  host.setMachineState(m.id, state, detail);
  return { host, build, m, perf };
}

const place = (machine: string, view: object) =>
  localStorage.setItem("aven.nav.place", JSON.stringify({ machine, view, tabs: {}, lastWorktree: {} }));
const projectsSection = () => within(sidebar()).getByRole("region", { name: /^Projects on / });
const homeCard = (name: string) => within(main()).getByRole("region", { name }) as HTMLElement;
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map((e) => e.textContent ?? "");

beforeEach(() => localStorage.clear());

describe("startup while a remote machine connects", () => {
  it("paints a restored worktree view as an ordinary padded page, not Home flush under the machine's name", async () => {
    const { host, m, perf } = fleet(MachineState.CONNECTING, "starting avend");
    place(m.id, { kind: "worktree", worktreeId: perf.id });
    start(host);
    await within(main()).findByText("Connecting to build… The worktree opens once it is connected.");
    // Not the worktree layout (flush, no padding), and none of Home's cards under a "build" title.
    expect(main().classList.contains("flush")).toBe(false);
    expect(main().querySelector(".page-drag")).not.toBeNull();
    expect(within(main()).queryByRole("region", { name: "Needs you" })).toBeNull();

    act(() => host.setMachineState(m.id, MachineState.CONNECTED));
    await waitFor(() => expect(document.querySelector(".worktree-view:not([hidden]) > h1")?.textContent).toBe("perf"));
    expect(main().classList.contains("flush")).toBe(true);
  });

  it("without a last known state: a quiet connecting line in the tree and on Home, no error and no all-clear", async () => {
    const { host, m } = fleet(MachineState.CONNECTING, "uploading avend");
    place(m.id, { kind: "home" });
    start(host);
    await within(projectsSection()).findByText("Connecting to build…");
    // The header marks it with the connecting ring (named for screen readers).
    expect(within(projectsSection()).getByRole("heading").textContent).toBe("Projects · build connecting");
    // Home: build's group says it connects; nothing claims that nothing waits or that there are no agents.
    const projects = homeCard("Projects");
    await within(projects).findByRole("region", { name: "Projects on build" });
    expect(within(projects).getByRole("region", { name: "Projects on build" }).textContent).toBe("buildConnecting…");
    expect(within(homeCard("Needs you")).getByText("Connecting to build…")).toBeTruthy();
    expect(within(main()).queryByText(/Nothing is waiting on you/)).toBeNull();
    expect(within(main()).queryByText(/No agents yet/)).toBeNull();
    expect(alerts().filter((a) => /build/.test(a))).toEqual([]);
  });

  it("a connection that failed is an error with its reason and Retry", async () => {
    const { host, m } = fleet(MachineState.ERROR, "ssh: handshake failed; retrying in 2s");
    place(m.id, { kind: "home" });
    start(host);
    const tree = await within(projectsSection()).findByRole("alert");
    expect(tree.textContent).toBe("Could not connect to build: ssh: handshake failed; retrying in 2s.");
    // Home has nothing of build's to show: the Machines card says it failed, no red block in Projects.
    expect(within(homeCard("Projects")).queryByRole("region", { name: "Projects on build" })).toBeNull();
    expect(within(homeCard("Machines")).getByText("error")).toBeTruthy();
    fireEvent.click(within(tree).getByRole("button", { name: "Retry" }));
    await within(projectsSection()).findByText("api");
    expect(alerts().filter((a) => /build/.test(a))).toEqual([]);
  });

  it("reconnecting after the host daemon restarted: the last known tree, marked connecting, never “is not connected”", async () => {
    const { host, m } = fleet(MachineState.CONNECTED);
    place(m.id, { kind: "home" });
    const conn = start(host);
    await within(projectsSection()).findByText("api");

    // The daemon restarts (an update): the app's link drops and comes back to a daemon that connects build again.
    // The host's machine list still says connected until it lists again; the remote store must not list through it.
    act(() => conn.disconnect("daemon restarting"));
    host.setMachineState(m.id, MachineState.CONNECTING, "connecting");
    // As with avend, a call to a machine that is not connected fails at once, before the host's own lists answer.
    const handle = host.handle.bind(host);
    host.handle = (c, f) => (f.call.case === "listMachines" ? void setTimeout(() => handle(c, f), 50) : handle(c, f));
    act(() => void conn.connect());
    await waitFor(() => expect(within(projectsSection()).getByRole("heading").textContent).toBe("Projects · build connecting"));
    await new Promise((r) => setTimeout(r, 100));
    expect(within(projectsSection()).getByText("api")).toBeTruthy();
    expect(within(homeCard("Projects")).getByRole("region", { name: "Projects on build" }).textContent).toContain("connecting…");
    expect(document.body.textContent).not.toContain("is not connected");
    expect(alerts()).toEqual([]);

    act(() => host.setMachineState(m.id, MachineState.CONNECTED));
    await waitFor(() => expect(within(projectsSection()).getByRole("heading").textContent).toBe("Projects · build"));
    cleanup();
  });
});
