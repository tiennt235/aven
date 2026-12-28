// Pairs with a real avend (built by `pnpm build:daemon`) over its remote
// access listener and connects the web client's Connection through ws.
// Remote access refuses loopback, so this binds a real interface address
// of this machine (skipped when there is none), with the opt-in for
// non-Tailscale addresses.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AvenClient, type Transport } from "@aven/protocol";
import { SUBPROTOCOLS, webConnection, type SocketLike } from "./connection";

const bin = join(import.meta.dirname, "../../../daemon/bin/host/avend");

function lanAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) return a.address;
    }
  }
  return undefined;
}

function freePort(host: string): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, host, () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => res(port));
    });
  });
}

function wsTransport(ws: WebSocket): Transport {
  return {
    send: (d) => ws.send(d),
    onMessage: (cb) => {
      const h = (d: Buffer) => cb(new Uint8Array(d));
      ws.on("message", h);
      return () => ws.off("message", h);
    },
    onClose: (cb) => {
      const h = () => cb("closed");
      ws.on("close", h);
      return () => ws.off("close", h);
    },
  };
}

const addr = lanAddress();

describe.skipIf(!existsSync(bin) || !addr)("remote access with a paired web client", () => {
  let dir: string;
  let daemon: ChildProcess;
  let local: WebSocket;
  let host: AvenClient;
  let origin: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "avw-"));
    const web = join(dir, "web");
    mkdirSync(web);
    writeFileSync(join(web, "index.html"), "<!doctype html><title>Aven test</title>");
    const sock = join(dir, "d.sock");
    daemon = spawn(bin, ["serve", "--socket", sock, "--db", join(dir, "avend.db"), "--web-dir", web, "--worktree-root", join(dir, "wt")], {
      stdio: "ignore",
      env: { ...process.env, AVEN_HOME: dir, AVEN_SKIP_SHELL_PATH: "1" },
    });
    for (let i = 0; i < 250 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 20));
    local = new WebSocket(`ws+unix://${sock}:/rpc`);
    await new Promise((res, rej) => (local.once("open", res), local.once("error", rej)));
    host = new AvenClient(wsTransport(local));

    const ra = await host.setRemoteAccess({ enabled: true, bindAddress: addr!, port: await freePort(addr!), allowNonTailscale: true });
    expect(ra.error).toBe("");
    origin = ra.urls[0]!.replace(/\/$/, "");
  }, 30_000);

  afterAll(() => {
    local?.close();
    daemon?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves the web client and refuses unpaired sockets", async () => {
    const page = await fetch(origin + "/pair");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Aven test");
    expect((await fetch(origin + "/rpc")).status).toBe(401);
  });

  it("pairs with the link's secret and connects with the cookie", async () => {
    const pairing = await host.createPairing("ci");
    expect(pairing.url.startsWith(origin + "/pair#")).toBe(true);
    const secret = pairing.url.slice(pairing.url.indexOf("#") + 1);
    const resp = await fetch(origin + "/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ secret, name: "vitest" }),
    });
    expect(resp.status).toBe(200);
    const cookie = resp.headers.getSetCookie().find((c) => c.startsWith("aven_device="));
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);

    // The browser would send the cookie and its Origin itself.
    const headers = { Cookie: cookie!.split(";")[0]!, Origin: origin };
    let socket: WebSocket | undefined;
    let gzipped = false;
    const conn = webConnection(origin.replace(/^http/, "ws") + "/rpc", {
      createSocket: (u) => {
        socket = new WebSocket(u, SUBPROTOCOLS, { headers });
        // An ArrayBuffer: webConnection sets binaryType.
        socket.on("message", (d: ArrayBuffer) => {
          const b = new Uint8Array(d);
          gzipped ||= b[0] === 0x1f && b[1] === 0x8b;
        });
        return socket as unknown as SocketLike;
      },
    });
    try {
      const client = await new Promise<AvenClient>((res, rej) => {
        const check = () => {
          const s = conn.current();
          if (s.state === "connected") res(s.client);
        };
        conn.subscribe(check);
        check();
        setTimeout(() => rej(new Error(`not connected: ${JSON.stringify(conn.current())}`)), 20_000);
      });
      const info = await client.getInfo();
      expect(info.pid).toBe(daemon.pid);
      // Large answers come gzipped, and the client reads them.
      expect(socket?.protocol).toBe("aven.v1.gzip");
      const long = "x/".repeat(1500) + "x";
      await expect(client.addProject({ path: `/nope/${long}` })).rejects.toThrow(long);
      expect(gzipped).toBe(true);
      await expect(client.createPairing()).rejects.toThrow("local only");

      const devices = await host.listDevices();
      expect(devices.map((d) => d.name)).toContain("vitest");
    } finally {
      conn.close();
    }

    // The secret was single use.
    const again = await fetch(origin + "/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ secret, name: "again" }),
    });
    expect(again.status).toBe(401);
  }, 30_000);
});
