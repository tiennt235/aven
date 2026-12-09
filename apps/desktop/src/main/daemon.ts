import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { connect } from "node:net";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { app } from "electron";
import WebSocket from "ws";
import type { LinkStatus } from "../shared/bridge";

export function avenHome(): string {
  return process.env.AVEN_HOME ?? join(homedir(), ".aven");
}

/**
 * The daemon's local endpoint: a unix socket, or on Windows the named pipe
 * avend picks by default (daemon/internal/paths.PipeName; keep in step).
 */
export function socketPath(): string {
  if (process.platform === "win32") return pipeName();
  return join(avenHome(), "run", "avend.sock");
}

/** `\\.\pipe\avend-<user>`, plus "-<8 hex of sha256(AVEN_HOME)>" when AVEN_HOME is set. */
export function pipeName(env: NodeJS.ProcessEnv = process.env): string {
  let user = env.USERNAME || userInfo().username;
  user = user.slice(Math.max(user.lastIndexOf("\\"), user.lastIndexOf("/")) + 1);
  let name = `\\\\.\\pipe\\avend-${user.replace(/[^A-Za-z0-9._-]/g, "_")}`;
  if (env.AVEN_HOME) name += "-" + createHash("sha256").update(env.AVEN_HOME).digest("hex").slice(0, 8);
  return name;
}

/** Opens a WebSocket to the daemon over its unix socket or named pipe. */
export function connectDaemon(endpoint: string): WebSocket {
  return new WebSocket("ws://avend/rpc", { createConnection: () => connect(endpoint) });
}

/** Bundled daemon in a packaged app, the repo build in development. */
export function daemonBinary(): string {
  if (process.env.AVEN_DAEMON_BIN) return process.env.AVEN_DAEMON_BIN;
  const exe = process.platform === "win32" ? "avend.exe" : "avend";
  if (app.isPackaged) return join(process.resourcesPath, "bin", "host", exe);
  // Dev: this file is bundled to apps/desktop/out/main/index.js.
  return join(import.meta.dirname, "..", "..", "..", "..", "daemon", "bin", "host", exe);
}

function startDaemon(): void {
  const bin = daemonBinary();
  if (!existsSync(bin)) throw new Error(`avend not found at ${bin} (run: pnpm build:daemon)`);
  const logDir = join(avenHome(), "logs");
  mkdirSync(logDir, { recursive: true });
  const log = openSync(join(logDir, "avend.log"), "a");
  // Detached: the daemon outlives the app so terminals and agents keep running.
  // Only stdin/stdout/stderr are passed; avend serve also closes any other
  // descriptor Chromium leaves inheritable (e.g. --remote-debugging-port).
  try {
    const child = spawn(bin, ["serve"], { detached: true, stdio: ["ignore", log, log] });
    child.unref();
  } finally {
    closeSync(log); // the child has its own copy
  }
}

/**
 * Keeps one WebSocket to the host daemon open, starting the daemon when no
 * one is listening, and reconnecting with backoff when the link drops.
 */
export class DaemonLink {
  private ws: WebSocket | null = null;
  private status: LinkStatus = { state: "connecting" };
  private spawned = false;
  private retryMs = 200;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Set while restartDaemon waits for the old daemon to exit: no reconnects. */
  private holding = false;

  constructor(
    private readonly onFrame: (data: Uint8Array) => void,
    private readonly onStatus: (s: LinkStatus) => void,
  ) {}

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
  }

  /**
   * Drops the connection and opens a new one at once. The renderer calls
   * this on reload: its new AvenClient numbers calls from 1 again, so the
   * old renderer's streams must end first, and avend ends a connection's
   * streams when it closes. The renderer sees connecting, then connected,
   * and lists everything again.
   */
  restart(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const old = this.ws;
    // Detach first so the old socket's close handler does not schedule a retry.
    this.ws = null;
    old?.terminate();
    this.retryMs = 200;
    this.setStatus({ state: "connecting" });
    this.connect();
  }

  /**
   * Replaces the running daemon: drops the connection, runs kill (which
   * stops the old process and waits for it to exit) without reconnecting
   * meanwhile, then connects again, starting the bundled avend.
   */
  async restartDaemon(kill: () => Promise<void>): Promise<void> {
    if (this.stopped) return;
    this.holding = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const old = this.ws;
    this.ws = null;
    old?.terminate();
    this.setStatus({ state: "connecting" });
    try {
      await kill();
    } finally {
      this.holding = false;
      this.spawned = false;
      this.retryMs = 200;
      this.connect();
    }
  }

  /**
   * Retry: connect now instead of after the backoff, and allow starting
   * the daemon again. Nothing while connected or while a connect is open.
   */
  retryNow(): void {
    if (this.stopped || this.holding || this.ws || this.status.state === "connected") return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.spawned = false;
    this.retryMs = 200;
    this.setStatus({ state: "connecting" });
    this.connect();
  }

  current(): LinkStatus {
    return this.status;
  }

  send(data: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
  }

  private setStatus(s: LinkStatus): void {
    this.status = s;
    this.onStatus(s);
  }

  private connect(): void {
    if (this.stopped || this.holding) return;
    const sock = socketPath();
    if (process.platform !== "win32") mkdirSync(dirname(sock), { recursive: true });
    const ws = connectDaemon(sock);
    ws.binaryType = "nodebuffer";
    this.ws = ws;
    let opened = false;

    ws.on("open", () => {
      opened = true;
      this.retryMs = 200;
      this.setStatus({ state: "connected" });
    });
    ws.on("message", (data: Buffer) => this.onFrame(new Uint8Array(data)));
    ws.on("error", (err: NodeJS.ErrnoException) => {
      if (!opened && (err.code === "ENOENT" || err.code === "ECONNREFUSED") && !this.spawned) {
        this.spawned = true;
        try {
          startDaemon();
        } catch (e) {
          this.setStatus({ state: "disconnected", reason: (e as Error).message });
        }
      }
    });
    ws.on("close", () => {
      if (this.ws !== ws || this.stopped) return;
      this.ws = null;
      if (opened || this.status.state !== "disconnected") {
        this.setStatus(opened ? { state: "disconnected", reason: "daemon connection lost" } : { state: "connecting" });
      }
      // If the daemon died while we were connected, allow one more spawn.
      if (opened) this.spawned = false;
      this.timer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 5000);
    });
  }
}
