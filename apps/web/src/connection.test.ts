import { gzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionStatus } from "@aven/ui";
import { NOT_PAIRED, rpcURL, webConnection, type SocketLike } from "./connection";

class FakeSocket implements SocketLike {
  static all: FakeSocket[] = [];
  binaryType = "blob";
  sent: Uint8Array[] = [];
  closed = false;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(d: Uint8Array) {
    this.sent.push(d);
  }
  close() {
    this.closed = true;
    this.onclose?.({ code: 1000, reason: "" });
  }
  open() {
    this.onopen?.({});
  }
  drop(reason = "") {
    this.onclose?.({ code: 1006, reason });
  }
}

const last = () => FakeSocket.all[FakeSocket.all.length - 1]!;
const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  FakeSocket.all = [];
  vi.useRealTimers();
});

describe("webConnection", () => {
  it("builds the same-origin URL", () => {
    expect(rpcURL({ protocol: "http:", host: "100.64.1.2:7420" })).toBe("ws://100.64.1.2:7420/rpc");
    expect(rpcURL({ protocol: "https:", host: "aven.example" })).toBe("wss://aven.example/rpc");
  });

  it("connects, fails in-flight calls on drop, and reconnects with backoff", async () => {
    vi.useFakeTimers();
    const statuses: ConnectionStatus["state"][] = [];
    const conn = webConnection("ws://h/rpc", { createSocket: (u) => new FakeSocket(u), minDelayMs: 100, maxDelayMs: 400 });
    conn.subscribe((s) => statuses.push(s.state));
    expect(conn.current().state).toBe("connecting");
    expect(last().binaryType).toBe("arraybuffer");

    last().open();
    const s = conn.current();
    if (s.state !== "connected") throw new Error("not connected");
    const info = s.client.getInfo();
    expect(last().sent).toHaveLength(1);

    last().drop();
    await expect(info).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.current()).toMatchObject({ state: "disconnected", reason: "connection lost; reconnecting…" });

    // Failed attempts back off 100, 200, 400, 400 ms.
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.all).toHaveLength(2);
    last().drop();
    await vi.advanceTimersByTimeAsync(199);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(3);
    last().open();
    expect(conn.current().state).toBe("connected");
    expect(statuses).toEqual(["connected", "disconnected", "disconnected", "connected"]);
    conn.close();
  });

  it("stops retrying when the device is not paired", async () => {
    const conn = webConnection("ws://h/rpc", { createSocket: (u) => new FakeSocket(u), probe: async () => NOT_PAIRED, minDelayMs: 1 });
    last().drop();
    await flush();
    expect(conn.current()).toEqual({ state: "disconnected", reason: NOT_PAIRED });
    await new Promise((r) => setTimeout(r, 20));
    expect(FakeSocket.all).toHaveLength(1);
    conn.close();
  });

  it("Retry skips the backoff wait, and tries again after giving up", async () => {
    vi.useFakeTimers();
    const conn = webConnection("ws://h/rpc", { createSocket: (u) => new FakeSocket(u), minDelayMs: 10_000 });
    last().drop("gone");
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.current().state).toBe("disconnected");
    expect(FakeSocket.all).toHaveLength(1);
    conn.retry!();
    expect(FakeSocket.all).toHaveLength(2);
    last().open();
    expect(conn.current().state).toBe("connected");
    conn.close();

    let paired = false;
    const c2 = webConnection("ws://h/rpc", { createSocket: (u) => new FakeSocket(u), probe: async () => (paired ? null : NOT_PAIRED), minDelayMs: 1 });
    last().drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(c2.current()).toEqual({ state: "disconnected", reason: NOT_PAIRED });
    paired = true;
    const before = FakeSocket.all.length;
    c2.retry!();
    expect(FakeSocket.all.length).toBe(before + 1);
    expect(c2.current().state).toBe("connecting");
    c2.close();
  });

  it("delivers binary frames to the client", async () => {
    const conn = webConnection("ws://h/rpc", { createSocket: (u) => new FakeSocket(u) });
    last().open();
    const s = conn.current();
    if (s.state !== "connected") throw new Error("not connected");
    const info = s.client.getInfo();
    // Answer with ServerFrame{id: 1, end: true, get_info: {version: "x"}}.
    const frame = new Uint8Array([0x08, 0x01, 0x10, 0x01, 0x52, 0x03, 0x0a, 0x01, 0x78]);
    last().onmessage?.({ data: frame.buffer });
    await expect(info).resolves.toMatchObject({ version: "x" });
    // The same with id 2, gzipped (the aven.v1.gzip subprotocol).
    const again = s.client.getInfo();
    last().onmessage?.({ data: gzipSync(Uint8Array.of(0x08, 0x02, ...frame.slice(2))).slice().buffer });
    await expect(again).resolves.toMatchObject({ version: "x" });
    conn.close();
  });
});
