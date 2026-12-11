import { AvenClient, AvenError, ErrorCode, SessionState, type Transport } from "@aven/protocol";
import type { DaemonCommand, DaemonNotice } from "../shared/bridge";
import { connectDaemon, socketPath, type DaemonLink } from "./daemon";
import { countRunning, decideDaemon, type AvendBuild, type DaemonDecision } from "./daemonVersion";

/** Opens a short-lived connection of main's own to the host daemon. */
export async function withDaemonClient<T>(fn: (c: AvenClient) => Promise<T>): Promise<T> {
  const ws = connectDaemon(socketPath());
  ws.binaryType = "nodebuffer";
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const closers = new Set<(r: string) => void>();
  ws.on("close", () => closers.forEach((cb) => cb("closed")));
  ws.on("error", () => {}); // reported through close
  const transport: Transport = {
    send: (d) => ws.send(d),
    onMessage: (cb) => {
      const h = (d: Buffer) => cb(new Uint8Array(d));
      ws.on("message", h);
      return () => ws.off("message", h);
    },
    onClose: (cb) => (closers.add(cb), () => closers.delete(cb)),
  };
  const client = new AvenClient(transport);
  try {
    return await fn(client);
  } finally {
    client.close();
    ws.close();
  }
}

/** SIGTERM, wait up to 15 s for the exit, then SIGKILL. */
export async function stopProcess(pid: number, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) throw new Error(`refusing to stop pid ${pid}`);
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return; // already gone
  }
  for (let i = 0; i < 150 && alive(); i++) await sleep(100);
  if (!alive()) return;
  process.kill(pid, "SIGKILL");
  for (let i = 0; i < 30 && alive(); i++) await sleep(100);
  if (alive()) throw new Error(`avend (pid ${pid}) did not exit`);
}

export interface GuardDeps {
  link: Pick<DaemonLink, "restartDaemon">;
  /** The bundled avend's build, null when it cannot be read (then nothing is checked). */
  bundled: () => Promise<AvendBuild | null>;
  onNotice: (n: DaemonNotice) => void;
  /** Reads what the running daemon is and runs; default: a connection of main's own. */
  probe?: () => Promise<Probe>;
  /**
   * Asks the running daemon to replace itself with the bundled avend in
   * place (upgrade_daemon), keeping its terminals and agents. Unset: never
   * tried (the old daemon is left running until it is idle).
   */
  upgrade?: () => Promise<{ version: string }>;
  /** Default process.platform; Windows has no in-place upgrade. */
  platform?: NodeJS.Platform;
  stop?: (pid: number) => Promise<void>;
  log?: (msg: string) => void;
  /** How long the new daemon may take to connect after a restart before it counts as failed. */
  reconnectTimeoutMs?: number;
  /** Waits between probe attempts while a restart is checked; default setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** While waiting for an old daemon to go idle: how often its sessions are counted. Default 30 s. */
  pollMs?: number;
}

export interface Probe {
  build: AvendBuild;
  pid: number;
  sessions: { state: number; agentId: string }[];
  /** Set when this daemon took over from an older build in place (upgrade_daemon). */
  handoff?: { fromVersion: string; lost: string[] } | undefined;
}

const defaultProbe = () =>
  withDaemonClient(async (c): Promise<Probe> => {
    const info = await c.getInfo();
    const sessions = await c.listSessions({});
    const h = info.lastHandoff;
    return {
      build: { version: info.version, protocol: info.protocolVersion },
      pid: info.pid,
      sessions,
      handoff: h ? { fromVersion: h.fromVersion, lost: [...h.lost] } : undefined,
    };
  });

/** upgrade_daemon on main's own connection, with the bundled binary. */
export const upgradeWith = (binary: string) => () => withDaemonClient((c) => c.upgradeDaemon(binary));

/** How long the "upgraded" notice stays current, so a renderer that loads late still shows it. */
const UPGRADED_FOR_MS = 60_000;

/** Probe attempts after a restart: the new daemon may still be starting. */
const RESTART_PROBES = 5;

/**
 * avend is detached and outlives the app, so an updated app can meet the
 * old build. On every connect: same version, nothing; older and idle,
 * restart it; older with terminals or agents running, upgrade it in place
 * (upgrade_daemon: same process, nothing stops) and say so quietly
 * ("upgraded"). When that is not possible (Windows, a daemon that predates
 * the call) or failed, nothing is interrupted: the old daemon keeps
 * running ("waiting", shown in Settings → Updates only), its sessions are
 * counted every pollMs, and once none runs it is restarted to the bundled
 * build like an idle one. Only a daemon this app cannot talk to (protocol
 * mismatch) asks for a restart (DaemonNotice outdated, the banner).
 *
 * One check or restart runs at a time. A connect that arrives meanwhile
 * (the new daemon's, after a restart) is not dropped: the check runs again
 * once the current one ends, so "restarting" always resolves to none,
 * outdated or failed.
 */
export class DaemonGuard {
  private notice: DaemonNotice = { state: "none" };
  private pid = 0;
  private busy = false;
  /** A connect arrived while busy: check again when the current job ends. */
  private again = false;
  private build: Promise<AvendBuild | null> | null = null;
  /** Fails the restart when the new daemon does not connect in time. */
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  /** An in-place upgrade of this daemon (pid) was asked for; the reconnect tells how it went. */
  private upgrading: { pid: number; from: string } | null = null;
  /** The daemon (pid) whose in-place upgrade failed or is not possible, and why: wait for it to go idle instead. */
  private noUpgrade: { pid: number; error: string } | null = null;
  private clearUpgraded: ReturnType<typeof setTimeout> | null = null;
  /** Counts the old daemon's sessions while waiting for it to go idle. */
  private drain: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly d: GuardDeps) {}

  current(): DaemonNotice {
    return this.notice;
  }

  /** Call when the link (re)connects. */
  async onConnected(): Promise<void> {
    await this.exclusive(() => this.check());
  }

  handle(c: DaemonCommand): void {
    const s = this.notice.state;
    if (c.op === "restart" && (s === "outdated" || s === "waiting" || s === "failed")) {
      // Asked for: stops what runs in it.
      void this.exclusive(() => this.restart(false));
    }
  }

  /** Runs job unless another runs; then re-checks for every connect that arrived meanwhile. */
  private async exclusive(job: () => Promise<void>): Promise<void> {
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    try {
      await job();
      while (this.again) {
        this.again = false;
        await this.check();
      }
    } finally {
      this.busy = false;
    }
  }

  private async check(): Promise<void> {
    const restarting = this.notice.state === "restarting";
    try {
      const bundled = await (this.build ??= this.d.bundled());
      if (!bundled) return this.set({ state: "none" });
      const upgrading = this.upgrading;
      const p = await this.probe(restarting || upgrading ? RESTART_PROBES : 1);
      this.pid = p.pid;
      const decision = decideDaemon(bundled, p.build, countRunning(p.sessions, SessionState.RUNNING));
      this.d.log?.(`avend ${p.build.version} running, ${bundled.version} bundled: ${decision.action}`);
      if (upgrading) {
        this.upgrading = null;
        if (decision.action === "keep") return this.upgraded(p, upgrading);
        // Still the old build: the hand-off failed and the old daemon carried on.
        this.noUpgrade = { pid: p.pid, error: p.handoff?.lost.at(-1) ?? "the background service did not change" };
      }
      if (decision.action === "keep") return this.set(this.notice.state === "upgraded" ? this.notice : { state: "none" });
      // Restarted, and still not the bundled build: say so instead of restarting in a loop.
      if (restarting) return this.set({ state: "failed", message: `the background service is still ${p.build.version}` });
      if (decision.action === "restart") return await this.restart(true);
      if (await this.upgrade(p)) return;
      this.set(this.busyNotice(decision, p.pid));
    } catch (e) {
      const msg = (e as Error).message;
      this.d.log?.(`daemon version check: ${msg}`);
      if (restarting) this.set({ state: "failed", message: msg });
    }
  }

  /**
   * Asks the running daemon (with sessions) to upgrade in place. True when
   * it accepted: its connections drop and the reconnect's check reports.
   * False when not tried or refused; then it waits (or asks, protocol mismatch).
   */
  private async upgrade(p: Probe): Promise<boolean> {
    if (!this.d.upgrade || (this.d.platform ?? process.platform) === "win32") return false;
    if (this.noUpgrade?.pid === p.pid) return false;
    try {
      this.upgrading = { pid: p.pid, from: p.build.version };
      const r = await this.d.upgrade();
      this.d.log?.(`avend ${p.build.version} upgrading in place to ${r.version}`);
      return true;
    } catch (e) {
      this.upgrading = null;
      const old = e instanceof AvenError && e.code === ErrorCode.UNIMPLEMENTED;
      const error = old ? "" : (e as Error).message;
      this.d.log?.(`in-place upgrade of avend ${p.build.version}: ${old ? "not supported by that build" : error}`);
      this.noUpgrade = { pid: p.pid, error };
      return false;
    }
  }

  /** The reconnect after an in-place upgrade found the bundled build. */
  private upgraded(p: Probe, from: { pid: number; from: string }): void {
    // Same process, taken over from the old build: everything kept but what it names.
    const kept = p.pid === from.pid && p.handoff?.fromVersion === from.from;
    this.set({ state: "upgraded", version: p.build.version, kept, lost: kept ? (p.handoff?.lost ?? []) : [], at: Date.now() });
    if (this.clearUpgraded) clearTimeout(this.clearUpgraded);
    this.clearUpgraded = setTimeout(() => {
      this.clearUpgraded = null;
      if (this.notice.state === "upgraded") this.set({ state: "none" });
    }, UPGRADED_FOR_MS);
    this.clearUpgraded.unref?.();
  }

  private async probe(attempts: number) {
    const probe = this.d.probe ?? defaultProbe;
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let i = 1; ; i++) {
      try {
        return await probe();
      } catch (e) {
        if (i >= attempts) throw e;
        await sleep(500);
      }
    }
  }

  /** waiting (with the in-place upgrade's error, if any) or outdated. */
  private busyNotice(decision: Extract<DaemonDecision, { action: "wait" | "ask" }>, pid: number): DaemonNotice {
    if (decision.action === "ask") return decision.notice;
    const error = this.noUpgrade?.pid === pid ? this.noUpgrade.error : undefined;
    return error ? { ...decision.notice, upgradeError: error } : decision.notice;
  }

  /**
   * Stops the old daemon; the link then connects to a new one, whose
   * connect re-checks. ifIdle (the automatic restart): counts its sessions
   * once more after the link dropped, right before the stop, and keeps it
   * when one started since the check (this app, or another client).
   */
  private async restart(ifIdle: boolean): Promise<void> {
    const pid = this.pid;
    let kept = null as DaemonNotice | null;
    this.set({ state: "restarting" });
    try {
      await this.d.link.restartDaemon(async () => {
        if (ifIdle) {
          const bundled = await this.build;
          const p = await this.probe(1);
          const d = bundled ? decideDaemon(bundled, p.build, countRunning(p.sessions, SessionState.RUNNING)) : ({ action: "keep" } as const);
          if (d.action === "keep") kept = { state: "none" };
          else if (d.action !== "restart") kept = this.busyNotice(d, p.pid);
          if (kept) {
            this.d.log?.(`avend ${p.build.version} not restarted: a session started meanwhile`);
            return;
          }
        }
        await (this.d.stop ?? stopProcess)(pid);
      });
    } catch (e) {
      this.set({ state: "failed", message: (e as Error).message });
      return;
    }
    if (kept) return this.set(kept);
    if (this.notice.state !== "restarting") return;
    // The new daemon's connect may have come while this ran (queued in exclusive) or comes later.
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (this.notice.state === "restarting" && !this.busy) {
        this.set({ state: "failed", message: "the background service did not come back" });
      }
    }, this.d.reconnectTimeoutMs ?? 30_000);
    this.watchdog.unref?.();
  }

  private set(n: DaemonNotice): void {
    if (n.state !== "restarting" && this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
    if (n.state === "waiting" && !this.drain) {
      // A check runs only when none does; a connect meanwhile re-checks anyway.
      this.drain = setInterval(() => {
        if (!this.busy) void this.exclusive(() => this.check());
      }, this.d.pollMs ?? 30_000);
      this.drain.unref?.();
    } else if (n.state !== "waiting" && this.drain) {
      clearInterval(this.drain);
      this.drain = null;
    }
    // Every poll re-checks: tell the renderer only what changed.
    if (n.state === "waiting" && JSON.stringify(n) === JSON.stringify(this.notice)) return;
    this.notice = n;
    this.d.onNotice(n);
  }
}
