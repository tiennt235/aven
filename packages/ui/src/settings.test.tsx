import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { TranscriptSummarySchema, type StartAgentRequest } from "@aven/protocol";
import { App } from "./App.js";
import type { BrowserHost } from "./browserHost.js";
import { getSettings, resetSettings } from "./settings.js";
import { shortcutGroups, shortcuts } from "./shortcuts.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, openFromSidebar, sidebar, switchMachine, openPage } from "./test/nav.js";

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

/** The tab strip's + row, then its "…": the Start agent dialog. */
async function openStartDialog() {
  const plus = await screen.findByRole("button", { name: "New tab" });
  await waitFor(() => expect(plus).toHaveProperty("disabled", false));
  fireEvent.click(plus);
  fireEvent.click(within(screen.getByRole("menu", { name: "New tab" })).getByRole("menuitem", { name: "Start with a prompt or profile…" }));
  await screen.findByRole("dialog", { name: /^Start agent in / });
}

function start(d: FakeDaemon, props: Partial<Parameters<typeof App>[0]> = {}) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} {...props} />);
}


describe("Settings", () => {
  it("drops the old per-device instant skip-permissions setting without touching the machine's", async () => {
    localStorage.setItem("aven.settings", JSON.stringify({ openUrlsIn: "aven", instantClaudeSkipPermissions: false }));
    vi.resetModules();
    const fresh = await import("./settings.js");
    expect(fresh.getSettings()).toEqual({ ...fresh.defaultSettings(), openUrlsIn: "aven" });
    expect(fresh.getSettings()).not.toHaveProperty("instantClaudeSkipPermissions");
    localStorage.removeItem("aven.settings");
  });

  it("turns the old \"Ask before closing a running terminal\" off into closeRunningTab stop", async () => {
    localStorage.setItem("aven.settings", JSON.stringify({ confirmCloseRunning: false, format: 2 }));
    vi.resetModules();
    let fresh = await import("./settings.js");
    expect(fresh.getSettings().closeRunningTab).toBe("stop");
    expect(fresh.getSettings()).not.toHaveProperty("confirmCloseRunning");
    // On (the default) asks, as before.
    localStorage.setItem("aven.settings", JSON.stringify({ confirmCloseRunning: true, format: 2 }));
    vi.resetModules();
    fresh = await import("./settings.js");
    expect(fresh.getSettings().closeRunningTab).toBe("ask");
    localStorage.removeItem("aven.settings");
  });

  it("shows and changes what closing a running tab does in Settings › Terminal", async () => {
    const { d } = seeded();
    start(d, { localClient: true });
    await openFromSidebar("Settings");
    const section = await screen.findByRole("region", { name: "Terminal" });
    const select = within(section).getByRole("combobox", { name: "When you close a running tab" }) as HTMLSelectElement;
    expect(select.value).toBe("ask");
    expect([...select.options].map((o) => o.text)).toEqual(["Ask", "Stop it", "Keep running in background"]);
    fireEvent.change(select, { target: { value: "keep" } });
    expect(getSettings().closeRunningTab).toBe("keep");
    expect(JSON.parse(localStorage.getItem("aven.settings")!)).toMatchObject({ closeRunningTab: "keep" });
    fireEvent.change(select, { target: { value: "ask" } });
    expect(getSettings().closeRunningTab).toBe("ask");
  });

  it("moves the instant window's old folder key into the settings once", async () => {
    localStorage.setItem("aven.settings", JSON.stringify({ openUrlsIn: "aven" }));
    localStorage.setItem("aven.instant.cwd", "/home/dev/notes");
    vi.resetModules();
    const fresh = await import("./settings.js");
    expect(fresh.getSettings()).toEqual({ ...fresh.defaultSettings(), openUrlsIn: "aven", instantCwd: "/home/dev/notes" });
    expect(localStorage.getItem("aven.instant.cwd")).toBeNull();
    expect(JSON.parse(localStorage.getItem("aven.settings")!)).toMatchObject({ instantCwd: "/home/dev/notes" });
    // A later change wins over nothing left behind: loading again keeps the stored value.
    fresh.setSetting("instantCwd", "");
    vi.resetModules();
    expect((await import("./settings.js")).getSettings().instantCwd).toBe("");
    localStorage.removeItem("aven.settings");
  });

  it("indexes the sections: a link list and a jump menu that both move to a section and mark it", async () => {
    const { d } = seeded();
    start(d, { localClient: true });
    await openFromSidebar("Settings");
    const index = await screen.findByRole("navigation", { name: "Settings sections" });
    const links = within(index).getAllByRole("link");
    const regions = screen.getAllByRole("region").filter((r) => r.id.startsWith("settings-"));
    expect(links.map((l) => l.textContent)).toEqual(regions.map((r) => r.getAttribute("aria-label")));
    // (Which section is current on load follows layout, which jsdom has none of.)
    const terminal = screen.getByRole("region", { name: "Terminal" });
    fireEvent.click(within(index).getByRole("link", { name: "Terminal" }));
    expect(within(index).getByRole("link", { name: "Terminal" }).getAttribute("aria-current")).toBe("location");
    expect(links.filter((l) => l.getAttribute("aria-current"))).toHaveLength(1);
    expect(document.activeElement).toBe(terminal);
    const jump = screen.getByRole("combobox", { name: "Section" });
    expect((jump as HTMLSelectElement).value).toBe("terminal");
    fireEvent.change(jump, { target: { value: "about" } });
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "About" }));
    expect(within(index).getByRole("link", { name: "About" }).getAttribute("aria-current")).toBe("location");
  });

  it("shows the instant sessions' start folder with the desktop picker and Use home", async () => {
    const { d } = seeded();
    start(d, { pickDirectory: async () => "/home/dev/src/site" });
    await openFromSidebar("Settings");
    const section = await screen.findByRole("region", { name: "Instant sessions" });
    expect(within(section).getByText("Start folder")).toBeTruthy();
    expect(within(section).getByText("~")).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Use home" })).toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: "Change folder…" }));
    await waitFor(() => expect(getSettings().instantCwd).toBe("/home/dev/src/site"));
    expect(within(section).getByText("~/src/site").getAttribute("title")).toBe("/home/dev/src/site");
    fireEvent.click(within(section).getByRole("button", { name: "Use home" }));
    expect(getSettings().instantCwd).toBe("");
  });

  it("shows remote access, the browser setting, profiles link and daemon facts on the desktop", async () => {
    const { d, remote } = seeded();
    remote.boardPoints = undefined;
    start(d, { localClient: true });
    await openFromSidebar("Settings");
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

    // Skipping permission prompts is each machine's own setting, on by default.
    const agents = within(screen.getByRole("region", { name: "Agents" }));
    const skips = await agents.findAllByRole("checkbox", { name: /^Skip permission prompts on / });
    expect(skips.map((c) => c.closest("label")!.textContent)).toEqual(["Skip permission prompts on laptop", "Skip permission prompts on build-01"]);
    await waitFor(() => expect(skips.map((c) => (c as HTMLInputElement).checked)).toEqual([true, true]));
    // The flags are explained once, above the rows.
    expect(agents.getAllByText("--dangerously-skip-permissions")).toHaveLength(1);
    expect(skips[0]!.closest("label")!.className).toContain("on");
    fireEvent.click(skips[0]!);
    await waitFor(() => expect(d.skipPermissions).toBe(false));
    expect(remote.skipPermissions).toBe(true);
    expect(skips[0]).toHaveProperty("checked", false);
    expect(skips[0]!.closest("label")!.className).not.toMatch(/\bon\b/);

    // So is asking Claude Code to file open points; a daemon from before that says so.
    const points = await agents.findByRole<HTMLInputElement>("checkbox", { name: "Put open points on the board on laptop" });
    await waitFor(() => expect(points.checked).toBe(true));
    const after = agents.getByRole<HTMLInputElement>("spinbutton", { name: "Minutes without a message from you on laptop" });
    expect(after.value).toBe("15");
    // Saved once typing pauses, without leaving the field; "3" on the way to "30" is not.
    fireEvent.change(after, { target: { value: "3" } });
    fireEvent.change(after, { target: { value: "30" } });
    await waitFor(() => expect(d.boardAfterMinutes).toBe(30), { timeout: 2000 });
    expect(d.callsOf("setAgentSettings").filter((c) => (c as { boardAfterMinutes?: number }).boardAfterMinutes !== undefined)).toHaveLength(1);
    fireEvent.change(after, { target: { value: "0" } });
    fireEvent.blur(after);
    expect(agents.getByRole("alert").textContent).toBe("Choose 1 to 1440 minutes.");
    expect(after.value).toBe("30");
    fireEvent.click(points);
    await waitFor(() => expect(d.boardPoints).toBe(false));
    expect(points.checked).toBe(false);
    expect(after.disabled).toBe(true);
    expect(d.skipPermissions).toBe(false);
    expect(agents.getByText(/^build-01: this machine’s avend is older/)).toBeTruthy();
    expect(agents.queryByRole("checkbox", { name: "Put open points on the board on build-01" })).toBeNull();

    // Typed, then the page goes with the field still focused: saved all the same.
    fireEvent.click(points);
    await waitFor(() => expect(after.disabled).toBe(false));
    fireEvent.change(after, { target: { value: "1" } });

    // The templates are edited on the Agents page's Settings tab; Settings links there.
    fireEvent.click(agents.getByRole("button", { name: "Edit agent templates" }));
    expect(await screen.findByRole("tab", { name: "Settings", selected: true })).toBeTruthy();
    await waitFor(() => expect(d.boardAfterMinutes).toBe(1), { timeout: 400 });
    await within(await screen.findByRole("complementary", { name: "Templates" })).findByText("reviewer");
  });

  it("says where subscription usage comes from and starts Claude Code from there", async () => {
    const { d } = seeded();
    start(d, { localClient: true });
    await openFromSidebar("Settings");
    const usage = await screen.findByRole("region", { name: "Subscription usage" });
    expect(usage.textContent).toContain("Sessions started in other apps or terminals don't report here.");
    expect(usage.textContent).toContain("Shows after a Codex session runs on this machine.");
    fireEvent.click(within(usage).getByRole("button", { name: "Start Claude Code" }));
    await waitFor(() => expect(d.callsOf("startAgent")).toMatchObject([{ kind: "claude-code", instant: true }]));
  });

  it("explains instead of offering remote access on a paired web client", async () => {
    const { d } = seeded();
    start(d);
    await openFromSidebar("Settings");
    await screen.findByText(/only work on that computer itself/);
    expect(screen.queryByRole("combobox", { name: "Interface" })).toBeNull();
    expect(d.callsOf("getRemoteAccess")).toEqual([]);
    expect(screen.getByRole("region", { name: "About" }).textContent).toContain("remote access");
  });

  it("lists every shortcut from the shortcut table, grouped, with this platform's keys", async () => {
    const { d } = seeded();
    start(d);
    await openFromSidebar("Settings");
    const map = await screen.findByRole("region", { name: "Keyboard shortcuts" });
    expect(within(map).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(shortcutGroups);
    expect(map.querySelectorAll(".shortcut-row")).toHaveLength(shortcuts.length);
    // jsdom is not a Mac: Ctrl, not ⌘.
    const palette = within(map).getByText("Open or close the command palette.").closest(".shortcut-row") as HTMLElement;
    expect([...palette.querySelectorAll("kbd")].map((k) => k.textContent)).toEqual(["Ctrl+K"]);
    expect(palette.textContent).toContain("readline's kill-line");
  });
});

describe("Agents › Settings (templates)", () => {
  const section = () => screen.getByRole("tabpanel", { name: "Settings" });
  const openTemplates = async () => {
    await openFromSidebar("Agents");
    fireEvent.click(await within(main()).findByRole("tab", { name: "Settings" }));
  };
  it("lists each machine's own templates", async () => {
    const { d, remote } = seeded();
    start(d);
    await openTemplates();
    await within(await screen.findByRole("complementary", { name: "Templates" })).findByText("ci-fixer");

    await switchMachine("build-01");
    await openTemplates();
    await waitFor(() => expect((within(section()).getByRole("combobox", { name: "Machine" }) as HTMLSelectElement).selectedOptions[0]?.textContent).toBe("build-01"));
    const list = await screen.findByRole("complementary", { name: "Templates" });
    await within(list).findByText("gpu-bench");
    expect(within(list).queryByText("reviewer")).toBeNull();
    expect(remote.callsOf("listAgentProfiles").length).toBeGreaterThan(0);
  });

  it("starts a template from the daemon's examples and saves it only on Save", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    start(d);
    await openTemplates();
    await screen.findByText("None on laptop yet.");
    fireEvent.click(screen.getByRole("button", { name: "New template" }));
    fireEvent.click(await within(screen.getByRole("menu", { name: "New template" })).findByRole("menuitem", { name: /^ci-fixer/ }));
    expect(d.callsOf("listProfileTemplates").length).toBeGreaterThan(0);
    expect(d.profiles.size).toBe(0);
    fireEvent.click(within(section()).getByRole("button", { name: "Save" }));
    await within(await screen.findByRole("complementary", { name: "Templates" })).findByText("ci-fixer");
    expect(d.profiles.get("ci-fixer")).toMatchObject({ kind: "claude-code", systemPrompt: "You fix failing CI jobs." });
    expect(d.callsOf("saveAgentProfile")).toMatchObject([{ create: true }]);
  });

  it("starts an agent with a profile from the worktree menu and shows its tab", async () => {
    const { d, wt } = seeded();
    start(d);
    fireEvent.click(await within(sidebar()).findByText("main"));
    await openStartDialog();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Start from a template…" }));
    const dialog = await screen.findByRole("dialog", { name: "Start from a template" });
    const profile = await within(dialog).findByRole("combobox", { name: "Template" });
    await waitFor(() => expect((profile as HTMLSelectElement).options.length).toBe(2));
    fireEvent.change(profile, { target: { value: "reviewer" } });
    // Opened from a worktree: that worktree, not the machine, is where it runs.
    expect((within(dialog).getByRole("combobox", { name: "Runs in" }) as HTMLSelectElement).value).toBe(wt.id);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Task for this run (optional)" }), { target: { value: "Review the last commit" } });
    fireEvent.submit(within(dialog).getByRole("form", { name: "Start from a template" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const req = d.callsOf("startAgent")[0] as StartAgentRequest;
    expect(req).toMatchObject({ worktreeId: wt.id, profile: "reviewer", prompt: "Review the last commit" });
    const agent = [...d.agents.values()].find((a) => a.prompt === "Review the last commit")!;
    // The new agent's tab is the selected one, showing its chat.
    await waitFor(() => {
      expect(document.querySelector(`.chat[data-pane-chat="${agent.id}"]`)?.hasAttribute("hidden")).toBe(false);
    });
    // Its tab is named after the profile.
    expect(screen.getByRole("tab", { name: /reviewer/, selected: true })).toBeTruthy();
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
    {
      // The new-tab menu's Browser tab opens the worktree's browser pane with a new tab.
      const plus = await screen.findByRole("button", { name: "New tab" });
      await waitFor(() => expect(plus).toHaveProperty("disabled", false));
      fireEvent.click(plus);
      fireEvent.click(within(screen.getByRole("menu", { name: "New tab" })).getByRole("menuitem", { name: "Browser tab" }));
    }
    const shown = { x: 700, y: 120, width: 500, height: 500 };
    await waitFor(() => expect(rec.bounds().at(-1)).toEqual(shown));

    // The + row is a menu over the pane's corner.
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    await waitFor(() => expect(rec.bounds().at(-1)).toBeNull());
    fireEvent.keyDown(within(screen.getByRole("menu", { name: "New tab" })).getAllByRole("menuitem")[0]!, { key: "Escape" });
    await waitFor(() => expect(rec.bounds().at(-1)).toEqual(shown));

    // A dialog covers everything.
    await openStartDialog();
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

describe("browser pane", () => {
  it("closes itself when its last tab is closed, leaving no empty placeholder", async () => {
    const { d } = seeded();
    const rec = recordingHost();
    start(d, { browserHost: rec.host });
    fireEvent.click(await within(sidebar()).findByText("main"));
    const plus = await screen.findByRole("button", { name: "New tab" });
    await waitFor(() => expect(plus).toHaveProperty("disabled", false));
    fireEvent.click(plus);
    fireEvent.click(within(screen.getByRole("menu", { name: "New tab" })).getByRole("menuitem", { name: "Browser tab" }));
    const pane = await screen.findByRole("region", { name: "Browser" });
    fireEvent.click(within(pane).getByRole("button", { name: /^Close tab / }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Browser" })).toBeNull());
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
    // The knowledge panel opens on the host with the selection as its terminal source.
    let form = await screen.findByRole("form", { name: "Distill into notes" });
    const text = within(form).getByRole("textbox", { name: "Terminal selection" }) as HTMLTextAreaElement;
    expect(text.value).toContain("FAIL cache_test.go:41 stale entry");
    expect((within(form).getByRole("radio", { name: "Terminal" }) as HTMLInputElement).checked).toBe(true);
    // Distill drafts notes into the vault.
    fireEvent.submit(form);
    await waitFor(() => expect(d.callsOf("distill")).toHaveLength(1));
    expect(JSON.stringify(d.callsOf("distill")[0], (_k, v) => (typeof v === "bigint" ? String(v) : v))).toContain("stale entry");

    // Back to the worktree (a fresh terminal): select, then Ctrl+Shift+D.
    fireEvent.click(await within(sidebar()).findByText("main"));
    const host2 = await waitFor(() => {
      const el = document.querySelector(".terminal-pane:not([hidden]) .terminal-host") as HTMLElement;
      expect(el?.textContent).toContain("stale entry");
      return el;
    });
    fireEvent.contextMenu(host2, { clientX: 200, clientY: 200 });
    fireEvent.click(within(await screen.findByRole("menu", { name: "Terminal" })).getByRole("menuitem", { name: "Select all" }));
    const ta = host2.querySelector("textarea")!;
    fireEvent.keyDown(ta, { key: "D", code: "KeyD", ctrlKey: true, shiftKey: true, keyCode: 68 });
    form = await screen.findByRole("form", { name: "Distill into notes" });
    expect((within(form).getByRole("textbox", { name: "Terminal selection" }) as HTMLTextAreaElement).value).toContain("stale entry");
  });

  it("mounts vault settings in Settings and opens Knowledge from the sidebar for the worktree", async () => {
    const { d, wt } = seeded();
    d.addVault({ name: "team-notes", remoteUrl: "https://github.com/dev/team-notes.git" });
    d.transcripts.push({
      summary: create(TranscriptSummarySchema, { path: "/home/dev/.claude/projects/x/1.jsonl", kind: "claude-code", title: "Fix cache staleness", cwd: REPO, messageCount: 2 }),
      messages: [],
    });
    start(d, { localClient: true });
    await openFromSidebar("Settings");
    const kn = await screen.findByRole("region", { name: "Knowledge vaults" });
    await within(kn).findByText("team-notes");

    fireEvent.click(await within(sidebar()).findByText("main"));
    await screen.findByRole("tablist", { name: "Terminals" });
    openPage("Knowledge");
    await screen.findByRole("form", { name: "Distill into notes" });
    await screen.findByText("Fix cache staleness");
    expect(d.callsOf("listTranscripts")).toContainEqual(expect.objectContaining({ cwd: wt.path }));
  });
});
