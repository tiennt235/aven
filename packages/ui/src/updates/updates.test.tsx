import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, openFromSidebar, sidebar } from "../test/nav.js";
import type { DaemonCommand, DaemonHost, DaemonNotice, UpdateCommand, UpdatesHost, UpdateState, UpdateView } from "./types.js";
import { pendingText, updateStatusText, upgradeToast } from "./useUpdates.js";

/** The shell's updater and daemon check, driven by the test. */
function fakeHosts() {
  let view: UpdateView = { status: { state: "idle" }, currentVersion: "0.3.0", channel: "prerelease", auto: true, lastChecked: null };
  let notice: DaemonNotice = { state: "none" };
  const viewSubs = new Set<(v: UpdateView) => void>();
  const noticeSubs = new Set<(n: DaemonNotice) => void>();
  const sent: UpdateCommand[] = [];
  const daemonSent: DaemonCommand[] = [];
  const updates: UpdatesHost = {
    send: (c) => sent.push(c),
    onView: (cb) => (viewSubs.add(cb), () => viewSubs.delete(cb)),
    request: () => viewSubs.forEach((cb) => cb(view)),
  };
  const daemonHost: DaemonHost = {
    send: (c) => daemonSent.push(c),
    onNotice: (cb) => (noticeSubs.add(cb), () => noticeSubs.delete(cb)),
    request: () => noticeSubs.forEach((cb) => cb(notice)),
  };
  return {
    updates,
    daemonHost,
    sent,
    daemonSent,
    setStatus: (status: UpdateState) => act(() => ((view = { ...view, status }), viewSubs.forEach((cb) => cb(view)))),
    setNotice: (n: DaemonNotice) => act(() => ((notice = n), noticeSubs.forEach((cb) => cb(n)))),
  };
}

function start(h: ReturnType<typeof fakeHosts>) {
  const conn = fakeConnection(new FakeDaemon({ hostname: "laptop" }));
  conn.connect();
  render(<App connection={conn} updates={h.updates} daemonHost={h.daemonHost} localClient />);
}

describe("in-app updates", () => {
  it("shows the sidebar pill only while downloading or ready, and restarts from it", async () => {
    const h = fakeHosts();
    start(h);
    await within(sidebar()).findByRole("button", { name: /^Workspace:/ });
    expect(within(sidebar()).queryByText(/Update/)).toBeNull();

    h.setStatus({ state: "downloading", version: "0.4.0", percent: 40 });
    expect(within(sidebar()).getByText("Updating · 40%")).toBeTruthy();

    h.setStatus({ state: "ready", version: "0.4.0" });
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Update ready · Restart" }));
    expect(h.sent).toEqual([{ op: "install" }]);
  });

  it("Settings → Updates: version, channel, automatic checks, Check now", async () => {
    const h = fakeHosts();
    start(h);
    await openFromSidebar("Settings");
    const panel = await screen.findByRole("region", { name: "Updates" });
    expect(within(panel).getByText("0.3.0")).toBeTruthy();
    fireEvent.change(within(panel).getByRole("combobox", { name: "Update channel" }), { target: { value: "stable" } });
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Check automatically" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Check now" }));
    expect(h.sent).toEqual([{ op: "setChannel", channel: "stable" }, { op: "setAuto", auto: false }, { op: "check" }]);

    h.setStatus({ state: "error", message: "offline" });
    expect(within(panel).getByText("Update check failed: offline")).toBeTruthy();
    // A release still being published reads as up to date, with a quiet note.
    h.setStatus({ state: "none", pending: "v0.4.3" });
    expect(within(panel).getByRole("status").textContent).toBe("Aven 0.3.0 is up to date.");
    expect(within(panel).getByText("Aven 0.4.3 is still being published; checking again in 10 minutes.")).toBeTruthy();
    expect(within(panel).queryByText(/failed/)).toBeNull();
    h.setStatus({ state: "available", version: "0.4.0", notes: "Fixes", manual: true });
    fireEvent.click(within(panel).getByRole("button", { name: "Open the 0.4.0 release page" }));
    expect(h.sent.at(-1)).toEqual({ op: "install" });
  });

  it("the palette offers Check for updates and Restart to update", async () => {
    const h = fakeHosts();
    start(h);
    await within(sidebar()).findByRole("button", { name: /^Workspace:/ });
    h.setStatus({ state: "ready", version: "0.4.0" });
    fireEvent.click(within(sidebar()).getByRole("button", { name: /Search/ }));
    expect((await screen.findByRole("option", { name: /Check for updates/ })).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("option", { name: /Restart to update/ }));
    // The palette runs an item after it has closed.
    await waitFor(() => expect(h.sent).toEqual([{ op: "install" }]));
  });

  it("the daemon banner only asks when Aven cannot talk to the old service", async () => {
    const h = fakeHosts();
    start(h);
    await within(sidebar()).findByRole("button", { name: /^Workspace:/ });
    h.setNotice({ state: "outdated", running: "v0.3.0", bundled: "v0.4.0", terminals: 2, agents: 1 });
    const banner = within(main()).getByRole("alert");
    expect(banner.textContent).toBe(
      "The background service is still v0.3.0 (Aven is v0.4.0), and this version of Aven cannot talk to it. Restarting stops 2 terminals and 1 agent; you can resume agents from Home.Restart now",
    );
    expect(within(banner).queryByRole("button", { name: "Later" })).toBeNull();
    fireEvent.click(within(banner).getByRole("button", { name: "Restart now" }));
    expect(h.daemonSent).toEqual([{ op: "restart" }]);

    h.setNotice({ state: "outdated", running: "v0.3.0", bundled: "v0.4.0", terminals: 1, agents: 0 });
    const text = within(main()).getByRole("alert").textContent;
    expect(text).toContain("Restarting stops 1 terminal.");
    expect(text).not.toContain("resume");
  });

  it("waiting for the old service to go idle: no banner, one line in Settings → Updates", async () => {
    const h = fakeHosts();
    start(h);
    await within(sidebar()).findByRole("button", { name: /^Workspace:/ });
    h.setNotice({ state: "waiting", running: "v0.5.15", bundled: "v0.5.20", terminals: 1, agents: 0 });
    expect(within(main()).queryByRole("alert")).toBeNull();
    expect(within(main()).queryByRole("status")).toBeNull();
    expect(screen.queryByText(/background service/i)).toBeNull();

    await openFromSidebar("Settings");
    const panel = await screen.findByRole("region", { name: "Updates" });
    expect(within(panel).getByText("The background service is still v0.5.15. It updates by itself when its last terminal and agent end.")).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Restart now (stops 1 terminal)" }));
    expect(h.daemonSent).toEqual([{ op: "restart" }]);

    // An in-place update that failed says why, in the same line.
    h.setNotice({ state: "waiting", running: "v0.5.15", bundled: "v0.5.20", terminals: 2, agents: 1, upgradeError: "exec refused" });
    expect(within(panel).getByText(/Updating it in place failed: exec refused\./)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Restart now (stops 2 terminals and 1 agent)" })).toBeTruthy();

    // Once it restarted, the row goes away.
    h.setNotice({ state: "none" });
    expect(within(panel).queryByText(/background service/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an in-place update shows no banner and one toast per update", async () => {
    const h = fakeHosts();
    start(h);
    await within(sidebar()).findByRole("button", { name: /^Workspace:/ });
    const n: DaemonNotice = { state: "upgraded", version: "v0.4.0", kept: true, lost: [], at: 1 };
    h.setNotice(n);
    expect(await screen.findByText("Background service updated to v0.4.0; your terminals and agents kept running.")).toBeTruthy();
    expect(within(main()).queryByRole("alert")).toBeNull();
    h.setNotice({ ...n }); // the same update again (a re-sent notice): no second toast
    expect(screen.getAllByText(/Background service updated/)).toHaveLength(1);
  });

  it("web clients get no Updates section", async () => {
    const conn = fakeConnection(new FakeDaemon({ hostname: "laptop" }));
    conn.connect();
    render(<App connection={conn} />);
    await openFromSidebar("Settings");
    await screen.findByRole("region", { name: "Browser" });
    expect(screen.queryByRole("region", { name: "Updates" })).toBeNull();
  });
});

describe("upgradeToast", () => {
  it("says what was kept", () => {
    expect(upgradeToast({ state: "upgraded", version: "v0.5.11", kept: true, lost: [], at: 1 })).toEqual({
      text: "Background service updated to v0.5.11; your terminals and agents kept running.",
    });
    expect(upgradeToast({ state: "upgraded", version: "v0.5.11", kept: true, lost: ["port forward 3000"], at: 1 }).text).toBe(
      "Background service updated to v0.5.11; your terminals and agents kept running. Not kept: port forward 3000.",
    );
    const restarted = upgradeToast({ state: "upgraded", version: "v0.5.11", kept: false, lost: [], at: 1 });
    expect(restarted.bad).toBe(true);
    expect(restarted.text).toContain("stopped");
  });
});

describe("updateStatusText", () => {
  const v = (status: UpdateState, lastChecked: number | null = null): UpdateView => ({ status, currentVersion: "0.3.0", channel: "prerelease", auto: true, lastChecked });
  it("describes each state", () => {
    expect(updateStatusText(v({ state: "none" }, 0), 120_000)).toBe("Aven 0.3.0 is up to date (checked 2 min ago).");
    expect(updateStatusText(v({ state: "none", pending: "v0.4.3" }, 0), 120_000)).toBe("Aven 0.3.0 is up to date (checked 2 min ago).");
    expect(updateStatusText(v({ state: "ready", version: "0.4.0" }))).toBe("Aven 0.4.0 is ready. Restart to update.");
    expect(pendingText(v({ state: "none", pending: "v0.4.3" }))).toBe("Aven 0.4.3 is still being published; checking again in 10 minutes.");
    expect(pendingText({ ...v({ state: "none", pending: "v0.4.3" }), auto: false })).toBe("Aven 0.4.3 is still being published. Check again in a few minutes.");
    expect(pendingText(v({ state: "none" }))).toBeNull();
    expect(updateStatusText(v({ state: "unsupported", message: "Move Aven to Applications to get updates." }))).toBe("Move Aven to Applications to get updates.");
  });
});
