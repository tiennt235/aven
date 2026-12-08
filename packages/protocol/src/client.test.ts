import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { AvenClient, AvenError, type Transport } from "./client.js";
import {
  ClientFrameSchema,
  ErrorCode,
  ServerFrameSchema,
  type ClientFrame,
} from "./gen/aven/v1/daemon_pb.js";

type Reply = MessageInitShape<typeof ServerFrameSchema>;

/** In-memory transport; `daemon` decides what to answer for each frame. */
function fakeTransport(daemon: (f: ClientFrame, reply: (f: Reply) => void) => void) {
  const msgs = new Set<(d: Uint8Array) => void>();
  const closes = new Set<(r: string) => void>();
  const reply = (f: Reply) => {
    const bytes = toBinary(ServerFrameSchema, create(ServerFrameSchema, f));
    queueMicrotask(() => msgs.forEach((cb) => cb(bytes)));
  };
  const t: Transport & { drop(reason: string): void } = {
    send: (d) => daemon(fromBinary(ClientFrameSchema, d), reply),
    onMessage: (cb) => (msgs.add(cb), () => msgs.delete(cb)),
    onClose: (cb) => (closes.add(cb), () => closes.delete(cb)),
    drop: (r) => closes.forEach((cb) => cb(r)),
  };
  return t;
}

describe("AvenClient", () => {
  it("resolves unary calls", async () => {
    const t = fakeTransport((f, reply) =>
      reply({ id: f.id, end: true, body: { case: "getInfo", value: { version: "v-test" } } }),
    );
    const c = new AvenClient(t);
    await expect(c.getInfo()).resolves.toMatchObject({ version: "v-test" });
  });

  it("maps error frames to AvenError", async () => {
    const t = fakeTransport((f, reply) =>
      reply({ id: f.id, end: true, body: { case: "error", value: { code: ErrorCode.NOT_FOUND, message: "nope" } } }),
    );
    const err = await new AvenClient(t).getInfo().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AvenError);
    expect((err as AvenError).code).toBe(ErrorCode.NOT_FOUND);
  });

  it("streams until cancelled", async () => {
    let streamId = 0n;
    const t = fakeTransport((f, reply) => {
      if (f.call.case === "watchHeartbeat") {
        streamId = f.id;
        for (const seq of [1n, 2n]) {
          reply({ id: f.id, body: { case: "heartbeat", value: { seq } } });
        }
      }
      if (f.call.case === "cancel" && f.call.value.targetId === streamId) {
        reply({ id: streamId, end: true });
      }
    });
    const seen: bigint[] = [];
    const sub = new AvenClient(t).watchHeartbeat(100, (hb) => {
      seen.push(hb.seq);
      if (hb.seq === 2n) sub.cancel();
    });
    await sub.done;
    expect(seen).toEqual([1n, 2n]);
  });

  it("rejects in-flight calls when the transport closes", async () => {
    const t = fakeTransport(() => {});
    const c = new AvenClient(t);
    const p = c.getInfo();
    t.drop("socket closed");
    await expect(p).rejects.toMatchObject({ code: "closed" });
    await expect(c.getInfo()).rejects.toMatchObject({ code: "closed" });
  });
});

describe("forMachine", () => {
  it("tags frames with the machine and shares ids", async () => {
    const seen: Array<{ id: bigint; machine: string }> = [];
    const t = fakeTransport((f, reply) => {
      seen.push({ id: f.id, machine: f.machine });
      reply({ id: f.id, end: true, body: { case: "getInfo", value: { hostname: f.machine || "host" } } });
    });
    const host = new AvenClient(t);
    const remote = host.forMachine("mch_1");
    await expect(host.getInfo()).resolves.toMatchObject({ hostname: "host" });
    await expect(remote.getInfo()).resolves.toMatchObject({ hostname: "mch_1" });
    expect(seen.map((s) => s.machine)).toEqual(["", "mch_1"]);
    expect(new Set(seen.map((s) => s.id)).size).toBe(2);
  });
});
