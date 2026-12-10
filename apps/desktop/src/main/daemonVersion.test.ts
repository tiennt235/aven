import { describe, expect, it, vi } from "vitest";
import type { DaemonNotice } from "../shared/bridge";
import { AvenError, ErrorCode } from "@aven/protocol";
import { DaemonGuard, type Probe } from "./daemonGuard";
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

describe("DaemonGuard: restarting always resolves", () => {
  type Probe = { build: { version: string; protocol: number }; pid: number; sessions: { state: number; agentId: string }[] };
  const fresh: Probe = { build: { version: "v0.4.0", protocol: 1 }, pid: 5000, sessions: [] };

  /** restartDaemon like the real link: the new daemon's connect fires (via reconnect) while it runs or after. */
  function setup(first: Probe, opts: { reconnect?: "during" | "after" | "never"; kill?: () => Promise<void>; after?: Probe; probeFails?: number } = {}) {
    const notices: DaemonNotice[] = [];
    let probe = first;
    let fails = 0;
    const g: DaemonGuard = new DaemonGuard({
      link: {
        restartDaemon: async (kill) => {
          await kill();
          probe = opts.after ?? fresh;
          fails = opts.probeFails ?? 0;
          if ((opts.reconnect ?? "during") === "during") void g.onConnected();
          else if (opts.reconnect === "after") setTimeout(() => void g.onConnected(), 0);
        },
      },
      bundled: async () => ({ version: "v0.4.0", protocol: 1 }),
      onNotice: (n) => notices.push(n),
      probe: async () => {
        if (fails > 0) {
          fails--;
          throw new Error("connect ECONNREFUSED");
        }
        return probe;
      },
      stop: opts.kill ?? (async () => {}),
      sleep: async () => {},
      reconnectTimeoutMs: 20,
    });
    return { g, notices };
  }
  const idleOld: Probe = { build: { version: "v0.3.0", protocol: 1 }, pid: 4242, sessions: [] };
  const busyOld: Probe = { build: { version: "v0.3.0", protocol: 1 }, pid: 4242, sessions: [{ state: RUNNING, agentId: "" }] };

  it("automatic restart: a reconnect during the restart clears the notice", async () => {
    const { g, notices } = setup(idleOld);
    await g.onConnected();
    expect(notices.map((n) => n.state)).toEqual(["restarting", "none"]);
    expect(g.current()).toEqual({ state: "none" });
  });

  it("Restart it now: a reconnect during the restart clears the notice", async () => {
    const { g } = setup(busyOld);
    await g.onConnected();
    expect(g.current().state).toBe("outdated");
    g.handle({ op: "restart" });
    await vi.waitFor(() => expect(g.current()).toEqual({ state: "none" }));
  });

  it("a reconnect after the restart clears the notice", async () => {
    const { g } = setup(idleOld, { reconnect: "after" });
    await g.onConnected();
    await vi.waitFor(() => expect(g.current()).toEqual({ state: "none" }));
  });

  it("a failing stop sets failed; Try again then works", async () => {
    let n = 0;
    const { g } = setup(busyOld, {
      kill: async () => {
        if (n++ === 0) throw new Error("avend (pid 4242) did not exit");
      },
    });
    await g.onConnected();
    g.handle({ op: "restart" });
    await vi.waitFor(() => expect(g.current()).toEqual({ state: "failed", message: "avend (pid 4242) did not exit" }));
    g.handle({ op: "restart" });
    await vi.waitFor(() => expect(g.current()).toEqual({ state: "none" }));
  });

  it("the new daemon starting slowly is probed again, not left at restarting", async () => {
    const { g } = setup(idleOld, { probeFails: 2 });
    await g.onConnected();
    expect(g.current()).toEqual({ state: "none" });
  });

  it("the new daemon never answering sets failed", async () => {
    const { g } = setup(idleOld, { probeFails: 99 });
    await g.onConnected();
    expect(g.current()).toEqual({ state: "failed", message: "connect ECONNREFUSED" });
  });

  it("no reconnect after the restart: failed after the timeout", async () => {
    const { g } = setup(idleOld, { reconnect: "never" });
    await g.onConnected();
    expect(g.current().state).toBe("restarting");
    await vi.waitFor(() => expect(g.current()).toEqual({ state: "failed", message: "the background service did not come back" }));
  });

  it("still the old build after the restart: failed, no restart loop", async () => {
    const { g, notices } = setup(idleOld, { after: { ...idleOld, pid: 4300 } });
    await g.onConnected();
    expect(g.current()).toEqual({ state: "failed", message: "the background service is still v0.3.0" });
    expect(notices.filter((n) => n.state === "restarting")).toHaveLength(1);
  });

  it("a second reconnect later still checks", async () => {
    const { g, notices } = setup(idleOld);
    await g.onConnected();
    await g.onConnected();
    expect(notices.map((n) => n.state)).toEqual(["restarting", "none", "none"]);
  });
});

describe("DaemonGuard: in-place upgrade", () => {
  const old: Probe = { build: { version: "v0.3.0", protocol: 1 }, pid: 4242, sessions: [{ state: RUNNING, agentId: "a1" }] };

  /** upgrade: what upgrade_daemon does; after: what the reconnect then finds. */
  function setup(opts: { first?: Probe; upgrade?: () => Promise<{ version: string }>; after?: Probe; platform?: NodeJS.Platform } = {}) {
    const notices: DaemonNotice[] = [];
    const calls: string[] = [];
    let probe = opts.first ?? old;
    const g: DaemonGuard = new DaemonGuard({
      link: { restartDaemon: async () => void calls.push("restart") },
      bundled: async () => ({ version: "v0.4.0", protocol: 1 }),
      onNotice: (n) => notices.push(n),
      probe: async () => probe,
      stop: async () => void calls.push("stop"),
      sleep: async () => {},
      platform: opts.platform ?? "linux",
      upgrade: async () => {
        calls.push("upgrade");
        const r = await (opts.upgrade ?? (async () => ({ version: "v0.4.0" })))();
        probe = opts.after ?? { build: { version: "v0.4.0", protocol: 1 }, pid: 4242, sessions: old.sessions, handoff: { fromVersion: "v0.3.0", lost: [] } };
        // The link drops and reconnects once the daemon answered.
        setTimeout(() => void g.onConnected(), 0);
        return r;
      },
    });
    return { g, notices, calls };
  }

  it("upgrades a busy old daemon in place: no banner, a quiet notice", async () => {
    const { g, notices, calls } = setup();
    await g.onConnected();
    await vi.waitFor(() => expect(g.current().state).toBe("upgraded"));
    expect(g.current()).toMatchObject({ state: "upgraded", version: "v0.4.0", kept: true, lost: [] });
    expect(calls).toEqual(["upgrade"]);
    expect(notices.some((n) => n.state === "outdated")).toBe(false);
    await g.onConnected(); // later connects keep it until it expires
    expect(g.current().state).toBe("upgraded");
  });

  it("names what the hand-off could not keep", async () => {
    const after: Probe = { build: { version: "v0.4.0", protocol: 1 }, pid: 4242, sessions: [], handoff: { fromVersion: "v0.3.0", lost: ["agent x"] } };
    const { g } = setup({ after });
    await g.onConnected();
    await vi.waitFor(() => expect(g.current()).toMatchObject({ state: "upgraded", kept: true, lost: ["agent x"] }));
  });

  it("a daemon that came back as a fresh process: upgraded, not kept", async () => {
    const { g } = setup({ after: { build: { version: "v0.4.0", protocol: 1 }, pid: 5000, sessions: [] } });
    await g.onConnected();
    await vi.waitFor(() => expect(g.current()).toMatchObject({ state: "upgraded", kept: false }));
  });

  it("a daemon that predates upgrade_daemon: the banner, and no second try", async () => {
    const { g, calls } = setup({
      upgrade: async () => {
        throw new AvenError(ErrorCode.UNIMPLEMENTED, "unknown or unimplemented call");
      },
    });
    await g.onConnected();
    expect(g.current()).toEqual({ state: "outdated", running: "v0.3.0", bundled: "v0.4.0", terminals: 0, agents: 1, protocolMismatch: false });
    await g.onConnected();
    expect(calls).toEqual(["upgrade"]);
  });

  it("a refused upgrade: the banner, with the reason", async () => {
    const { g } = setup({
      upgrade: async () => {
        throw new AvenError(ErrorCode.FAILED_PRECONDITION, "cannot pause the terminals");
      },
    });
    await g.onConnected();
    expect(g.current()).toMatchObject({ state: "outdated", upgradeError: "cannot pause the terminals" });
  });

  it("accepted, but still the old build after (the exec failed): the banner", async () => {
    const { g } = setup({ after: { ...old, handoff: { fromVersion: "v0.3.0", lost: ["the upgrade itself: exec failed"] } } });
    await g.onConnected();
    await vi.waitFor(() => expect(g.current()).toMatchObject({ state: "outdated", upgradeError: "the upgrade itself: exec failed" }));
  });

  it("Windows: no in-place upgrade, the banner as before", async () => {
    const { g, calls } = setup({ platform: "win32" });
    await g.onConnected();
    expect(g.current().state).toBe("outdated");
    expect(calls).toEqual([]);
  });

  it("an idle old daemon is still restarted, not upgraded", async () => {
    const { g, calls } = setup({ first: { ...old, sessions: [] } });
    await g.onConnected();
    expect(calls).toEqual(["restart"]);
  });
});
