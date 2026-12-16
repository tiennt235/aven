import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { CoderStatusSchema, CoderWorkspaceStatus, MachineKind, PortForwardState, type AddMachineRequest, type StartPortForwardRequest } from "@aven/protocol";
import { create } from "@bufbuild/protobuf";
import { App } from "./App.js";
import type { BrowserHost, WebTabEvent } from "./browserHost.js";
import { resetSettings, setSetting } from "./settings.js";
import { FakeCdpBrowser } from "./test/fakeCdp.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, openFromSidebar, sidebar, switchMachine } from "./test/nav.js";
import { hostReachable, normalizeAddress } from "./urls.js";
import { Store } from "./store.js";
import { worktreeLabel } from "./model.js";

afterEach(() => resetSettings());

/** A BrowserHost that records calls and lets tests send tab events. */
function fakeBrowserHost() {
  const calls: { op: string; args: unknown[] }[] = [];
  const subs = new Set<(e: WebTabEvent) => void>();
  const rec =
    (op: string) =>
    (...args: unknown[]) =>
      void calls.push({ op, args });
  const host: BrowserHost = {
    create: rec("create"),
    navigate: rec("navigate"),
    back: rec("back"),
    forward: rec("forward"),
    reload: rec("reload"),
    toggleDevTools: rec("toggleDevTools"),
    close: rec("close"),
    setBounds: rec("setBounds"),
    onEvent: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
  };
  return { host, calls, of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.args), emit: (e: WebTabEvent) => subs.forEach((cb) => cb(e)) };
}

const REPO = "/home/dev/src/aven";

/** Host "laptop" with a repo; remote "build-01" (connected) with its own repo. */
function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.addProject({ path: REPO });
  const remote = new FakeDaemon({ hostname: "build-01" });
  const rp = remote.addProject({ path: "/srv/api" });
  const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
  d.connectMachine(m.id);
  const remoteWt = [...remote.worktrees.values()].find((w) => w.projectId === rp.id)!;
  const hostWt = [...d.worktrees.values()][0]!;
  return { d, remote, machineId: m.id, remoteWt, hostWt };
}

function start(d: FakeDaemon, props: Partial<Parameters<typeof App>[0]> = {}) {
  const conn = fakeConnection(d);
  conn.connect();
  const openExternal = vi.fn();
  render(<App connection={conn} openExternal={openExternal} {...props} />);
  return { conn, openExternal };
}

/** The Ports panel lives on the Machines page (for the selected machine). */
async function ports() {
  if (!within(main()).queryByRole("heading", { name: "Machines", level: 1 })) await openFromSidebar("Machines");
  return screen.findByRole("region", { name: "Ports" });
}

const selectMachine = switchMachine;

describe("ports panel", () => {
  it("lists the host's ports and opens them on 127.0.0.1", async () => {
    const { d, hostWt } = seeded();
    d.setPorts([
      { port: 5173, address: "127.0.0.1", pid: 4242, processName: "node", command: "vite", worktreeId: hostWt.id },
      { port: 22, address: "0.0.0.0", pid: 1, processName: "sshd" },
    ]);
    const { openExternal } = start(d);
    const panel = await ports();
    const rows = await within(panel).findAllByRole("row", { name: /^Port \d+$/ });
    expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual(["Port 22", "Port 5173"]);
    const vite = within(panel).getByRole("row", { name: "Port 5173" });
    expect(vite.textContent).toContain("node");
    expect(within(vite).getByRole("button", { name: hostWt.branch || hostWt.path })).toBeTruthy();
    // The host itself needs no forward.
    expect(within(vite).queryByRole("button", { name: "Forward" })).toBeNull();
    fireEvent.click(within(vite).getByRole("button", { name: "Open" }));
    expect(openExternal).toHaveBeenCalledWith("http://127.0.0.1:5173/");

    // ports_changed replaces the list.
    act(() => d.setPorts([{ port: 8080, address: "::", processName: "python3" }]));
    await within(panel).findByRole("row", { name: "Port 8080" });
    expect(within(panel).queryByRole("row", { name: "Port 5173" })).toBeNull();
  });

  it("forwards a remote port, opens it, lists the forward and stops it", async () => {
    const { d, remote, machineId } = seeded();
    remote.setPorts([{ port: 3000, address: "127.0.0.1", pid: 77, processName: "next-server" }]);
    const { openExternal } = start(d);
    await selectMachine("build-01");
    const panel = await ports();
    const row = await within(panel).findByRole("row", { name: "Port 3000" });
    expect(within(row).queryByRole("button", { name: "Open" })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Forward" }));
    await within(row).findByRole("button", { name: "Open" });
    expect(d.callsOf("startPortForward")).toMatchObject([{ machineId, remotePort: 3000 }]);
    const fw = [...d.forwards.values()][0]!;
    fireEvent.click(within(row).getByRole("button", { name: "Open" }));
    expect(openExternal).toHaveBeenCalledWith(fw.localUrl);

    // The forwards list follows events: state, connections, auto tag.
    act(() => d.updateForward(fw.id, { activeConnections: 2, state: PortForwardState.WAITING }));
    const list = await within(panel).findByRole("table", { name: "Forwards" });
    const fr = within(list).getByRole("row", { name: "Forward 3000" });
    await waitFor(() => expect(fr.textContent).toContain("2 conns"));
    expect(fr.textContent).toContain("waiting");

    fireEvent.click(within(row).getByRole("button", { name: "Stop forward" }));
    await within(row).findByRole("button", { name: "Forward" });
    expect(d.forwards.size).toBe(0);
    expect(within(panel).queryByRole("table", { name: "Forwards" })).toBeNull();
  });

  it("opens a port with no worktree in the last worktree's browser pane, or says why it used the system browser", async () => {
    const { d, remote, hostWt } = seeded();
    remote.setPorts([{ port: 3000, address: "127.0.0.1", pid: 77, processName: "next-server" }]);
    setSetting("openUrlsIn", "aven");
    const bh = fakeBrowserHost();
    const { openExternal } = start(d, { browserHost: bh.host });

    // No worktree visited yet: the system browser, with a note.
    await selectMachine("build-01");
    let row = await within(await ports()).findByRole("row", { name: "Port 3000" });
    fireEvent.click(within(row).getByRole("button", { name: "Forward" }));
    fireEvent.click(await within(row).findByRole("button", { name: "Open" }));
    const fw = [...d.forwards.values()][0]!;
    expect(openExternal).toHaveBeenCalledWith(fw.localUrl);
    expect(await screen.findByText(/open a worktree first to use Aven's browser pane/)).toBeTruthy();

    // After visiting a host worktree, the forward opens in its pane.
    openExternal.mockClear();
    fireEvent.click(await within(sidebar()).findByRole("button", { name: new RegExp(`^${hostWt.branch}`) }));
    await screen.findByRole("heading", { name: hostWt.branch });
    await selectMachine("build-01");
    row = await within(await ports()).findByRole("row", { name: "Port 3000" });
    fireEvent.click(within(row).getByRole("button", { name: "Open" }));
    await screen.findByRole("region", { name: "Browser" });
    expect(screen.getByRole("heading", { name: hostWt.branch })).toBeTruthy();
    await waitFor(() => expect(bh.of("create")).toEqual([[expect.any(String), fw.localUrl]]));
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("toggles auto-forward per machine", async () => {
    const { d, machineId } = seeded();
    start(d);
    await selectMachine("build-01");
    const box = await within(await ports()).findByRole("checkbox", { name: "Auto-forward new ports" });
    expect((box as HTMLInputElement).checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect((box as HTMLInputElement).checked).toBe(true));
    expect(d.autoForward.has(machineId)).toBe(true);
    // An auto forward shows its tag.
    act(() => void d.startPortForward(machineId, 9000, "127.0.0.1", true));
    const list = await within(await ports()).findByRole("table", { name: "Forwards" });
    expect(within(list).getByRole("row", { name: "Forward 9000" }).textContent).toContain("auto");
  });

  it("shows a forward's error on its own line, as the row's description", async () => {
    const { d, machineId } = seeded();
    start(d);
    await selectMachine("build-01");
    act(() => {
      const f = d.startPortForward(machineId, 6007);
      d.updateForward(f.id, { state: PortForwardState.ERROR, error: "nothing listening on 127.0.0.1:6007" });
    });
    const list = await within(await ports()).findByRole("table", { name: "Forwards" });
    const row = await within(list).findByRole("row", { name: "Forward 6007" });
    await waitFor(() => expect(document.getElementById(row.getAttribute("aria-describedby") ?? "")?.textContent).toBe("nothing listening on 127.0.0.1:6007"));
    // The state cell holds only the state word; the reason is a cell of its own.
    expect(row.querySelector(".fw-status")!.textContent).toBe("error");
    expect(row.querySelector(".fw-error")!.textContent).toBe("nothing listening on 127.0.0.1:6007");
  });

  it("lists a worktree's ports and opens one through a forward", async () => {
    const { d, remote, machineId, remoteWt } = seeded();
    remote.setPorts([
      { port: 8000, address: "127.0.0.1", processName: "uvicorn", worktreeId: remoteWt.id },
      { port: 5432, address: "127.0.0.1", processName: "postgres" },
    ]);
    const { openExternal } = start(d);
    await selectMachine("build-01");
    fireEvent.click(await within(sidebar()).findByText(remoteWt.branch || "main"));
    // The worktree's ports are a tab of its context panel, with their count.
    const portsTab = await screen.findByRole("tab", { name: "Ports, 1" });
    fireEvent.click(portsTab);
    const strip = await within(screen.getByRole("complementary", { name: "Worktree details" })).findByRole("list", { name: "Ports" });
    expect(within(strip).queryByText("5432")).toBeNull();
    fireEvent.click(within(within(strip).getByRole("listitem", { name: "Port 8000" })).getByRole("button", { name: "Open" }));
    await waitFor(() => expect(openExternal).toHaveBeenCalled());
    expect(d.callsOf("startPortForward")).toMatchObject([{ machineId, remotePort: 8000 }]);
    expect(openExternal).toHaveBeenCalledWith([...d.forwards.values()][0]!.localUrl);
  });
});

describe("URLs from agents", () => {
  it("forwards a remote localhost URL, rewrites it and opens it, then offers the Aven browser", async () => {
    const { d, remote, machineId, remoteWt } = seeded();
    const s = remote.addSession({ worktreeId: remoteWt.id });
    const bh = fakeBrowserHost();
    const { openExternal } = start(d, { browserHost: bh.host });
    await within(main()).findByRole("heading", { name: "Agents" });
    await waitFor(() => expect(remote.callsOf("watchEvents").length).toBeGreaterThan(0));

    act(() => remote.requestUrl("http://localhost:5173/app/login?next=%2F#top", s.id));
    await waitFor(() => expect(openExternal).toHaveBeenCalled());
    const fw = [...d.forwards.values()][0]!;
    // The remote asked, not the user: the forward is temporary (not saved, any free port).
    expect(d.callsOf("startPortForward")).toMatchObject([{ machineId, remotePort: 5173, localPort: 0, temporary: true } satisfies Partial<StartPortForwardRequest>]);
    expect(fw.auto).toBe(true);
    const url = `http://127.0.0.1:${fw.localPort}/app/login?next=%2F#top`;
    expect(openExternal).toHaveBeenCalledWith(url);

    const toast = (await screen.findByText(`Opened ${url} from build-01`)).closest(".toast") as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Open in Aven" }));

    // The agent's worktree opens with the URL in a new embedded tab.
    await screen.findByRole("region", { name: "Browser" });
    expect(bh.of("create")).toEqual([[expect.any(String), url]]);
    expect(document.querySelector(".worktree-view:not([hidden]) > h1")?.textContent).toContain(remoteWt.branch || "main");
  });

  it("opens straight in the Aven browser when the setting says so, and leaves host URLs alone", async () => {
    const { d, hostWt } = seeded();
    const s = d.addSession({ worktreeId: hostWt.id });
    setSetting("openUrlsIn", "aven");
    const bh = fakeBrowserHost();
    // jsdom lays nothing out; give the web view placeholder a size.
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.classList.contains("web-view-slot")
        ? ({ x: 600, y: 90, left: 600, top: 90, width: 500, height: 400, right: 1100, bottom: 490, toJSON() {} } as DOMRect)
        : ({ x: 0, y: 0, left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, toJSON() {} } as DOMRect);
    });
    const { openExternal } = start(d, { browserHost: bh.host });
    await waitFor(() => expect(d.callsOf("watchEvents").length).toBeGreaterThan(0));

    act(() => d.requestUrl("http://localhost:3000/", s.id));
    await screen.findByRole("region", { name: "Browser" });
    expect(bh.of("create")).toEqual([[expect.any(String), "http://localhost:3000/"]]);
    expect(d.callsOf("startPortForward")).toEqual([]);
    expect(openExternal).not.toHaveBeenCalled();
    expect(screen.getByText("Opened http://localhost:3000/ from laptop in Aven")).toBeTruthy();

    // The shell reports the tab's title and loading; a page's new window becomes a tab.
    const [tabId] = bh.of("create")[0] as [string];
    act(() => bh.emit({ type: "state", tabId, url: "http://localhost:3000/", title: "Dev server", loading: false, canGoBack: false, canGoForward: false }));
    await screen.findByRole("tab", { name: "Dev server" });
    act(() => bh.emit({ type: "open", openerId: tabId, url: "http://localhost:3000/docs" }));
    await waitFor(() => expect(bh.of("create")).toHaveLength(2));
    // The shown tab sits over its placeholder; the hidden one is hidden.
    const [first, second] = bh.of("create").map((c) => c[0]);
    await waitFor(() => expect(bh.of("setBounds").at(-1)).toEqual([second, { x: 600, y: 90, width: 500, height: 400 }]));
    expect(bh.of("setBounds")).toContainEqual([first, null]);
    rect.mockRestore();
  });

  it("makes a saved forward for a remote's URL only when auto-forward is on for that machine", async () => {
    const { d, remote, machineId, remoteWt } = seeded();
    d.autoForward.add(machineId);
    const s = remote.addSession({ worktreeId: remoteWt.id });
    const { openExternal } = start(d);
    await waitFor(() => expect(remote.callsOf("watchEvents").length).toBeGreaterThan(0));
    await waitFor(() => expect(d.callsOf("listPortForwards").length).toBeGreaterThan(0));
    act(() => remote.requestUrl("http://localhost:5173/", s.id));
    await waitFor(() => expect(openExternal).toHaveBeenCalled());
    expect(d.callsOf("startPortForward")).toMatchObject([{ machineId, remotePort: 5173, temporary: false }]);
  });

  it("refuses a file: URL from a remote and says why", async () => {
    const { d, remote } = seeded();
    const { openExternal } = start(d);
    await waitFor(() => expect(remote.callsOf("watchEvents").length).toBeGreaterThan(0));
    act(() => remote.requestUrl("file:///Applications/Calculator.app"));
    const toast = await screen.findByText(/^Not opening file:\/\/\/Applications\/Calculator\.app from build-01:/);
    expect(toast.textContent).toContain("a session can open only http, https and mailto links");
    expect(toast.textContent).toContain("could start a program on this computer");
    expect(openExternal).not.toHaveBeenCalled();
    expect(d.callsOf("startPortForward")).toEqual([]);
  });

  it("refuses non-web URLs", async () => {
    const { d } = seeded();
    const { openExternal } = start(d);
    await waitFor(() => expect(d.callsOf("watchEvents").length).toBeGreaterThan(0));
    act(() => d.requestUrl("javascript:alert(1)"));
    await screen.findByText(/Not opening javascript:alert\(1\)/);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("rewrites only loopback hosts and keeps the scheme", async () => {
    const d = new FakeDaemon();
    const m = d.addMachine({ name: "m" }, new FakeDaemon());
    d.connectMachine(m.id);
    const conn = fakeConnection(d);
    const store = new Store({ host: true });
    store.setClient(conn.connect());
    expect(await hostReachable("https://example.com/x", m.id, store)).toBe("https://example.com/x");
    expect(await hostReachable("http://0.0.0.0:8000/a", "", store)).toBe("http://127.0.0.1:8000/a");
    const r = await hostReachable("https://[::1]:8443/q?a=1", m.id, store);
    expect(r).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/q\?a=1$/);
    expect(normalizeAddress("localhost:3000/x")).toBe("http://localhost:3000/x");
    expect(normalizeAddress("example.com")).toBe("https://example.com");
    store.dispose();
  });
});

describe("headless browser", () => {
  it("starts a browser, forwards its CDP port, screencasts and sends input", async () => {
    const { d, remote, machineId, remoteWt } = seeded();
    const cdp = new FakeCdpBrowser();
    start(d, { cdpSocket: cdp.factory });
    await selectMachine("build-01");
    fireEvent.click(await within(sidebar()).findByText(remoteWt.branch || "main"));
    {
      // The new-tab menu's Browser tab opens the worktree's browser pane with a new tab.
      const plus = await screen.findByRole("button", { name: "New tab" });
      await waitFor(() => expect(plus).toHaveProperty("disabled", false));
      fireEvent.click(plus);
      fireEvent.click(within(screen.getByRole("menu", { name: "New tab" })).getByRole("menuitem", { name: "Browser tab" }));
    }
    const pane = await screen.findByRole("region", { name: "Browser" });
    fireEvent.click(within(pane).getByRole("button", { name: "Start browser" }));

    // The CDP port is forwarded to the host and the renderer connects there.
    await waitFor(() => expect(cdp.connects).toHaveLength(1));
    const b = [...remote.browsers.values()][0]!;
    expect(remote.callsOf("startBrowser")).toMatchObject([{ worktreeId: remoteWt.id }]);
    expect(d.callsOf("startPortForward")).toMatchObject([{ machineId, remotePort: b.cdpPort }]);
    const fw = [...d.forwards.values()][0]!;
    expect(cdp.connects[0]).toBe(`ws://127.0.0.1:${fw.localPort}/devtools/browser/${b.id}`);
    expect(within(pane).getByText(`AVEN_CDP_URL=${b.browserWsUrl}`)).toBeTruthy();

    // Attached to the page, screencasting JPEG about 1280 wide; frames are acked.
    await waitFor(() => expect(cdp.of("Page.screencastFrameAck")).toHaveLength(1));
    expect(cdp.of("Target.attachToTarget")[0]!.params).toEqual({ targetId: "page-1", flatten: true });
    expect(cdp.of("Page.startScreencast")[0]).toMatchObject({ params: { format: "jpeg", maxWidth: 1280 }, sessionId: "sess-1" });
    const canvas = within(pane).getByLabelText(/^Screen of/) as HTMLCanvasElement;
    expect(canvas.dataset.frames).toBe("1");

    // Pointer positions map from the canvas's box to page pixels.
    canvas.getBoundingClientRect = () => ({ left: 10, top: 20, width: 640, height: 400, right: 650, bottom: 420, x: 10, y: 20, toJSON() {} });
    fireEvent.mouseDown(canvas, { clientX: 330, clientY: 220, button: 0, detail: 1 });
    fireEvent.mouseUp(canvas, { clientX: 330, clientY: 220, button: 0, detail: 1 });
    await waitFor(() => expect(cdp.of("Input.dispatchMouseEvent")).toHaveLength(2));
    expect(cdp.of("Input.dispatchMouseEvent")[0]).toMatchObject({ params: { type: "mousePressed", x: 640, y: 400, button: "left", clickCount: 1 }, sessionId: "sess-1" });
    fireEvent.keyDown(canvas, { key: "a", code: "KeyA", keyCode: 65 });
    fireEvent.keyDown(canvas, { key: "Enter", code: "Enter", keyCode: 13 });
    fireEvent.keyDown(canvas, { key: "Backspace", code: "Backspace", keyCode: 8 });
    await waitFor(() => expect(cdp.of("Input.dispatchKeyEvent")).toHaveLength(3));
    expect(cdp.of("Input.dispatchKeyEvent").map((c) => [c.params.type, c.params.text])).toEqual([
      ["keyDown", "a"],
      ["keyDown", "\r"],
      ["rawKeyDown", undefined],
    ]);

    // The address bar navigates the page; the page's URL comes back.
    const address = within(pane).getByRole("textbox", { name: "Address" });
    fireEvent.change(address, { target: { value: "localhost:8000/admin" } });
    fireEvent.submit(address.closest("form")!);
    await waitFor(() => expect(cdp.of("Page.navigate")[0]?.params).toEqual({ url: "http://localhost:8000/admin" }));
    await waitFor(() => expect((address as HTMLInputElement).value).toBe("http://localhost:8000/admin"));
    await waitFor(() => expect(canvas.dataset.frames).toBe("2"));

    // Stop ends the browser; its tab goes away.
    fireEvent.click(within(pane).getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(within(pane).queryByLabelText(/^Screen of/)).toBeNull());
    expect(remote.callsOf("stopBrowser")).toMatchObject([{ browserId: b.id }]);
  });

  it("says when the machine has no Chromium, and offers a link on clients without a web view", async () => {
    const { d, hostWt } = seeded();
    d.browserExecutable = "";
    start(d);
    fireEvent.click(await within(sidebar()).findByText(hostWt.branch || "main"));
    {
      // The new-tab menu's Browser tab opens the worktree's browser pane with a new tab.
      const plus = await screen.findByRole("button", { name: "New tab" });
      await waitFor(() => expect(plus).toHaveProperty("disabled", false));
      fireEvent.click(plus);
      fireEvent.click(within(screen.getByRole("menu", { name: "New tab" })).getByRole("menuitem", { name: "Browser tab" }));
    }
    const pane = await screen.findByRole("region", { name: "Browser" });
    expect((within(pane).getByRole("button", { name: "Start browser" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(pane).getByRole("button", { name: "New browser tab" }));
    const address = within(pane).getByRole("textbox", { name: "Address" });
    fireEvent.change(address, { target: { value: "localhost:3000" } });
    fireEvent.submit(address.closest("form")!);
    const link = await within(pane).findByRole("link", { name: /Open http:\/\/localhost:3000 in a new tab/ });
    expect(link.getAttribute("target")).toBe("_blank");
  });
});

describe("Coder", () => {
  async function openCoderTab() {
    if (!within(main()).queryByRole("heading", { name: "Machines", level: 1 })) await openFromSidebar("Machines");
    fireEvent.click(await within(main()).findByRole("button", { name: "Add machine" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Coder" }));
  }

  it("asks to log in when the coder CLI is not logged in", async () => {
    const { d } = seeded();
    start(d);
    await openCoderTab();
    await screen.findByText("Not logged in to Coder");
    expect(screen.getByText("coder login <deployment URL>")).toBeTruthy();
    expect(d.callsOf("listCoderWorkspaces")).toEqual([]);
  });

  it("lists workspaces, starts one and adds one as a machine", async () => {
    const { d } = seeded();
    d.coder = create(CoderStatusSchema, { authenticated: true, username: "dev", deploymentUrl: "https://coder.example.com" });
    d.addCoderWorkspace({ name: "gpu", template: "cuda-dev", status: CoderWorkspaceStatus.STOPPED });
    d.addCoderWorkspace({ name: "web", template: "node", status: CoderWorkspaceStatus.RUNNING });
    start(d);
    await openCoderTab();
    const gpu = await screen.findByRole("listitem", { name: "Workspace gpu" });
    expect(gpu.textContent).toContain("cuda-dev");
    expect(gpu.textContent).toContain("stopped");
    expect(screen.getByText("dev · https://coder.example.com")).toBeTruthy();

    fireEvent.click(within(gpu).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(d.callsOf("startCoderWorkspace")).toMatchObject([{ workspace: "dev/gpu" }]));
    await waitFor(() => expect(gpu.textContent).toMatch(/starting|running/));

    const web = screen.getByRole("listitem", { name: "Workspace web" });
    fireEvent.click(within(web).getByRole("button", { name: "Add as machine" }));
    await waitFor(() => expect(d.machines.size).toBe(2));
    const req = d.callsOf("addMachine")[0] as AddMachineRequest;
    expect(req).toMatchObject({ name: "web", connect: true, target: { case: "coder", value: { workspace: "dev/web" } } });
    const m = [...d.machines.values()].find((x) => x.name === "web")!;
    expect(m.kind).toBe(MachineKind.CODER);
    // The new machine is selected and shows as a Coder machine.
    await waitFor(() => expect(within(sidebar()).getByRole("button", { name: /^Workspace:/ }).textContent).toContain("web"));
    await openFromSidebar("Machines");
    const row = await within(main()).findByRole("button", { name: /^web/ });
    expect(row.className).toContain("active");
    expect(row.textContent).toContain("coder");

    // Already added: the workspace points at its machine.
    await openCoderTab();
    const again = await screen.findByRole("listitem", { name: "Workspace web" });
    expect(within(again).getByRole("button", { name: "Machine: web" })).toBeTruthy();
  });
});

describe("choosing ports and forwarding anything", () => {
  const dialog = (name: string | RegExp) => screen.findByRole("dialog", { name });
  const setField = (root: HTMLElement, name: string, value: string) => fireEvent.change(within(root).getByRole("textbox", { name }), { target: { value } });

  it("forwards to a chosen local port, checks it, and shows the daemon's in-use error", async () => {
    const { d, remote, machineId } = seeded();
    remote.setPorts([{ port: 3000, address: "127.0.0.1", processName: "next-server" }]);
    d.busyLocalPorts.add(4000);
    start(d);
    await selectMachine("build-01");
    const row = await within(await ports()).findByRole("row", { name: "Port 3000" });
    fireEvent.click(within(row).getByRole("button", { name: "More ways to forward port 3000" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Forward to port…" }));
    const dlg = await dialog("Forward port 3000");
    // The field starts at the remote port.
    expect((within(dlg).getByRole("textbox", { name: "Local port" }) as HTMLInputElement).value).toBe("3000");

    for (const bad of ["abc", "0", "70000"]) {
      setField(dlg, "Local port", bad);
      fireEvent.click(within(dlg).getByRole("button", { name: "Forward" }));
      expect(within(dlg).getByRole("alert").textContent).toBe("A port is a number from 1 to 65535");
    }
    expect(d.callsOf("startPortForward")).toEqual([]);

    setField(dlg, "Local port", "4000");
    fireEvent.click(within(dlg).getByRole("button", { name: "Forward" }));
    expect((await within(dlg).findByRole("alert")).textContent).toBe("local port 4000 is in use");
    expect(d.forwards.size).toBe(0);

    setField(dlg, "Local port", "4001");
    fireEvent.click(within(dlg).getByRole("button", { name: "Forward" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Forward port 3000" })).toBeNull());
    expect(d.callsOf("startPortForward").at(-1)).toMatchObject({ machineId, remotePort: 3000, localPort: 4001 });
    expect([...d.forwards.values()][0]!.localPort).toBe(4001);
    expect(await within(row).findByText("→ 4001")).toBeTruthy();
  });

  it("changes an active forward's local port in one step, keeping it when the port is busy", async () => {
    const { d, remote, machineId } = seeded();
    remote.setPorts([{ port: 3000, address: "127.0.0.1" }]);
    const fw = d.startPortForward(machineId, 3000);
    d.busyLocalPorts.add(5000);
    start(d);
    await selectMachine("build-01");
    const list = await within(await ports()).findByRole("table", { name: "Forwards" });
    fireEvent.click(within(within(list).getByRole("row", { name: "Forward 3000" })).getByRole("button", { name: "Change port…" }));
    const dlg = await dialog("Change local port for build-01:3000");
    expect((within(dlg).getByRole("textbox", { name: "Local port" }) as HTMLInputElement).value).toBe(String(fw.localPort));

    setField(dlg, "Local port", "5000");
    fireEvent.click(within(dlg).getByRole("button", { name: "Change port" }));
    expect((await within(dlg).findByRole("alert")).textContent).toBe("local port 5000 is in use");
    expect(d.forwards.get(fw.id)!.localPort).toBe(fw.localPort);

    setField(dlg, "Local port", "5001");
    fireEvent.click(within(dlg).getByRole("button", { name: "Change port" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Same forward (id), new port: no separate stop and start.
    expect(d.callsOf("stopPortForward")).toEqual([]);
    expect([...d.forwards.values()].map((f) => [f.id, f.localPort])).toEqual([[fw.id, 5001]]);
    await waitFor(() => expect(within(list).getByRole("row", { name: "Forward 3000" }).textContent).toContain("127.0.0.1:5001"));
  });

  it("Forward port… forwards any host and port the machine reaches, and refuses the host", async () => {
    const { d, machineId } = seeded();
    start(d);
    await selectMachine("build-01");
    fireEvent.click(within(await ports()).getByRole("button", { name: "Forward port…" }));
    const dlg = await dialog("Forward port");
    const machineBox = within(dlg).getByRole("combobox", { name: "Machine" }) as HTMLSelectElement;
    expect(machineBox.value).toBe(machineId);
    expect((within(dlg).getByRole("textbox", { name: "Remote host" }) as HTMLInputElement).value).toBe("127.0.0.1");

    // The host: no forward needed, and nothing to submit.
    fireEvent.change(machineBox, { target: { value: "" } });
    expect(within(dlg).getByRole("status").textContent).toMatch(/Ports on this computer need no forward/);
    expect((within(dlg).getByRole("button", { name: "Forward" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(machineBox, { target: { value: machineId } });

    // Field checks before anything is sent.
    setField(dlg, "Remote host", "http://db.internal");
    fireEvent.click(within(dlg).getByRole("button", { name: "Forward" }));
    expect(within(dlg).getByText(/Leave out the scheme/)).toBeTruthy();
    expect(within(dlg).getByText("Enter a port")).toBeTruthy();
    setField(dlg, "Remote host", "db internal");
    setField(dlg, "Remote port", "5432");
    setField(dlg, "Local port", "99999");
    fireEvent.click(within(dlg).getByRole("button", { name: "Forward" }));
    expect(within(dlg).getByText("A hostname has no spaces")).toBeTruthy();
    expect(within(dlg).getByText("A port is a number from 1 to 65535")).toBeTruthy();
    expect(d.callsOf("startPortForward")).toEqual([]);

    // A daemon error shows inline and keeps the form.
    d.busyLocalPorts.add(15432);
    setField(dlg, "Remote host", "10.0.3.7");
    setField(dlg, "Local port", "15432");
    fireEvent.click(within(dlg).getByRole("button", { name: "Forward" }));
    expect((await within(dlg).findByRole("alert")).textContent).toBe("local port 15432 is in use");

    setField(dlg, "Local port", "");
    fireEvent.click(within(dlg).getByRole("button", { name: "Forward" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(d.callsOf("startPortForward").at(-1)).toMatchObject({ machineId, remoteHost: "10.0.3.7", remotePort: 5432, localPort: 0 });
    const list = await within(await ports()).findByRole("table", { name: "Forwards" });
    expect(within(list).getByRole("row", { name: "Forward 10.0.3.7:5432" })).toBeTruthy();
  });

  it("starts Forward port… on the first remote from the host, and from the palette", async () => {
    const { d, machineId } = seeded();
    start(d);
    fireEvent.click(within(await ports()).getByRole("button", { name: "Forward port…" }));
    let dlg = await dialog("Forward port");
    expect((within(dlg).getByRole("combobox", { name: "Machine" }) as HTMLSelectElement).value).toBe(machineId);
    fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));

    fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });
    const pal = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(pal).getByRole("combobox", { name: "Search Aven" }), { target: { value: "forward port" } });
    fireEvent.click(within(pal).getByRole("option", { name: /Forward port…/ }));
    dlg = await dialog("Forward port");
    expect((within(dlg).getByRole("combobox", { name: "Machine" }) as HTMLSelectElement).value).toBe(machineId);
  });

  it("copies a forward's URL through the shell's clipboard and says so", async () => {
    const { d, remote, machineId } = seeded();
    remote.setPorts([{ port: 3000, address: "127.0.0.1" }]);
    const fw = d.startPortForward(machineId, 3000);
    const copyText = vi.fn(() => Promise.resolve());
    start(d, { copyText });
    await selectMachine("build-01");
    const row = await within(await ports()).findByRole("row", { name: "Port 3000" });
    fireEvent.click(within(row).getByRole("button", { name: "Copy URL" }));
    expect(copyText).toHaveBeenCalledWith(`http://127.0.0.1:${fw.localPort}/`);
    expect(await screen.findByText(`Copied http://127.0.0.1:${fw.localPort}/`)).toBeTruthy();
    // The button shows the success Check only once the clipboard took the URL.
    const copied = await within(row).findByRole("button", { name: "Copied" });
    expect(copied.classList.contains("copied")).toBe(true);

    copyText.mockImplementationOnce(() => Promise.reject(new Error("no clipboard")));
    const list = within(await ports()).getByRole("table", { name: "Forwards" });
    const fwRow = within(list).getByRole("row", { name: "Forward 3000" });
    fireEvent.click(within(fwRow).getByRole("button", { name: "Copy URL" }));
    expect(await screen.findByText(/Could not copy .*no clipboard/)).toBeTruthy();
    // A refused copy never shows the Check: the button turns danger and says "Not copied".
    const failed = await within(fwRow).findByRole("button", { name: "Not copied" });
    expect(failed.classList.contains("copy-failed")).toBe(true);
    expect(failed.classList.contains("copied")).toBe(false);
    expect(within(fwRow).getByRole("status").textContent).toBe("Could not copy the URL");
  });

  it("forwards to a chosen port from the worktree's Ports tab, and offers Forward port… there", async () => {
    const { d, remote, machineId, remoteWt } = seeded();
    remote.setPorts([{ port: 8000, address: "127.0.0.1", processName: "uvicorn", worktreeId: remoteWt.id }]);
    const copyText = vi.fn(() => Promise.resolve());
    start(d, { copyText });
    await selectMachine("build-01");
    fireEvent.click(await within(sidebar()).findByText(remoteWt.branch || "main"));
    fireEvent.click(await screen.findByRole("tab", { name: "Ports, 1" }));
    const strip = await within(screen.getByRole("complementary", { name: "Worktree details" })).findByRole("list", { name: "Ports" });
    fireEvent.click(within(strip).getByRole("button", { name: "Port 8000 options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Forward to port…" }));
    const dlg = await dialog("Forward port 8000");
    setField(dlg, "Local port", "18000");
    fireEvent.click(within(dlg).getByRole("button", { name: "Forward" }));
    await waitFor(() => expect(d.forwards.size).toBe(1));
    expect([...d.forwards.values()][0]).toMatchObject({ machineId, remotePort: 8000, localPort: 18000 });
    expect(await within(strip).findByText("→ 18000")).toBeTruthy();

    // A forwarded chip's menu copies, moves and stops it.
    fireEvent.click(within(strip).getByRole("button", { name: "Port 8000 options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy URL" }));
    expect(copyText).toHaveBeenCalledWith("http://127.0.0.1:18000/");
    fireEvent.click(within(strip).getByRole("button", { name: "Port 8000 options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Stop forward" }));
    await waitFor(() => expect(d.forwards.size).toBe(0));

    fireEvent.click(within(screen.getByRole("complementary", { name: "Worktree details" })).getByRole("button", { name: "Forward port…" }));
    expect((within(await dialog("Forward port")).getByRole("combobox", { name: "Machine" }) as HTMLSelectElement).value).toBe(machineId);
  });
});

describe("Home: Forwarded ports", () => {
  it("is absent without forwards", async () => {
    const { d } = seeded();
    start(d);
    await screen.findByRole("region", { name: "Projects" }).catch(() => undefined);
    await within(main()).findByRole("heading", { name: "Machines" });
    expect(screen.queryByRole("region", { name: "Forwarded ports" })).toBeNull();
  });

  it("lists every forward with its state, process and worktree, and opens, copies and stops them", async () => {
    const { d, remote, machineId, remoteWt } = seeded();
    remote.setPorts([{ port: 3000, address: "127.0.0.1", processName: "next-server", worktreeId: remoteWt.id }]);
    const a = d.startPortForward(machineId, 3000);
    const b = d.startPortForward(machineId, 5432, "10.0.3.7");
    const c = d.startPortForward(machineId, 9000);
    d.updateForward(b.id, { state: PortForwardState.WAITING, error: "waiting for machine build-01" });
    d.updateForward(c.id, { state: PortForwardState.ERROR, error: "nothing listening on 127.0.0.1:9000" });
    const copyText = vi.fn(() => Promise.resolve());
    const { openExternal } = start(d, { copyText });
    const card = await screen.findByRole("region", { name: "Forwarded ports" });
    const item = (name: string) => within(card).getByRole("listitem", { name });
    await waitFor(() => expect(item("Forward build-01:3000").textContent).toContain("next-server"));
    expect(item("Forward build-01:3000").textContent).toContain(`3000 → ${a.localPort}`);
    expect(item("Forward build-01:3000").textContent).toContain("active");
    expect(item("Forward build-01:3000").textContent).toContain(`next-server · ${worktreeLabel(remoteWt, "api")}`);
    expect(item("Forward build-01:10.0.3.7:5432").textContent).toContain("waiting");
    expect(item("Forward build-01:9000").textContent).toContain("nothing listening on 127.0.0.1:9000");

    // One line per forward: the line opens it, its … menu has Open, Copy URL and Stop.
    fireEvent.click(within(item("Forward build-01:3000")).getByRole("button", { name: /^3000 →/ }));
    expect(openExternal).toHaveBeenCalledWith(a.localUrl);
    const menu = async (where: string, action: string) => {
      fireEvent.click(within(item(`Forward ${where}`)).getByRole("button", { name: `Actions for ${where}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: action }));
    };
    await menu("build-01:3000", "Copy URL");
    expect(copyText).toHaveBeenCalledWith(`http://127.0.0.1:${a.localPort}/`);
    await menu("build-01:9000", "Stop");
    await waitFor(() => expect(within(card).queryByRole("listitem", { name: "Forward build-01:9000" })).toBeNull());
    expect(d.forwards.has(c.id)).toBe(false);

    // One Tab stop for the list: the current line and its menu; the arrows move between lines.
    const lines = within(card).getAllByRole("button", { name: /→/ });
    expect(lines.map((b) => b.tabIndex)).toEqual([0, -1]);
    expect(within(item("Forward build-01:10.0.3.7:5432")).getByRole("button", { name: /^Actions for/ }).tabIndex).toBe(-1);
    act(() => lines[0]!.focus());
    fireEvent.keyDown(lines[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(lines[1]);

    // Manage: the host's Machines page, which lists every machine's forwards.
    fireEvent.click(within(card).getByRole("button", { name: "Manage forwards" }));
    const list = await within(await ports()).findByRole("table", { name: "Forwards" });
    expect(within(list).getAllByRole("row").map((r) => r.getAttribute("aria-label"))).toEqual(["Forward build-01:3000", "Forward build-01:10.0.3.7:5432"]);
    expect(within(within(list).getByRole("row", { name: "Forward build-01:3000" })).getByRole("button", { name: "Copy URL" })).toBeTruthy();
  });
  it("shows the last known forwards, inert, while the daemon is not connected", async () => {
    const { d, machineId } = seeded();
    d.startPortForward(machineId, 3000);
    const { conn, openExternal } = start(d);
    const card = await screen.findByRole("region", { name: "Forwarded ports" });
    await within(card).findByRole("listitem", { name: "Forward build-01:3000" });
    act(() => conn.disconnect());
    await waitFor(() => expect(card.textContent).toContain("Last known state. Not connected to the Aven daemon, which serves the forwards."));
    const line = within(card).getByRole("button", { name: /^3000 →/ });
    expect(line.getAttribute("aria-disabled")).toBe("true");
    expect(line.textContent).toContain("unknown");
    fireEvent.click(line);
    expect(openExternal).not.toHaveBeenCalled();
    expect((within(card).getByRole("button", { name: "Actions for build-01:3000" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
