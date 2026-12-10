import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { PortForwardSchema, type PortForward } from "@aven/protocol";
import { useRef } from "react";
import type { Terminal } from "@xterm/xterm";
import { linkClickHint, middleTruncate, TerminalLinkMenu, useLinkMenu, type LinkClick } from "./TerminalLinkMenu.js";
import { TerminalEnvContext, type TerminalEnv } from "./terminalPaste.js";
import type { Store } from "./store.js";
import { forwardNotice, reachFromHost } from "./urls.js";

afterEach(() => vi.useRealTimers());

function menu(over: Partial<Parameters<typeof TerminalLinkMenu>[0]> = {}) {
  const props = {
    url: "https://example.com/docs",
    x: 100,
    y: 100,
    rowTop: 84,
    primary: "system" as const,
    onOpen: vi.fn(),
    onCopy: vi.fn(() => Promise.resolve()),
    onClose: vi.fn(),
    ...over,
  };
  render(<TerminalLinkMenu {...props} />);
  return props;
}

describe("terminal link menu", () => {
  it("shows the URL, Copy and both places to open it, focus on the item Cmd/Ctrl+click picks", () => {
    menu();
    expect(screen.getByRole("menu", { name: "Link" })).toBeTruthy();
    expect(screen.getByTitle("https://example.com/docs").textContent).toBe("https://example.com/docs");
    const items = screen.getAllByRole("menuitem").map((i) => i.getAttribute("aria-label") ?? i.textContent);
    expect(items).toEqual(["Copy link", `Open in browser${linkClickHint}`, "Open in Aven"]);
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /Open in browser/ }));
  });

  it("puts the Cmd/Ctrl+click hint on the item the setting picks", () => {
    menu({ primary: "aven" });
    expect(screen.getByRole("menuitem", { name: /Open in Aven/ }).textContent).toContain(linkClickHint);
    expect(screen.getByRole("menuitem", { name: /Open in browser/ }).textContent).not.toContain(linkClickHint);
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /Open in Aven/ }));
  });

  it("opens in the browser or in Aven", () => {
    const p = menu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Open in browser/ }));
    expect(p.onOpen).toHaveBeenLastCalledWith("system");
    fireEvent.click(screen.getByRole("menuitem", { name: /Open in Aven/ }));
    expect(p.onOpen).toHaveBeenLastCalledWith("aven");
  });

  it("copies and says Copied for a moment", async () => {
    vi.useFakeTimers();
    const p = menu();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
    });
    expect(p.onCopy).toHaveBeenCalledOnce();
    expect(screen.getByRole("menuitem", { name: "Copied" }).textContent).toBe("Copied");
    expect(screen.getByRole("status").textContent).toBe("Copied");
    act(() => void vi.advanceTimersByTime(2000));
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeTruthy();
  });

  it("says when the copy failed", async () => {
    menu({ onCopy: () => Promise.reject(new Error("denied")) });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
    });
    expect(screen.getByRole("status").textContent).toBe("Could not copy the link");
  });

  it("closes on Escape and on a click outside", () => {
    const p = menu();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(p.onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(document.body);
    expect(p.onClose).toHaveBeenCalledTimes(2);
  });

  it("moves between items with the arrow keys", () => {
    menu();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /Open in Aven/ }));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Copy link" }));
  });

  it("says a remote localhost link is forwarded", () => {
    menu({ url: "http://localhost:3000/app", forwardFrom: "devbox" });
    expect(screen.getByText("Opening forwards port 3000 from devbox")).toBeTruthy();
  });

  it("offers only the mail app for a mailto link", () => {
    menu({ url: "mailto:dev@example.com", primary: "aven" });
    expect(screen.queryByRole("menuitem", { name: /Open in Aven/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: /Open in mail app/ })).toBeTruthy();
  });

  it("truncates a long URL in the middle", () => {
    const long = "https://example.com/a/very/long/path/to/some/deep/page?with=query";
    const short = middleTruncate(long, 40);
    expect(short).toHaveLength(40);
    expect(short.startsWith("https://example.com/")).toBe(true);
    expect(short.endsWith("with=query")).toBe(true);
    expect(short).toContain("…");
    menu({ url: long });
    expect(screen.getByTitle(long).textContent).toBe(short);
  });
});

/** A host store that knows its forwards and records the calls. */
function fakeHost(forwards: PortForward[] = [], auto = false, take = (port: number) => port) {
  const calls: unknown[][] = [];
  const store = {
    getState: () => ({ autoForward: new Set(auto ? ["m1"] : []) }),
    forwardOf: (m: string, port: number) => forwards.find((f) => f.machineId === m && f.remotePort === port),
    startTemporaryForward: async (m: string, port: number, prefer: boolean) => {
      calls.push(["temporary", m, port, prefer]);
      const old = forwards.find((f) => f.machineId === m && f.remotePort === port);
      if (old) return old;
      const local = take(port);
      return create(PortForwardSchema, { id: "fwd_1", machineId: m, remotePort: port, localPort: local, localUrl: `http://127.0.0.1:${local}` });
    },
    startPortForward: async (m: string, port: number) => {
      calls.push(["saved", m, port]);
      return create(PortForwardSchema, { id: "fwd_2", machineId: m, remotePort: port, localPort: port, localUrl: `http://127.0.0.1:${port}` });
    },
  };
  return { store: store as unknown as Store, calls };
}

describe("opening a terminal's localhost link from a remote machine", () => {
  it("forwards to the same number when it is free", async () => {
    const h = fakeHost();
    const r = await reachFromHost("http://localhost:3000/app?x=1", "m1", h.store, true);
    expect(h.calls).toEqual([["temporary", "m1", 3000, true]]);
    expect(r).toEqual({ url: "http://127.0.0.1:3000/app?x=1", forward: { host: "localhost", remotePort: 3000, localPort: 3000, reused: false } });
    expect(forwardNotice(r.forward!, "devbox")).toBe("Forwarded localhost:3000 on devbox to localhost:3000 here");
  });

  it("says when the local port changed because the number is in use", async () => {
    const h = fakeHost([], false, (p) => p + 1);
    const r = await reachFromHost("http://localhost:3000/", "m1", h.store, true);
    expect(r.url).toBe("http://127.0.0.1:3001/");
    expect(forwardNotice(r.forward!, "devbox")).toBe("localhost:3000 on devbox → localhost:3001 here (3000 is in use)");
  });

  it("reuses the machine's existing forward of the port", async () => {
    const old = create(PortForwardSchema, { id: "fwd_old", machineId: "m1", remotePort: 3000, localPort: 52011, localUrl: "http://127.0.0.1:52011" });
    const h = fakeHost([old]);
    const r = await reachFromHost("http://127.0.0.1:3000/", "m1", h.store, true);
    expect(r.url).toBe("http://127.0.0.1:52011/");
    expect(r.forward?.reused).toBe(true);
    expect(forwardNotice(r.forward!, "devbox")).toBe("127.0.0.1:3000 on devbox → localhost:52011 here (already forwarded)");
    // Same number on an existing forward: nothing to say.
    expect(forwardNotice({ host: "localhost", remotePort: 3000, localPort: 3000, reused: true }, "devbox")).toBeNull();
  });

  it("uses a saved forward when auto-forward is on for the machine", async () => {
    const h = fakeHost([], true);
    await reachFromHost("http://localhost:3000/", "m1", h.store, true);
    expect(h.calls).toEqual([["saved", "m1", 3000]]);
  });

  it("opens host and non-local links as they are", async () => {
    const h = fakeHost();
    expect(await reachFromHost("http://localhost:3000/", "", h.store, true)).toEqual({ url: "http://localhost:3000/" });
    expect(await reachFromHost("https://example.com/", "m1", h.store, true)).toEqual({ url: "https://example.com/" });
    expect(h.calls).toEqual([]);
  });

  it("keeps agent-opened URLs on any free port", async () => {
    const h = fakeHost();
    await reachFromHost("http://localhost:3000/", "m1", h.store);
    expect(h.calls).toEqual([["temporary", "m1", 3000, false]]);
  });
});

describe("a click on a terminal link", () => {
  const range = { start: { x: 1, y: 1 }, end: { x: 20, y: 1 } };
  let click: (c: LinkClick) => void = () => {};
  function Harness({ machineId }: { machineId: string }) {
    const term = useRef<Terminal | null>(null);
    const links = useLinkMenu(term, "s1", machineId);
    click = (c) => act(() => links.activate.current(c));
    return <>{links.menu}</>;
  }
  const mount = (machineId = "") => {
    const env = { openLink: vi.fn(), copyText: vi.fn(() => Promise.resolve()), machineLabel: (id: string) => (id ? "devbox" : "laptop") };
    render(
      <TerminalEnvContext.Provider value={env as TerminalEnv}>
        <Harness machineId={machineId} />
      </TerminalEnvContext.Provider>,
    );
    return env;
  };
  const ev = (init: MouseEventInit = {}) => new MouseEvent("click", { clientX: 40, clientY: 40, ...init });

  it("opens the menu, whose items open through the app", () => {
    const env = mount("m1");
    click({ url: "http://localhost:3000/", event: ev(), range });
    expect(screen.getByText("Opening forwards port 3000 from devbox")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /Open in Aven/ }));
    expect(env.openLink).toHaveBeenCalledWith("http://localhost:3000/", "aven", { machineId: "m1", sessionId: "s1" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("copies through the app's clipboard", async () => {
    const env = mount();
    click({ url: "https://example.com/", event: ev(), range });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
    });
    expect(env.copyText).toHaveBeenCalledWith("https://example.com/");
  });

  it("skips the menu on Cmd/Ctrl+click and opens where the setting says", () => {
    const env = mount();
    click({ url: "https://example.com/", event: ev({ ctrlKey: true }), range });
    click({ url: "https://example.com/b", event: ev({ metaKey: true }), range });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(env.openLink.mock.calls.map((c) => c.slice(0, 2))).toEqual([
      ["https://example.com/", "default"],
      ["https://example.com/b", "default"],
    ]);
  });

  it("does nothing for a link that is not http, https or mailto (an OSC 8 file: link)", () => {
    const env = mount();
    click({ url: "file:///etc/passwd", event: ev(), range });
    click({ url: "file:///etc/passwd", event: ev({ ctrlKey: true }), range });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(env.openLink).not.toHaveBeenCalled();
  });

  it("says nothing about forwarding for a host terminal", () => {
    mount("");
    click({ url: "http://localhost:3000/", event: ev(), range });
    expect(screen.queryByText(/forwards port/)).toBeNull();
  });
});
