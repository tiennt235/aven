import { MachineState, type AvenClient, type Machine } from "@aven/protocol";
import { Store, type StoreOptions, type StoreState } from "./store.js";

/** "" is the host daemon itself; anything else is a Machine id. */
export const HOST = "";

/** One machine's store state, as the aggregated views see it. */
export interface MachineEntry {
  id: string;
  state: StoreState;
}

/**
 * Where a remote machine's data stands, for the views that show it:
 * - live: its store talks to its daemon;
 * - connecting: the host is connecting to it (the first connect after a start, a reconnect), or the host's
 *   machine list predates the host link coming back; views show its last known state, if any, marked as
 *   connecting, never as an error;
 * - failed: the last attempt failed (`stateDetail` says why); views say so, with Retry;
 * - off: not meant to be connected, or the link to the host daemon is down (its machine states are unknown).
 */
export type RemoteLink = "live" | "connecting" | "failed" | "off";

export function remoteLink(m: Machine | undefined, state: StoreState | null | undefined, hostLinked: boolean): RemoteLink {
  if (state?.client) return "live";
  if (!hostLinked || !m) return "off";
  switch (m.state) {
    case MachineState.CONNECTING:
    case MachineState.CONNECTED: // its store gets a client next, or the host's list is from before a reconnect
      return "connecting";
    case MachineState.ERROR:
      return "failed";
    default:
      return "off";
  }
}

/** A failed connection in words: "Could not connect to build-01: ssh: handshake failed; retrying in 4s." */
export function connectFailed(name: string, detail: string): string {
  return detail ? `Could not connect to ${name}: ${detail}.` : `Could not connect to ${name}.`;
}

/**
 * A Store per machine. The host store talks to the host daemon and lists
 * the remote machines; each connected machine gets its own Store driven by
 * `client.forMachine(id)`, so it lists and watches that machine's daemon
 * (through the host) exactly like the host store does for the host.
 */
export class Fleet {
  readonly host: Store;
  private readonly remotes = new Map<string, Store>();
  private client: AvenClient | null = null;
  /** forMachine clients of the current host client, so each store keeps the same one. */
  private scoped = new Map<string, AvenClient>();
  private subs = new Set<() => void>();
  private snapshot: MachineEntry[] = [];
  private unsubs = new Map<Store, () => void>();
  /**
   * The host's machine list as it was when the current host client arrived: it describes the daemon before
   * the reconnect (a daemon that restarted or updated is connecting its machines again), so no remote store
   * starts from it; they wait for the list or events from the new client.
   */
  private staleMachines: StoreState["machines"] | null = null;

  constructor(private readonly opts: StoreOptions = {}) {
    this.host = new Store({ ...opts, host: true });
    this.watch(this.host);
    this.rebuild();
  }

  /** The store for a machine; the host store for HOST or an unknown id. */
  store(machineId: string): Store {
    return (machineId && this.remotes.get(machineId)) || this.host;
  }

  /** Whether a store exists for this machine (it is or was connected). */
  has(machineId: string): boolean {
    return machineId === HOST || this.remotes.has(machineId);
  }

  setClient(client: AvenClient | null): void {
    if (client === this.client) return;
    this.client = client;
    this.scoped.clear();
    this.staleMachines = client ? this.host.getState().machines : null;
    this.host.setClient(client);
    this.reconcile();
  }

  /** Host first, then every remote store, with their current states. */
  entries = (): MachineEntry[] => this.snapshot;

  subscribe = (cb: () => void): (() => void) => {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  };

  dispose(): void {
    this.setClient(null);
    for (const u of this.unsubs.values()) u();
    this.unsubs.clear();
  }

  /** Starts, points or pauses remote stores to match the host's machine list. */
  private reconcile(): void {
    const machines = this.host.getState().machines;
    const fresh = machines !== this.staleMachines;
    for (const [id, m] of machines) {
      const connected = fresh && m.state === MachineState.CONNECTED;
      let s = this.remotes.get(id);
      if (!s && connected) {
        s = new Store(this.opts);
        this.remotes.set(id, s);
        this.watch(s);
      }
      // A disconnected machine keeps its last state on screen, paused. Errors from its last client (a listing
      // that met the machine going away: "machine x is not connected") say nothing about it now: the views
      // show its connection state instead.
      s?.setClient(connected ? this.scopedClient(id) : null);
      if (s && !connected) s.clearErrors();
    }
    for (const [id, s] of this.remotes) {
      if (machines.has(id)) continue;
      s.setClient(null);
      this.scoped.delete(id);
      this.unsubs.get(s)?.();
      this.unsubs.delete(s);
      this.remotes.delete(id);
    }
  }

  private scopedClient(id: string): AvenClient | null {
    if (!this.client) return null;
    let c = this.scoped.get(id);
    if (!c) {
      c = this.client.forMachine(id);
      this.scoped.set(id, c);
    }
    return c;
  }

  private watch(s: Store): void {
    this.unsubs.set(
      s,
      s.subscribe(() => {
        if (s === this.host) this.reconcile();
        this.rebuild();
      }),
    );
  }

  private rebuild(): void {
    const next: MachineEntry[] = [{ id: HOST, state: this.host.getState() }];
    for (const [id, s] of this.remotes) next.push({ id, state: s.getState() });
    this.snapshot = next;
    this.subs.forEach((cb) => cb());
  }
}
