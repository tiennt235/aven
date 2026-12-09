import { describe, expect, it, vi } from "vitest";
import type { DaemonNotice } from "../shared/bridge";
import { DaemonGuard } from "./daemonGuard";
import { countRunning, decideDaemon, parseAvendVersion } from "./daemonVersion";

vi.mock("electron", () => ({ app: { isPackaged: true } }));

const RUNNING = 1;
const EXITED = 2;

describe("decideDaemon", () => {
  const bundled = { version: "v0.4.0", protocol: 1 };
  const idle = { terminals: 0, agents: 0 };
  it("keeps a daemon of the same version", () => {
    expect(decideDaemon(bundled, { version: "v0.4.0", protocol: 1 }, { terminals: 3, agents: 1 })).toEqual({ action: "keep" });
  });
  it("restarts an older idle daemon without asking", () => {
    expect(decideDaemon(bundled, { version: "v0.3.0", protocol: 1 }, idle)).toEqual({ action: "restart" });
  });
  it("asks when terminals or agents run in the older daemon", () => {
    expect(decideDaemon(bundled, { version: "v0.3.0", protocol: 1 }, { terminals: 2, agents: 1 })).toEqual({
      action: "ask",
      notice: { state: "outdated", running: "v0.3.0", bundled: "v0.4.0", terminals: 2, agents: 1, protocolMismatch: false },
    });
  });
  it("marks a protocol mismatch (the restart is required)", () => {
    const d = decideDaemon(bundled, { version: "v0.3.0", protocol: 0 }, { terminals: 1, agents: 0 });
    expect(d.action === "ask" && d.notice.protocolMismatch).toBe(true);
  });
});

describe("parseAvendVersion / countRunning", () => {
  it("reads `avend version`", () => {
    expect(parseAvendVersion("avend v0.4.0 (protocol 1, darwin/arm64)\n")).toEqual({ version: "v0.4.0", protocol: 1 });
    expect(parseAvendVersion("garbage")).toBeNull();
  });
  it("counts running sessions, agents apart", () => {
    const s = [
      { state: RUNNING, agentId: "" },
      { state: RUNNING, agentId: "a1" },
      { state: EXITED, agentId: "" },
      { state: RUNNING, agentId: "" },
    ];
    expect(countRunning(s, RUNNING)).toEqual({ terminals: 2, agents: 1 });
  });
});

describe("DaemonGuard", () => {
  function guard(version: string, sessions: { state: number; agentId: string }[], protocol = 1) {
    const notices: DaemonNotice[] = [];
    const stopped: number[] = [];
    const restarts: number[] = [];
    let probe = { build: { version, protocol }, pid: 4242, sessions };
    const g = new DaemonGuard({
      link: {
        restartDaemon: async (kill) => {
          restarts.push(1);
          await kill();
          probe = { build: { version: "v0.4.0", protocol: 1 }, pid: 5000, sessions: [] };
        },
      },
      bundled: async () => ({ version: "v0.4.0", protocol: 1 }),
      onNotice: (n) => notices.push(n),
      probe: async () => probe,
      stop: async (pid) => void stopped.push(pid),
    });
    return { g, notices, stopped, restarts };
  }

  it("restarts an idle old daemon, then clears the notice on reconnect", async () => {
    const { g, notices, stopped } = guard("v0.3.0", [{ state: EXITED, agentId: "" }]);
    await g.onConnected();
    expect(stopped).toEqual([4242]);
    await g.onConnected();
    expect(notices.map((n) => n.state)).toEqual(["restarting", "none"]);
  });

  it("asks while sessions run; Later hides it for that daemon", async () => {
    const { g, notices, restarts } = guard("v0.3.0", [{ state: RUNNING, agentId: "" }, { state: RUNNING, agentId: "a" }]);
    await g.onConnected();
    expect(g.current()).toMatchObject({ state: "outdated", terminals: 1, agents: 1 });
    g.handle({ op: "later" });
    expect(g.current()).toEqual({ state: "none" });
    await g.onConnected(); // a renderer reload reconnects: still Later
    expect(g.current()).toEqual({ state: "none" });
    expect(restarts).toEqual([]);
    expect(notices.at(-1)).toEqual({ state: "none" });
  });

  it("protocol mismatch: Later is refused, Restart stops the old pid", async () => {
    const { g, stopped } = guard("v0.3.0", [{ state: RUNNING, agentId: "" }], 0);
    await g.onConnected();
    g.handle({ op: "later" });
    expect(g.current()).toMatchObject({ state: "outdated", protocolMismatch: true });
    g.handle({ op: "restart" });
    await vi.waitFor(() => expect(stopped).toEqual([4242]));
  });

  it("does nothing when the versions match", async () => {
    const { g, notices } = guard("v0.4.0", [{ state: RUNNING, agentId: "" }]);
    await g.onConnected();
    expect(notices).toEqual([{ state: "none" }]);
  });
});
