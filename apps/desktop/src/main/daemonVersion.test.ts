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
  it("waits when terminals or agents run in the older daemon", () => {
    expect(decideDaemon(bundled, { version: "v0.3.0", protocol: 1 }, { terminals: 2, agents: 1 })).toEqual({
      action: "wait",
      notice: { state: "waiting", running: "v0.3.0", bundled: "v0.4.0", terminals: 2, agents: 1 },
    });
  });
  it("asks on a protocol mismatch (the restart is required)", () => {
    expect(decideDaemon(bundled, { version: "v0.3.0", protocol: 0 }, { terminals: 1, agents: 0 })).toEqual({
      action: "ask",
      notice: { state: "outdated", running: "v0.3.0", bundled: "v0.4.0", terminals: 1, agents: 0 },
    });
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

  it("waits while sessions run: no banner, nothing stopped", async () => {
    const { g, notices, restarts } = guard("v0.3.0", [{ state: RUNNING, agentId: "" }, { state: RUNNING, agentId: "a" }]);
    await g.onConnected();
    expect(g.current()).toEqual({ state: "waiting", running: "v0.3.0", bundled: "v0.4.0", terminals: 1, agents: 1 });
    await g.onConnected(); // a renderer reload reconnects: still waiting, told once
    expect(notices).toHaveLength(1);
    expect(restarts).toEqual([]);
  });

  it("waiting: Restart now stops the old pid anyway", async () => {
    const { g, stopped } = guard("v0.3.0", [{ state: RUNNING, agentId: "" }]);
    await g.onConnected();
    g.handle({ op: "restart" });
    await vi.waitFor(() => expect(stopped).toEqual([4242]));
  });

  it("protocol mismatch: the banner (outdated); Restart stops the old pid", async () => {
    const { g, stopped } = guard("v0.3.0", [{ state: RUNNING, agentId: "" }], 0);
    await g.onConnected();
    expect(g.current()).toEqual({ state: "outdated", running: "v0.3.0", bundled: "v0.4.0", terminals: 1, agents: 0 });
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
    expect(g.current().state).toBe("waiting");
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

  it("a daemon that predates upgrade_daemon: waiting, and no second try", async () => {
    const { g, calls } = setup({
      upgrade: async () => {
        throw new AvenError(ErrorCode.UNIMPLEMENTED, "unknown or unimplemented call");
      },
    });
    await g.onConnected();
    expect(g.current()).toEqual({ state: "waiting", running: "v0.3.0", bundled: "v0.4.0", terminals: 0, agents: 1 });
    await g.onConnected();
    expect(calls).toEqual(["upgrade"]);
  });

  it("a refused upgrade: waiting, with the reason (no banner)", async () => {
    const { g } = setup({
      upgrade: async () => {
        throw new AvenError(ErrorCode.FAILED_PRECONDITION, "cannot pause the terminals");
      },
    });
    await g.onConnected();
    expect(g.current()).toMatchObject({ state: "waiting", upgradeError: "cannot pause the terminals" });
  });

  it("accepted, but still the old build after (the exec failed): waiting, with the reason", async () => {
    const { g } = setup({ after: { ...old, handoff: { fromVersion: "v0.3.0", lost: ["the upgrade itself: exec failed"] } } });
    await g.onConnected();
    await vi.waitFor(() => expect(g.current()).toMatchObject({ state: "waiting", upgradeError: "the upgrade itself: exec failed" }));
  });

  it("Windows: no in-place upgrade, waiting", async () => {
    const { g, calls } = setup({ platform: "win32" });
    await g.onConnected();
    expect(g.current().state).toBe("waiting");
    expect(calls).toEqual([]);
  });

  it("an idle old daemon is still restarted, not upgraded", async () => {
    const { g, calls } = setup({ first: { ...old, sessions: [] } });
    await g.onConnected();
    expect(calls).toEqual(["restart"]);
  });
});

describe("DaemonGuard: waiting for an old daemon to go idle", () => {
  type Session = { state: number; agentId: string };
  const bundled = { version: "v0.4.0", protocol: 1 };

  /**
   * An old daemon (v0.3.0) that cannot upgrade in place, polled every few ms.
   * sessions is what it runs; startOnRestart: a session starts after the
   * check, right before the stop; after: the build the restart brings up.
   */
  function setup(opts: { sessions: Session[]; startOnRestart?: boolean; after?: string; upgradeError?: string }) {
    const notices: DaemonNotice[] = [];
    const stopped: number[] = [];
    const d = { sessions: opts.sessions, version: "v0.3.0", pid: 4242 };
    const g: DaemonGuard = new DaemonGuard({
      link: {
        restartDaemon: async (kill) => {
          if (opts.startOnRestart) d.sessions = [{ state: RUNNING, agentId: "" }];
          await kill();
          if (stopped.length) Object.assign(d, { version: opts.after ?? "v0.4.0", pid: 5000, sessions: [] });
          void g.onConnected();
        },
      },
      bundled: async () => bundled,
      onNotice: (n) => notices.push(n),
      probe: async () => ({ build: { version: d.version, protocol: 1 }, pid: d.pid, sessions: d.sessions }),
      stop: async (pid) => void stopped.push(pid),
      sleep: async () => {},
      platform: "linux",
      ...(opts.upgradeError !== undefined
        ? {
            upgrade: async () => {
              throw new AvenError(ErrorCode.FAILED_PRECONDITION, opts.upgradeError!);
            },
          }
        : {}),
      pollMs: 5,
      reconnectTimeoutMs: 1000,
    });
    return { g, d, notices, stopped };
  }

  it("outdated and busy: waiting, no banner", async () => {
    const { g, notices, stopped } = setup({ sessions: [{ state: RUNNING, agentId: "a1" }] });
    await g.onConnected();
    expect(g.current()).toEqual({ state: "waiting", running: "v0.3.0", bundled: "v0.4.0", terminals: 0, agents: 1 });
    expect(notices.some((n) => n.state === "outdated")).toBe(false);
    expect(stopped).toEqual([]);
  });

  it("the last session ends: restarted to the bundled build by itself", async () => {
    const { g, d, notices, stopped } = setup({ sessions: [{ state: RUNNING, agentId: "" }] });
    await g.onConnected();
    expect(g.current().state).toBe("waiting");
    d.sessions = [{ state: EXITED, agentId: "" }];
    await vi.waitFor(() => expect(g.current()).toEqual({ state: "none" }));
    expect(stopped).toEqual([4242]);
    expect(notices.map((n) => n.state)).toEqual(["waiting", "restarting", "none"]);
  });

  it("the restart brings back the old build: failed, and no more polling", async () => {
    const { g, d, notices, stopped } = setup({ sessions: [{ state: RUNNING, agentId: "" }], after: "v0.3.0" });
    await g.onConnected();
    d.sessions = [];
    await vi.waitFor(() => expect(g.current()).toEqual({ state: "failed", message: "the background service is still v0.3.0" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(stopped).toEqual([4242]);
    expect(notices.filter((n) => n.state === "restarting")).toHaveLength(1);
  });

  it("a session started right before the restart: not stopped, still waiting", async () => {
    const { g, d, stopped } = setup({ sessions: [{ state: RUNNING, agentId: "" }], startOnRestart: true });
    await g.onConnected();
    d.sessions = [];
    // The poll finds it idle; the count right before the stop finds the new session.
    await vi.waitFor(() => expect(g.current()).toMatchObject({ state: "waiting", terminals: 1 }));
    expect(stopped).toEqual([]);
  });

  it("an in-place upgrade that fails: waiting, with the error", async () => {
    const { g, notices } = setup({ sessions: [{ state: RUNNING, agentId: "" }], upgradeError: "cannot pause the terminals" });
    await g.onConnected();
    expect(g.current()).toEqual({
      state: "waiting",
      running: "v0.3.0",
      bundled: "v0.4.0",
      terminals: 1,
      agents: 0,
      upgradeError: "cannot pause the terminals",
    });
    expect(notices.some((n) => n.state === "outdated")).toBe(false);
  });
});
