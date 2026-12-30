import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, ChatRole } from "@aven/protocol";
import { App } from "./App.js";
import type { BrowserHost, WebTabEvent } from "./browserHost.js";
import type { CodeEditorProps } from "./editor/types.js";
import { resetSettings, setSetting } from "./settings.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, sidebar, switchMachine } from "./test/nav.js";

vi.mock("./editor/CodeEditor.js", () => ({
  default: ({ value, onChange, reveal }: CodeEditorProps) => <textarea aria-label="Editor" data-line={reveal?.line ?? ""} value={value} onChange={(e) => onChange(e.target.value)} />,
}));

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(target: Element) {
        this.cb([{ target, contentRect: new DOMRect(0, 0, 1200, 800) } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  resetSettings();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const REPO = "/src/aven";
const PAGE = `${REPO}/docs/report.html`;

function fakeBrowser() {
  const calls: [string, ...unknown[]][] = [];
  const subs = new Set<(e: WebTabEvent) => void>();
  const rec = (op: string) => (...args: unknown[]) => void calls.push([op, ...args]);
  const host: BrowserHost = {
    create: rec("create"), navigate: rec("navigate"), back: rec("back"), forward: rec("forward"), reload: rec("reload"),
    toggleDevTools: rec("toggleDevTools"), close: rec("close"), setBounds: () => undefined,
    onEvent: (cb) => (subs.add(cb), () => subs.delete(cb)),
  };
  return { host, of: (op: string) => calls.filter((c) => c[0] === op).map((c) => c.slice(1)), emit: (e: WebTabEvent) => subs.forEach((cb) => cb(e)) };
}

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.addProject({ path: REPO });
  d.fs.put(PAGE, "<h1>hi</h1>\n");
  d.fs.put(`${REPO}/docs/next page.html`, "<h1>next</h1>\n");
  return d;
}

function start(d: FakeDaemon, props: Partial<Parameters<typeof App>[0]> = {}) {
  const conn = fakeConnection(d);
  conn.connect();
  const openExternal = vi.fn();
  render(<App connection={conn} openExternal={openExternal} {...props} />);
  return openExternal;
}

const panel = () => screen.getByRole("complementary", { name: "Worktree details" });
const row = async (name: string) =>
  (await within(await within(panel()).findByRole("tree", { name: "Worktree files" })).findByRole("treeitem", { name: new RegExp(`^${name.replace(/\./g, "\\.")}(,|$)`) })).querySelector(".tree-row") as HTMLElement;
async function openDocs(branch = "main") {
  fireEvent.click(await within(sidebar()).findByText(branch));
  fireEvent.click(await row("docs"));
  return row("report.html");
}
const pane = () => screen.findByRole("region", { name: "Browser" });
const editor = () => screen.findByRole("region", { name: "File report.html" });

describe("HTML files", () => {
  it("open in a tab of Aven's browser, once, and reload there when opened again", async () => {
    setSetting("openUrlsIn", "aven");
    const d = seeded();
    const b = fakeBrowser();
    const openExternal = start(d, { browserHost: b.host });
    const r = await openDocs();
    // A double click is a click, then a double click: one page.
    fireEvent.click(r, { detail: 1 });
    fireEvent.click(r, { detail: 2 });
    fireEvent.doubleClick(r);
    await pane();
    expect(b.of("create")).toEqual([[expect.any(String), expect.stringMatching(/^http:\/\/127\.0\.0\.1:40999\/preview\/.+\/docs\/report\.html$/)]]);
    expect(d.callsOf("openFilePreview")).toMatchObject([{ machineId: "", path: PAGE, root: REPO }]);
    expect(screen.queryByRole("region", { name: "File report.html" })).toBeNull();
    expect(openExternal).not.toHaveBeenCalled();

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
    fireEvent.click(r, { detail: 1 });
    await waitFor(() => expect(b.of("reload")).toHaveLength(1));
    expect(b.of("create")).toHaveLength(1);
  });

  it("open in the system browser when the setting says so, with no tab in Aven", async () => {
    const d = seeded();
    const b = fakeBrowser();
    const openExternal = start(d, { browserHost: b.host });
    fireEvent.click(await openDocs(), { detail: 1 });
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(expect.stringMatching(/\/docs\/report\.html$/)));
    expect(b.of("create")).toEqual([]);
    expect(screen.queryByRole("region", { name: "File report.html" })).toBeNull();
  });

  it("of a remote machine are served by the host daemon", async () => {
    const d = seeded();
    const remote = new FakeDaemon({ hostname: "build-01" });
    remote.addProject({ path: "/srv/api" });
    remote.fs.put("/srv/api/docs/report.html", "<h1>remote</h1>");
    const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
    d.connectMachine(m.id);
    const openExternal = start(d);
    await switchMachine("build-01");
    fireEvent.click(await openDocs(), { detail: 1 });
    await waitFor(() => expect(openExternal).toHaveBeenCalled());
    expect(d.callsOf("openFilePreview")).toMatchObject([{ machineId: m.id, path: "/srv/api/docs/report.html", root: "/srv/api" }]);
    expect(remote.callsOf("openFilePreview")).toEqual([]);
  });

  it("go from the page to the source and back, and the page reloads on save", async () => {
    setSetting("openUrlsIn", "aven");
    const d = seeded();
    const b = fakeBrowser();
    start(d, { browserHost: b.host });
    fireEvent.click(await openDocs(), { detail: 1 });
    const browser = await pane();
    fireEvent.click(within(browser).getByRole("button", { name: "Edit source" }));
    const v = await editor();
    const text = await within(v).findByLabelText("Editor");
    fireEvent.change(text, { target: { value: "<h1>new</h1>\n" } });

    // Unsaved: the page is still the saved file, and the head says so.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
    fireEvent.click(within(v).getByRole("button", { name: "Preview" }));
    expect(await within(v).findByText("Preview shows the saved file")).toBeTruthy();
    await waitFor(() => expect(b.of("reload")).toHaveLength(1));

    fireEvent.click(within(v).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(b.of("reload")).toHaveLength(2));
    expect(b.of("create")).toHaveLength(1);

    // The daemon restarted: Reload asks for the page's new URL.
    d.previewRun = 2;
    fireEvent.click(within(browser).getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(b.of("navigate")).toEqual([[expect.any(String), expect.stringContaining("/preview/t2-")]]));
  });

  it("follow the page's links: Edit source opens the file shown, and other sites have none", async () => {
    setSetting("openUrlsIn", "aven");
    const b = fakeBrowser();
    start(seeded(), { browserHost: b.host });
    fireEvent.click(await openDocs(), { detail: 1 });
    const browser = await pane();
    const [id, url] = b.of("create")[0] as [string, string];
    const at = (u: string) => act(() => b.emit({ type: "state", tabId: id, url: u, title: "", loading: false, canGoBack: true, canGoForward: false }));
    // Untitled, Chromium gives its URL for a title: the tab says the file's name, never the token.
    act(() => b.emit({ type: "state", tabId: id, url, title: url.slice("http://".length), loading: false, canGoBack: false, canGoForward: false }));
    expect(within(browser).getByRole("tab", { name: "report.html" }).title).toBe(PAGE);
    at("https://example.com/report.html");
    expect(within(browser).queryByRole("button", { name: "Edit source" })).toBeNull();
    at(url.replace("/docs/report.html", "/docs/next%20page.html?x=1#top"));
    fireEvent.click(within(browser).getByRole("button", { name: "Edit source" }));
    expect(await screen.findByRole("region", { name: "File next page.html" })).toBeTruthy();
  });

  it("open as source from the tree's menu", async () => {
    const d = seeded();
    const openExternal = start(d);
    fireEvent.contextMenu(await openDocs());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit source" }));
    await editor();
    expect(openExternal).not.toHaveBeenCalled();
    expect(d.callsOf("openFilePreview")).toEqual([]);
  });

  it("say why a page did not open, and offer its source", async () => {
    const d = seeded();
    start(d);
    const r = await openDocs();
    d.fs.remove(PAGE, false);
    fireEvent.click(r, { detail: 1 });
    const toast = (await screen.findByText(/^Could not show report\.html in the browser: /)).closest(".toast") as HTMLElement;
    expect(within(toast).getByRole("button", { name: "Edit source" })).toBeTruthy();
  });

  it("on the web client open in a browser tab taken during the click", async () => {
    const d = seeded();
    d.previewOrigin = "";
    const replace = vi.fn();
    const open = vi.spyOn(window, "open").mockReturnValue({ opener: window, location: { replace }, close: vi.fn() } as unknown as Window);
    start(d, { openExternal: undefined as never });
    fireEvent.click(await openDocs(), { detail: 1 });
    expect(open).toHaveBeenCalledWith("", "_blank");
    // A path on the origin the phone is connected to.
    await waitFor(() => expect(replace).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^${window.location.origin}/preview/.+/docs/report\\.html$`))));
  });

  it("linked in a chat open in the browser; with a line, or by Edit source, in the editor", async () => {
    const d = seeded();
    const wt = [...d.worktrees.values()][0]!;
    d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true }]);
    const a = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.IDLE, cwd: REPO });
    d.setChat(a.id, {
      messages: [{ index: 0, role: ChatRole.ASSISTANT, text: "See `docs/report.html` and `docs/report.html:1`." }],
      state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true },
    });
    const openExternal = start(d);
    fireEvent.click(await within(sidebar()).findByText("main"));
    const links = await waitFor(() => {
      const l = within(main()).getAllByRole("link", { name: /report\.html/ });
      expect(l).toHaveLength(2);
      return l;
    });
    fireEvent.click(links[0]!);
    await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("region", { name: "File report.html" })).toBeNull();

    fireEvent.contextMenu(links[1]!);
    expect(await screen.findByRole("menuitem", { name: /Open file/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Edit source" })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    fireEvent.click(links[1]!);
    expect((await within(await editor()).findByLabelText("Editor")).dataset.line).toBe("1");
    expect(openExternal).toHaveBeenCalledTimes(1);

    fireEvent.contextMenu(links[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit source" }));
    await editor();
    expect(openExternal).toHaveBeenCalledTimes(1);
  });
});
