import { AvenClient, SessionState, type Transport } from "@aven/protocol";
import type { DaemonCommand, DaemonNotice } from "../shared/bridge";
import { connectDaemon, socketPath, type DaemonLink } from "./daemon";
import { countRunning, decideDaemon, type AvendBuild } from "./daemonVersion";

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
  probe?: () => Promise<{ build: AvendBuild; pid: number; sessions: { state: number; agentId: string }[] }>;
  stop?: (pid: number) => Promise<void>;
  log?: (msg: string) => void;
}

const defaultProbe = () =>
  withDaemonClient(async (c) => {
    const info = await c.getInfo();
    const sessions = await c.listSessions({});
    return { build: { version: info.version, protocol: info.protocolVersion }, pid: info.pid, sessions };
  });

/**
 * avend is detached and outlives the app, so an updated app can meet the
 * old build. On every connect: same version, nothing; older and idle,
 * restart it; older with terminals or agents running, ask (DaemonNotice).
 */
export class DaemonGuard {
  private notice: DaemonNotice = { state: "none" };
  /** The daemon (pid) the user said Later to: not asked again while it runs. */
  private later: number | null = null;
  private pid = 0;
  private busy = false;
  private build: Promise<AvendBuild | null> | null = null;

  constructor(private readonly d: GuardDeps) {}

  current(): DaemonNotice {
    return this.notice;
  }

  /** Call when the link (re)connects. */
  async onConnected(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const bundled = await (this.build ??= this.d.bundled());
      if (!bundled) return;
      const p = await (this.d.probe ?? defaultProbe)();
      this.pid = p.pid;
      const decision = decideDaemon(bundled, p.build, countRunning(p.sessions, SessionState.RUNNING));
      this.d.log?.(`avend ${p.build.version} running, ${bundled.version} bundled: ${decision.action}`);
      if (decision.action === "keep") return this.set({ state: "none" });
      if (decision.action === "restart") return await this.restart();
      if (this.later === p.pid && !decision.notice.protocolMismatch) return this.set({ state: "none" });
      this.set(decision.notice);
    } catch (e) {
      this.d.log?.(`daemon version check: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  handle(c: DaemonCommand): void {
    if (c.op === "later") {
      if (this.notice.state === "outdated" && this.notice.protocolMismatch) return;
      this.later = this.pid;
      this.set({ state: "none" });
      return;
    }
    if (c.op === "restart" && (this.notice.state === "outdated" || this.notice.state === "failed")) void this.restart();
  }

  private async restart(): Promise<void> {
    const pid = this.pid;
    this.set({ state: "restarting" });
    try {
      // The reconnect after this runs onConnected again, which clears the notice.
      await this.d.link.restartDaemon(() => (this.d.stop ?? stopProcess)(pid));
    } catch (e) {
      this.set({ state: "failed", message: (e as Error).message });
    }
  }

  private set(n: DaemonNotice): void {
    this.notice = n;
    this.d.onNotice(n);
  }
}
