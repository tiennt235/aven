import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentStatus } from "@aven/protocol";
import { App } from "../App.js";
import { resetToDefaults } from "../settings.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, openFromSidebar, sidebar } from "../test/nav.js";
import type { OsNotification, OsNotificationEvent, OsNotificationsHost } from "./types.js";
import { ASKED_KEY } from "./useOsNotifications.js";

function fakeHost() {
  const subs = new Set<(e: OsNotificationEvent) => void>();
  const h = { shown: [] as OsNotification[], withdrawn: [] as string[], badge: -1, settings: 0 };
  const host: OsNotificationsHost = {
    show: (n) => void h.shown.push(n),
    withdraw: (ids) => void h.withdrawn.push(...ids),
    setBadge: (n) => void (h.badge = n),
    openSettings: () => void h.settings++,
    onEvent: (cb) => (subs.add(cb), () => void subs.delete(cb)),
  };
  return Object.assign(h, { host, emit: (e: OsNotificationEvent) => act(() => subs.forEach((cb) => cb(e))) });
}

async function start(host?: OsNotificationsHost) {
  const d = new FakeDaemon({ hostname: "laptop" });
  const p = d.addProject({ path: "/home/dev/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const agents = Array.from({ length: 5 }, (_, i) => d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.WORKING, title: `Task ${i}` }));
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} {...(host ? { osNotifications: host } : {})} localClient />);
  await within(sidebar()).findByText("fix-login");
  return { d, agents };
}
const bell = () => within(sidebar()).getByRole("button", { name: /^Notifications/ });

beforeEach(() => localStorage.setItem(ASKED_KEY, "1"));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetToDefaults(["osNotify", "osNotifyAttention", "osNotifyFinished", "osNotifyPrs", "osNotifySound", "dockBadge"]);
  localStorage.clear();
});

describe("system notifications", () => {
  it("sends an agent's question, counts it on the Dock, and takes both back once answered", async () => {
    const h = fakeHost();
    const { d, agents } = await start(h.host);
    expect(h.badge).toBe(0);
    act(() => d.setAgentStatus(agents[0]!.id, AgentStatus.NEEDS_INPUT, "Allow Bash: ls"));
    await waitFor(() => expect(h.badge).toBe(1));
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0]).toMatchObject({ title: "Task 0", subtitle: "Needs input · aven / fix-login", body: "Allow Bash: ls", silent: false });
    expect(h.withdrawn).toEqual([]);
    act(() => d.setAgentStatus(agents[0]!.id, AgentStatus.WORKING));
    await waitFor(() => expect(h.withdrawn).toEqual([h.shown[0]!.id]));
    expect(h.badge).toBe(0);
  });

  it("a click opens the agent and marks it read", async () => {
    const h = fakeHost();
    const { d, agents } = await start(h.host);
    act(() => d.setAgentStatus(agents[1]!.id, AgentStatus.NEEDS_INPUT, "Which one?"));
    await waitFor(() => expect(h.shown).toHaveLength(1));
    h.emit({ type: "click", id: h.shown[0]!.id });
    await waitFor(() => expect(h.badge).toBe(0));
    await waitFor(() => expect(within(main()).getByRole("tab", { name: /Task 1/, selected: true })).toBeTruthy());
  });

  it("reading in the inbox takes it back", async () => {
    const h = fakeHost();
    const { d, agents } = await start(h.host);
    act(() => d.setAgentStatus(agents[0]!.id, AgentStatus.NEEDS_INPUT, "?"));
    await waitFor(() => expect(h.badge).toBe(1));
    fireEvent.click(bell());
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(h.withdrawn).toEqual([h.shown[0]!.id]));
  });

  it("asks once, on the first launch, while the window has focus", async () => {
    localStorage.removeItem(ASKED_KEY);
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const h = fakeHost();
    await start(h.host);
    expect(h.shown).toEqual([]);
    focus.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event("focus")));
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(h.shown).toMatchObject([{ title: "Notifications are on", force: true }]);
    cleanup();
    await start(h.host);
    expect(h.shown).toHaveLength(1);
  });

  it("Settings: a test, a refusal, the macOS settings and the switches", async () => {
    const h = fakeHost();
    const { d, agents } = await start(h.host);
    await openFromSidebar("Settings");
    const page = within(main());
    fireEvent.click(await page.findByRole("button", { name: "Send a test" }));
    expect(h.shown).toMatchObject([{ id: "test", force: true, silent: false }]);
    h.emit({ type: "failed", id: "test", message: "UNErrorDomain error 1." });
    expect(page.getByText(/macOS refused the last notification/)).toBeTruthy();
    h.emit({ type: "shown", id: "test" });
    expect(page.queryByText(/macOS refused/)).toBeNull();
    fireEvent.click(page.getByRole("button", { name: "Open macOS settings" }));
    expect(h.settings).toBe(1);

    fireEvent.click(page.getByRole("checkbox", { name: "Show the unread count on the Dock icon" }));
    fireEvent.click(page.getByRole("checkbox", { name: "Show macOS notifications" }));
    expect((page.getByRole("checkbox", { name: "An agent finishes its turn" }) as HTMLInputElement).disabled).toBe(true);
    act(() => d.setAgentStatus(agents[0]!.id, AgentStatus.NEEDS_INPUT, "?"));
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    expect(h.shown).toHaveLength(1);
    expect(h.badge).toBe(0);
  });

  it("a click on a summary opens the inbox", async () => {
    const h = fakeHost();
    await start(h.host);
    h.emit({ type: "click", id: "summary" });
    expect(within(sidebar()).getByRole("dialog", { name: /^Notifications/ })).toBeTruthy();
  });

  it("without a shell, Settings keeps only the inbox's choice", async () => {
    await start();
    await openFromSidebar("Settings");
    expect(await screen.findByRole("checkbox", { name: "Notify when agent-opened sessions finish" })).toBeTruthy();
    expect(screen.queryByText("Show macOS notifications")).toBeNull();
  });
});
