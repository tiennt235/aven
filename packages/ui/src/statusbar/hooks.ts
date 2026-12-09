import { useEffect, useMemo, useState } from "react";
import type { AvenClient, MachineStats, UsageSnapshot } from "@aven/protocol";
import { isClosed, isUnimplemented } from "../errors.js";
import type { Fleet, MachineEntry } from "../fleet.js";

export const STATS_INTERVAL_MS = 2000;
/** Codex usage is read from its session files on get_usage; ask again this often. */
export const USAGE_REFRESH_MS = 60_000;
const RETRY_MS = 5000;

export type StatsState =
  | { kind: "waiting" }
  | { kind: "ok"; stats: MachineStats }
  /** The machine's daemon predates watch_machine_stats. */
  | { kind: "unsupported" };

/**
 * Watches one machine's stats while client is set and enabled. Nothing is
 * sampled on the daemon when no one watches, so turning the bar off costs
 * nothing.
 */
export function useMachineStats(client: AvenClient | null, enabled = true): StatsState {
  const [state, setState] = useState<StatsState>({ kind: "waiting" });
  useEffect(() => {
    setState({ kind: "waiting" });
    if (!client || !enabled) return;
    let stopped = false;
    let sub: { cancel(): void } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const start = () => {
      const s = client.watchMachineStats(STATS_INTERVAL_MS, (stats) => !stopped && setState({ kind: "ok", stats }));
      sub = s;
      s.done.then(
        () => {},
        (err: unknown) => {
          if (stopped || isClosed(err)) return;
          if (isUnimplemented(err)) return setState({ kind: "unsupported" });
          timer = setTimeout(start, RETRY_MS);
        },
      );
    };
    start();
    return () => {
      stopped = true;
      sub?.cancel();
      if (timer) clearTimeout(timer);
    };
  }, [client, enabled]);
  return state;
}

/** One CLI's snapshot and the machine it came from. */
export interface UsageEntry {
  machine: string;
  snapshot: UsageSnapshot;
}

const clientIds = new WeakMap<AvenClient, number>();
let nextClientId = 1;
function clientKey(c: AvenClient | null): string {
  if (!c) return "-";
  let id = clientIds.get(c);
  if (!id) clientIds.set(c, (id = nextClientId++));
  return String(id);
}

/**
 * Usage snapshots of every connected machine: get_usage when a machine
 * connects and every USAGE_REFRESH_MS, usage_upserted events in between.
 */
export function useUsage(fleet: Fleet, entries: readonly MachineEntry[], enabled = true): UsageEntry[] {
  const [byMachine, setByMachine] = useState<ReadonlyMap<string, ReadonlyMap<string, UsageSnapshot>>>(new Map());
  const key = entries.map((e) => `${e.id}:${clientKey(e.state.client)}`).join(",");
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const put = (machine: string, snaps: UsageSnapshot[], replace: boolean) =>
      !stopped &&
      setByMachine((prev) => {
        const next = new Map(prev);
        const m = new Map(replace ? [] : (prev.get(machine) ?? []));
        for (const s of snaps) m.set(s.cli, s);
        next.set(machine, m);
        return next;
      });
    const live = entries.filter((e) => e.state.client);
    // Machines no longer connected keep their last numbers (shown with their age).
    const fetchAll = () => {
      for (const e of live) {
        e.state.client!.getUsage().then(
          (snaps) => put(e.id, snaps, true),
          () => {}, // an older daemon without get_usage: nothing to show
        );
      }
    };
    fetchAll();
    const timer = setInterval(fetchAll, USAGE_REFRESH_MS);
    const offs = live.map((e) => fleet.store(e.id).onUsage((s) => put(e.id, [s], false)));
    return () => {
      stopped = true;
      clearInterval(timer);
      offs.forEach((o) => o());
    };
    // key stands for entries: their ids and clients.
  }, [fleet, key, enabled]);

  return useMemo(() => {
    const out: UsageEntry[] = [];
    for (const [machine, snaps] of byMachine) for (const snapshot of snaps.values()) out.push({ machine, snapshot });
    return out;
  }, [byMachine]);
}

/** Re-renders every intervalMs, for "3 min ago" and staleness. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** The newest snapshot with windows per CLI, Claude Code first. */
export function latestPerCli(list: readonly UsageEntry[]): UsageEntry[] {
  const best = new Map<string, UsageEntry>();
  for (const e of list) {
    const cur = best.get(e.snapshot.cli);
    const has = e.snapshot.windows.length > 0;
    if (!cur || (has && (cur.snapshot.windows.length === 0 || e.snapshot.observedAtUnixMs > cur.snapshot.observedAtUnixMs))) best.set(e.snapshot.cli, e);
  }
  const order = ["claude-code", "codex"];
  return [...best.values()].sort((a, b) => rank(order, a.snapshot.cli) - rank(order, b.snapshot.cli));
}

function rank(order: string[], cli: string): number {
  const i = order.indexOf(cli);
  return i < 0 ? order.length : i;
}
