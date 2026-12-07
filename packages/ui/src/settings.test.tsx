import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { StartAgentRequest } from "@aven/protocol";
import { App } from "./App.js";
import type { BrowserHost } from "./browserHost.js";
import { getSettings, resetSettings } from "./settings.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";

// ProfilesPanel's YAML tab loads Monaco, which does not run in jsdom.
vi.mock("./editor/CodeEditor.js", () => ({ default: () => <textarea aria-label="YAML editor" /> }));

afterEach(() => resetSettings());

const REPO = "/home/dev/src/aven";

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" }]);
  d.addProject({ path: REPO });
  d.addProfile({ name: "reviewer", kind: "claude-code", model: "opus", description: "Reviews diffs" });
  d.addProfile({ name: "ci-fixer", kind: "claude-code" });
  const remote = new FakeDaemon({ hostname: "build-01" });
  remote.addProfile({ name: "gpu-bench", kind: "claude-code" });
  const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
  d.connectMachine(m.id);
  const wt = [...d.worktrees.values()][0]!;
  return { d, remote, wt };
}

function start(d: FakeDaemon, props: Partial<Parameters<typeof App>[0]> = {}) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} {...props} />);
}

const sidebar = () => document.querySelector(".sidebar") as HTMLElement;

describe("Settings", () => {
  it("shows remote access, the browser setting, profiles link and daemon facts on the desktop", async () => {
    const { d } = seeded();
    start(d, { localClient: true });
    fireEvent.click(await within(sidebar()).findByRole("button", { name: "Settings" }));
    const ra = await screen.findByRole("region", { name: "Remote access" });
    // RemoteAccessSettings talks to the host daemon.
    await within(ra).findByRole("combobox", { name: "Interface" });
    expect(d.callsOf("getRemoteAccess").length).toBeGreaterThan(0);

    const browser = screen.getByRole("region", { name: "Browser" });
    fireEvent.change(within(browser).getByRole("combobox"), { target: { value: "aven" } });
    expect(getSettings().openUrlsIn).toBe("aven");

    const about = screen.getByRole("region", { name: "About" });
    await waitFor(() => expect(about.textContent).toContain("avend 0.1.0-fake"));
    expect(about.textContent).toContain("Protocol");
    expect(about.textContent).toContain("local socket");

    fireEvent.click(within(screen.getByRole("region", { name: "Agents" })).getByRole("button", { name: "Open Profiles" }));
    const list = await screen.findByRole("complementary", { name: "Agent profiles" });
    await within(list).findByText("reviewer");
  });

  it("explains instead of offering remote access on a paired web client", async () => {
    const { d } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByRole("button", { name: "Settings" }));
    await screen.findByText(/only work on that computer itself/);
    expect(screen.queryByRole("combobox", { name: "Interface" })).toBeNull();
    expect(d.callsOf("getRemoteAccess")).toEqual([]);
    expect(screen.getByRole("region", { name: "About" }).textContent).toContain("remote access");
  });
});

describe("Profiles", () => {
  it("lists each machine's own profiles", async () => {
    const { d, remote } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByRole("button", { name: /^Profiles/ }));
    await within(await screen.findByRole("complementary", { name: "Agent profiles" })).findByText("ci-fixer");

    fireEvent.click(await within(sidebar()).findByRole("button", { name: /^build-01/ }));
    fireEvent.click(await within(sidebar()).findByRole("button", { name: /^Profiles.*build-01/ }));
    const list = await screen.findByRole("complementary", { name: "Agent profiles" });
    await within(list).findByText("gpu-bench");
    expect(within(list).queryByText("reviewer")).toBeNull();
    expect(remote.callsOf("listAgentProfiles").length).toBeGreaterThan(0);
  });

  it("starts an agent with a profile from the worktree menu and shows its terminal", async () => {
    const { d, wt } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("main"));
    fireEvent.click(await screen.findByRole("button", { name: "Start agent ▾" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Start with profile…" }));
    const dialog = await screen.findByRole("dialog", { name: "Start with profile" });
    const profile = await within(dialog).findByRole("combobox", { name: "Profile" });
    await waitFor(() => expect((profile as HTMLSelectElement).options.length).toBe(2));
    fireEvent.change(profile, { target: { value: "reviewer" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Prompt" }), { target: { value: "Review the last commit" } });
    fireEvent.submit(within(dialog).getByRole("form", { name: "Start agent with profile" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const req = d.callsOf("startAgent")[0] as StartAgentRequest;
    expect(req).toMatchObject({ worktreeId: wt.id, profile: "reviewer", prompt: "Review the last commit" });
    const agent = [...d.agents.values()].find((a) => a.prompt === "Review the last commit")!;
    // The new agent's terminal tab is the selected one.
    await waitFor(() => {
      expect(document.querySelector(`.terminal-pane[data-session="${agent.sessionId}"]`)?.hasAttribute("hidden")).toBe(false);
    });
  });
});

/** Records BrowserHost calls. */
function recordingHost() {
  const calls: unknown[][] = [];
  const rec =
    (op: string) =>
    (...args: unknown[]) =>
      void calls.push([op, ...args]);
  const host: BrowserHost = {
    create: rec("create"),
    navigate: rec("navigate"),
    back: rec("back"),
    forward: rec("forward"),
    reload: rec("reload"),
    toggleDevTools: rec("toggleDevTools"),
    close: rec("close"),
    setBounds: rec("setBounds"),
    onEvent: () => () => {},
  };
  return { host, bounds: () => calls.filter((c) => c[0] === "setBounds").map((c) => c[2]) };
}

const box = (left: number, top: number, width: number, height: number) =>
  ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON() {} }) as DOMRect;

describe("web view overlap", () => {
  it("hides the native view while a menu or dialog covers it and shows it again after", async () => {
    const { d } = seeded();
    const rec = recordingHost();
    // The pane on the right; the Start agent menu drops down over its top-right corner.
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("web-view-slot")) return box(700, 120, 500, 500);
      if (this.classList.contains("menu")) return box(1000, 60, 260, 200);
      if (this.classList.contains("modal-backdrop")) return box(0, 0, 1280, 800);
      if (this.classList.contains("toast")) return box(16, 740, 400, 44);
      return box(0, 0, 0, 0);
    });
    start(d, { browserHost: rec.host });
    fireEvent.click(await within(sidebar()).findByText("main"));
    fireEvent.click(await screen.findByRole("button", { name: "Browser" }));
    fireEvent.click(await screen.findByRole("button", { name: "New browser tab" }));
    const shown = { x: 700, y: 120, width: 500, height: 500 };
    await waitFor(() => expect(rec.bounds().at(-1)).toEqual(shown));

    fireEvent.click(screen.getByRole("button", { name: "Start agent ▾" }));
    await waitFor(() => expect(rec.bounds().at(-1)).toBeNull());
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(rec.bounds().at(-1)).toEqual(shown));

    // A dialog covers everything.
    fireEvent.click(screen.getByRole("button", { name: "Start agent ▾" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Start with profile…" }));
    await screen.findByRole("dialog");
    expect(rec.bounds().at(-1)).toBeNull();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close dialog" }));
    await waitFor(() => expect(rec.bounds().at(-1)).toEqual(shown));

    // A toast in the corner, away from the pane, leaves it alone.
    await waitFor(() => expect(d.callsOf("watchEvents").length).toBeGreaterThan(0));
    const n = rec.bounds().length;
    act(() => d.requestUrl("https://example.com/"));
    await screen.findByText(/Opened https:\/\/example.com\//);
    expect(rec.bounds().slice(n)).not.toContainEqual(null);
    rect.mockRestore();
  });
});

describe("Distill selection", () => {
  it("hands the terminal selection to the knowledge flow from the context menu and the shortcut", async () => {
    const { d, wt } = seeded();
    d.addSession({ worktreeId: wt.id }, "$ go test ./...\r\nFAIL cache_test.go:41 stale entry\r\n$ ");
    start(d);
    fireEvent.click(await within(sidebar()).findByText("main"));
    const host = await waitFor(() => {
      const el = document.querySelector(".terminal-pane:not([hidden]) .terminal-host") as HTMLElement;
      expect(el?.textContent).toContain("stale entry");
      return el;
    });

    // Without a selection the item is there but off.
    fireEvent.contextMenu(host, { clientX: 200, clientY: 200 });
    const menu = await screen.findByRole("menu", { name: "Terminal" });
    expect((within(menu).getByRole("menuitem", { name: /Distill selection/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Select all" }));

    fireEvent.contextMenu(host, { clientX: 200, clientY: 200 });
    fireEvent.click(within(await screen.findByRole("menu", { name: "Terminal" })).getByRole("menuitem", { name: /Distill selection/ }));
    const dialog = await screen.findByRole("dialog", { name: "Distill selection" });
    expect(within(dialog).getByLabelText("Selected text").textContent).toContain("FAIL cache_test.go:41 stale entry");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Ctrl+Shift+D does the same, with the selection still there.
    const ta = host.querySelector("textarea")!;
    fireEvent.keyDown(ta, { key: "D", code: "KeyD", ctrlKey: true, shiftKey: true, keyCode: 68 });
    await screen.findByRole("dialog", { name: "Distill selection" });
  });
});
