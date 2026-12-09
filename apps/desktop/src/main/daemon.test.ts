import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { LinkStatus } from "../shared/bridge";

vi.mock("electron", () => ({ app: { isPackaged: false } }));
const { DaemonLink, socketPath } = await import("./daemon");

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 250 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(ok()).toBe(true);
};

// A stand-in avend: a WebSocket server on the unix socket DaemonLink dials.
describe.skipIf(process.platform === "win32")("DaemonLink", () => {
  let home: string;
  let http: Server;
  let conns: WebSocket[];
  let link: InstanceType<typeof DaemonLink>;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "aven-link-"));
    vi.stubEnv("AVEN_HOME", home);
    mkdirSync(join(home, "run"));
    conns = [];
    http = createServer();
    new WebSocketServer({ server: http }).on("connection", (ws) => conns.push(ws));
    await new Promise<void>((r) => http.listen(socketPath(), r));
  });

  afterEach(async () => {
    link?.stop();
    conns.forEach((c) => c.terminate());
    await new Promise((r) => http.close(r));
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("retryNow does nothing while connected, and reconnects at once after a drop", async () => {
    const statuses: LinkStatus["state"][] = [];
    link = new DaemonLink(() => {}, (s) => statuses.push(s.state));
    link.start();
    await until(() => statuses.at(-1) === "connected");
    link.retryNow();
    expect(conns).toHaveLength(1);
    expect(statuses.at(-1)).toBe("connected");

    conns[0]!.terminate();
    await until(() => statuses.at(-1) === "disconnected");
    link.retryNow();
    await until(() => conns.length === 2 && statuses.at(-1) === "connected");
  });

  it("restart closes the connection and opens a fresh one", async () => {
    const statuses: LinkStatus["state"][] = [];
    link = new DaemonLink(() => {}, (s) => statuses.push(s.state));
    link.start();
    await until(() => statuses.at(-1) === "connected");
    expect(conns).toHaveLength(1);

    link.restart();
    await until(() => conns.length === 2 && statuses.at(-1) === "connected");
    // The server saw the first connection end: avend cancels its streams then.
    await until(() => conns[0]!.readyState === conns[0]!.CLOSED);
    expect(statuses).toEqual(["connected", "connecting", "connected"]);

    // Frames go over the new connection only.
    const got: string[] = [];
    conns[1]!.on("message", (d) => got.push(String(d)));
    link.send(new TextEncoder().encode("hi"));
    await until(() => got.length === 1);
    // No stray reconnect from the old socket's close.
    await new Promise((r) => setTimeout(r, 300));
    expect(conns).toHaveLength(2);
  });

  it("restartDaemon does not reconnect until the old daemon is gone", async () => {
    const statuses: LinkStatus["state"][] = [];
    link = new DaemonLink(() => {}, (s) => statuses.push(s.state));
    link.start();
    await until(() => statuses.at(-1) === "connected");

    let release!: () => void;
    const done = link.restartDaemon(() => new Promise<void>((r) => (release = r)));
    // The old daemon is still exiting: no new connection to it meanwhile.
    await new Promise((r) => setTimeout(r, 300));
    expect(conns).toHaveLength(1);
    expect(statuses.at(-1)).toBe("connecting");
    release();
    await done;
    await until(() => conns.length === 2 && statuses.at(-1) === "connected");
  });
});
