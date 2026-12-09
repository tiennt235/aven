import type { AvenClient } from "@aven/protocol";

export type ConnectionStatus =
  | { state: "connecting" }
  | { state: "connected"; client: AvenClient }
  | { state: "disconnected"; reason: string };

/**
 * What a client shell (desktop, web, mobile) hands the UI: the current
 * status of its link to the host daemon, and a way to watch it change.
 */
export interface Connection {
  current(): ConnectionStatus;
  subscribe(cb: (s: ConnectionStatus) => void): () => void;
  /** Try to connect now instead of waiting for the next backoff step. */
  retry?(): void;
}
