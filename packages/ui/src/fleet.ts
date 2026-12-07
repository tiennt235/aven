import { MachineState, type AvenClient } from "@aven/protocol";
import { Store, type StoreOptions, type StoreState } from "./store.js";

/** "" is the host daemon itself; anything else is a Machine id. */
export const HOST = "";

/** One machine's store state, as the aggregated views see it. */
export interface MachineEntry {
  id: string;
  state: StoreState;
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
    for (const [id, m] of machines) {
      const connected = m.state === MachineState.CONNECTED;
      let s = this.remotes.get(id);
      if (!s && connected) {
        s = new Store(this.opts);
        this.remotes.set(id, s);
        this.watch(s);
      }
      // A disconnected machine keeps its last state on screen, paused.
      s?.setClient(connected ? this.scopedClient(id) : null);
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
