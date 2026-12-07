// Runs the TS client against a real avend binary (built by `pnpm build:daemon`).
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AvenClient, type Transport } from "./client.js";

const win = process.platform === "win32";
const bin = join(import.meta.dirname, "../../../daemon/bin/host", win ? "avend.exe" : "avend");

// Unix socket, or on Windows a named pipe (avend serves either from --socket).
function open(endpoint: string): Promise<WebSocket> {
  return new Promise((res, rej) => {
    const ws = new WebSocket("ws://avend/rpc", { createConnection: () => connect(endpoint) });
    ws.once("open", () => res(ws));
    ws.once("error", rej);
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

describe.skipIf(!existsSync(bin))("avend integration", () => {
  let dir: string;
  let daemon: ChildProcess;
  let ws: WebSocket;
  let client: AvenClient;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "aven-"));
    const sock = win ? `\\\\.\\pipe\\aven-it-${randomBytes(6).toString("hex")}` : join(dir, "d.sock");
    // Keep the test daemon away from the user's ~/.aven data.
    daemon = spawn(bin, ["serve", "--socket", sock, "--db", join(dir, "a.db"), "--worktree-root", join(dir, "wt")], {
      stdio: "ignore",
      env: { ...process.env, AVEN_HOME: join(dir, "home") },
    });
    for (let i = 0; ; i++) {
      try {
        ws = await open(sock);
        break;
      } catch (err) {
        if (i >= 150) throw err;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    client = new AvenClient(wsTransport(ws));
  });

  afterAll(async () => {
    ws?.close();
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      // Windows keeps the store's files locked until the process is gone.
      const exited = new Promise((r) => daemon.once("exit", r));
      daemon.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("gets daemon info", async () => {
    const info = await client.getInfo();
    expect(info.protocolVersion).toBe(1);
    expect(info.pid).toBe(daemon.pid);
  });

  it("streams and cancels heartbeats", async () => {
    const seqs: bigint[] = [];
    const sub = client.watchHeartbeat(100, (hb) => {
      seqs.push(hb.seq);
      if (seqs.length === 3) sub.cancel();
    });
    await sub.done;
    expect(seqs).toEqual([1n, 2n, 3n]);
  });

  it("saves, previews and deletes an agent profile", async () => {
    const list = await client.listAgentProfiles();
    expect(list.profiles.map((p) => p.name)).toEqual(["ci-fixer", "reviewer"]);
    expect(list.errors).toEqual([]);

    const saved = await client.saveAgentProfile({ name: "gem", kind: "gemini", model: "pro", mcpServers: { fs: { command: "mcp-fs" } } });
    expect(saved.path).toBe(join(dir, "home", "profiles", "gem.yaml"));

    const pv = await client.previewAgentProfile("gem", "hello");
    expect(pv.argv).toEqual(["gemini", "--model", "pro", "-i", "hello"]);
    expect(pv.warnings).toHaveLength(1);
    expect(pv.warnings[0]).toContain("mcp_servers are ignored");

    await client.deleteAgentProfile("gem");
    await expect(client.previewAgentProfile("gem")).rejects.toThrow(/not found/);
  });
});
