import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import {
  ClientFrameSchema,
  ErrorCode,
  ServerFrameSchema,
  type GetInfoResponse,
  type Heartbeat,
  type ServerFrame,
} from "./gen/aven/v1/daemon_pb.js";

/** Carries binary frames between a client and one daemon. */
export interface Transport {
  send(data: Uint8Array): void;
  /** Returns an unsubscribe function. */
  onMessage(cb: (data: Uint8Array) => void): () => void;
  /** Fires once when the transport can no longer carry frames. */
  onClose(cb: (reason: string) => void): () => void;
}

/** The daemon answered with an Error frame, or the connection dropped. */
export class AvenError extends Error {
  constructor(
    readonly code: ErrorCode | "closed",
    message: string,
  ) {
    super(message);
    this.name = "AvenError";
  }
}

type Call = NonNullable<MessageInitShape<typeof ClientFrameSchema>["call"]>;
type Body = ServerFrame["body"];
type Bodies = { [K in NonNullable<Body["case"]>]: Extract<Body, { case: K }>["value"] };

interface Pending {
  onFrame(f: ServerFrame): void;
  onClose(err: AvenError): void;
}

export interface Subscription {
  cancel(): void;
  /** Resolves when the stream ends normally or is cancelled; rejects on error. */
  done: Promise<void>;
}

export class AvenClient {
  private nextId = 1n;
  private pending = new Map<bigint, Pending>();
  private closed: AvenError | null = null;
  private unsubs: Array<() => void>;

  constructor(private readonly transport: Transport) {
    this.unsubs = [
      transport.onMessage((data) => this.handle(data)),
      transport.onClose((reason) => this.shutdown(reason)),
    ];
  }

  getInfo(): Promise<GetInfoResponse> {
    return this.unary({ case: "getInfo", value: {} }, "getInfo");
  }

  watchHeartbeat(intervalMs: number, onBeat: (hb: Heartbeat) => void): Subscription {
    return this.stream({ case: "watchHeartbeat", value: { intervalMs } }, "heartbeat", onBeat);
  }

  /** Rejects all in-flight calls and detaches from the transport. */
  close(reason = "client closed"): void {
    this.shutdown(reason);
  }

  private unary<C extends keyof Bodies>(call: Call, expect: C): Promise<Bodies[C]> {
    return new Promise((resolve, reject) => {
      this.start(call, {
        onFrame: (f) => {
          if (f.body.case === "error") return reject(toError(f));
          if (f.body.case !== expect) {
            return reject(new AvenError(ErrorCode.INTERNAL, `expected ${expect}, got ${f.body.case}`));
          }
          resolve(f.body.value as Bodies[C]);
        },
        onClose: reject,
      }, reject);
    });
  }

  private stream<C extends keyof Bodies>(
    call: Call,
    expect: C,
    onItem: (v: Bodies[C]) => void,
  ): Subscription {
    let id: bigint | null = null;
    let finished = false;
    const done = new Promise<void>((resolve, reject) => {
      id = this.start(call, {
        onFrame: (f) => {
          if (f.body.case === "error") {
            finished = true;
            return reject(toError(f));
          }
          if (f.body.case === expect) onItem(f.body.value as Bodies[C]);
          if (f.end) {
            finished = true;
            resolve();
          }
        },
        onClose: (err) => {
          finished = true;
          reject(err);
        },
      }, reject);
    });
    return {
      done,
      cancel: () => {
        if (id === null || finished || this.closed) return;
        this.sendFrame({ case: "cancel", value: { targetId: id } }, this.allocId());
      },
    };
  }

  /** Registers p under a fresh id and sends the call. Returns the id. */
  private start(call: Call, p: Pending, reject: (e: AvenError) => void): bigint | null {
    if (this.closed) {
      reject(this.closed);
      return null;
    }
    const id = this.allocId();
    this.pending.set(id, p);
    this.sendFrame(call, id);
    return id;
  }

  private allocId(): bigint {
    return this.nextId++;
  }

  private sendFrame(call: Call, id: bigint): void {
    this.transport.send(toBinary(ClientFrameSchema, create(ClientFrameSchema, { id, call })));
  }

  private handle(data: Uint8Array): void {
    let f: ServerFrame;
    try {
      f = fromBinary(ServerFrameSchema, data);
    } catch {
      return; // ignore malformed frames; the daemon never sends them
    }
    const p = this.pending.get(f.id);
    if (!p) return;
    if (f.end || f.body.case === "error") this.pending.delete(f.id);
    p.onFrame(f);
  }

  private shutdown(reason: string): void {
    if (this.closed) return;
    this.closed = new AvenError("closed", reason);
    for (const u of this.unsubs) u();
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) p.onClose(this.closed);
  }
}

function toError(f: ServerFrame): AvenError {
  const e = f.body.case === "error" ? f.body.value : undefined;
  return new AvenError(e?.code ?? ErrorCode.UNSPECIFIED, e?.message ?? "unknown error");
}
