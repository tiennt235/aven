import { AvenClient, type Transport } from "@aven/protocol";
import { gunzipSync } from "fflate";
import type { Connection, ConnectionStatus } from "@aven/ui";

/** The parts of the browser WebSocket this module uses (ws in tests). */
export interface SocketLike {
  binaryType: string;
  send(data: Uint8Array): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export interface WebConnectionOptions {
  /** Opens a socket; the browser WebSocket by default. */
  createSocket?: (url: string) => SocketLike;
  /**
   * After a failed connect, says why if it can: resolves a message when
   * retrying is pointless (this device is not paired), else null.
   */
  probe?: () => Promise<string | null>;
  minDelayMs?: number;
  maxDelayMs?: number;
}

export const NOT_PAIRED = "This browser is not paired with Aven. Open a pairing link from the Aven desktop app.";

/** Same-origin /rpc URL for the page at location. */
export function rpcURL(location: { protocol: string; host: string }): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/rpc`;
}

/** What the browser offers, best first: with the first, the daemon gzips large messages (rpc.SubprotocolGzip). */
export const SUBPROTOCOLS = ["aven.v1.gzip", "aven.v1"];

/** A message as the daemon framed it: gunzipped when it starts as gzip does, which no protobuf ServerFrame can. */
export function unpackMessage(b: Uint8Array): Uint8Array {
  return b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : b;
}

/** How long the pairing check may take on a slow link; without a limit a stuck one would hold up the reconnect. */
const PROBE_TIMEOUT_MS = 15_000;

/** Asks the daemon over HTTP whether this browser's cookie is accepted. */
export async function probePairing(): Promise<string | null> {
  try {
    const resp = await fetch("/rpc", { credentials: "same-origin", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return resp.status === 401 ? NOT_PAIRED : null;
  } catch {
    return null;
  }
}

/**
 * A Connection over a WebSocket to the host daemon (cookie auth, same
 * origin). A fresh AvenClient per connect; in-flight calls are rejected
 * when the socket drops; reconnects with exponential backoff, and at once
 * when the browser comes back online or the page becomes visible.
 */
export function webConnection(url: string, opts: WebConnectionOptions = {}): Connection & { close(): void } {
  const createSocket = opts.createSocket ?? ((u: string) => new WebSocket(u, SUBPROTOCOLS) as unknown as SocketLike);
  const minDelay = opts.minDelayMs ?? 500;
  const maxDelay = opts.maxDelayMs ?? 15_000;
  const subs = new Set<(s: ConnectionStatus) => void>();
  let status: ConnectionStatus = { state: "connecting" };
  let delay = minDelay;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let socket: SocketLike | null = null;
  let closed = false;

  const set = (s: ConnectionStatus) => {
    status = s;
    subs.forEach((cb) => cb(s));
  };

  const connect = () => {
    timer = null;
    if (closed) return;
    const ws = createSocket(url);
    socket = ws;
    ws.binaryType = "arraybuffer";
    const messages = new Set<(d: Uint8Array) => void>();
    const closers = new Set<(r: string) => void>();
    let opened = false;

    ws.onopen = () => {
      opened = true;
      delay = minDelay;
      const transport: Transport = {
        send: (d) => ws.send(d),
        onMessage: (cb) => (messages.add(cb), () => messages.delete(cb)),
        onClose: (cb) => (closers.add(cb), () => closers.delete(cb)),
      };
      set({ state: "connected", client: new AvenClient(transport) });
    };
    ws.onmessage = (ev) => {
      const d = ev.data;
      const bytes = d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
      if (!bytes) return;
      const frame = unpackMessage(bytes);
      messages.forEach((cb) => cb(frame));
    };
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      if (socket === ws) socket = null;
      const reason = ev.reason || (opened ? "connection lost" : "cannot reach the Aven daemon");
      closers.forEach((cb) => cb(reason));
      if (closed) return;
      void retry(reason, opened);
    };
  };

  const retry = async (reason: string, wasOpen: boolean) => {
    if (!wasOpen && opts.probe) {
      const fatal = await opts.probe();
      if (fatal) {
        set({ state: "disconnected", reason: fatal });
        return; // pairing reloads the page
      }
    }
    if (closed) return;
    set({ state: "disconnected", reason: `${reason}; reconnecting…` });
    timer = setTimeout(connect, delay);
    delay = Math.min(delay * 2, maxDelay);
  };

  /** Skip the wait when the network or the page comes back, or on Retry. */
  const now = () => {
    if (timer === null || closed) return;
    clearTimeout(timer);
    delay = minDelay;
    connect();
  };
  const onVisible = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") now();
  };
  if (typeof window !== "undefined") window.addEventListener("online", now);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);

  connect();

  return {
    current: () => status,
    subscribe: (cb) => (subs.add(cb), () => subs.delete(cb)),
    retry() {
      if (closed) return;
      if (timer !== null) return now();
      // Stopped for good (not paired): a pairing link reloads the page, so try once more.
      if (!socket && status.state === "disconnected") {
        delay = minDelay;
        set({ state: "connecting" });
        connect();
      }
    },
    close() {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      socket?.close();
      if (typeof window !== "undefined") window.removeEventListener("online", now);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
    },
  };
}
