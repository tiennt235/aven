import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { app } from "electron";
import WebSocket from "ws";
import type { LinkStatus } from "../shared/bridge";

export function avenHome(): string {
  return process.env.AVEN_HOME ?? join(homedir(), ".aven");
}

export function socketPath(): string {
  return join(avenHome(), "run", "avend.sock");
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
  const child = spawn(bin, ["serve"], { detached: true, stdio: ["ignore", log, log] });
  child.unref();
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
    if (this.stopped) return;
    const sock = socketPath();
    mkdirSync(dirname(sock), { recursive: true });
    const ws = new WebSocket(`ws+unix://${sock}:/rpc`);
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
