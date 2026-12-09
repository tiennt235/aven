import { AvenClient, type Transport } from "@aven/protocol";
import type { Connection, ConnectionStatus } from "@aven/ui";
import type { AvenBridge } from "../shared/bridge";

/**
 * Turns the preload bridge into the UI's Connection: a fresh AvenClient on
 * every (re)connect, and in-flight calls rejected when the link drops.
 */
export function bridgeConnection(bridge: AvenBridge): Connection {
  let status: ConnectionStatus = { state: "connecting" };
  let closeCurrent: ((reason: string) => void) | null = null;
  const subs = new Set<(s: ConnectionStatus) => void>();

  const set = (s: ConnectionStatus) => {
    status = s;
    subs.forEach((cb) => cb(s));
  };

  bridge.onStatus((s) => {
    closeCurrent?.(s.state === "disconnected" ? s.reason : "reconnecting");
    closeCurrent = null;
    if (s.state !== "connected") return set(s);

    const closers = new Set<(r: string) => void>();
    const transport: Transport = {
      send: (d) => bridge.send(d),
      onMessage: (cb) => bridge.onFrame(cb),
      onClose: (cb) => (closers.add(cb), () => closers.delete(cb)),
    };
    closeCurrent = (r) => closers.forEach((cb) => cb(r));
    set({ state: "connected", client: new AvenClient(transport) });
  });
  bridge.requestStatus();

  return {
    current: () => status,
    subscribe: (cb) => (subs.add(cb), () => subs.delete(cb)),
    retry: () => bridge.reconnect(),
  };
}
