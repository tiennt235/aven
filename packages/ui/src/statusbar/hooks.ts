import { useEffect, useMemo, useState } from "react";
import type { AvenClient, MachineStats, UsageSnapshot } from "@aven/protocol";
import { isClosed, isUnimplemented } from "../errors.js";
import type { Fleet, MachineEntry } from "../fleet.js";
import { level, levelWord, pct, percent, statsView, type Level } from "./format.js";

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

/** Other machines are sampled this rarely, only for the bar's high/critical mark. */
export const OTHER_STATS_INTERVAL_MS = 30_000;

/** A connected machine other than the selected one whose CPU, memory or disk is high or critical. */
export interface MachineAlert {
  machine: string;
  level: Exclude<Level, "ok">;
  /** What is over, worst first: "disk 95% (critical)". */
  what: string[];
}

/** The worst level of a sample, with its words. */
export function statsAlert(stats: MachineStats): { level: Level; what: string[] } {
  const v = statsView(stats);
  const parts: [string, number][] = [];
  if (v.cpu !== null) parts.push(["CPU", v.cpu]);
  if (v.mem) parts.push(["memory", v.mem.percent]);
  // Every measured disk, not only the home one: a remote's build disk fills up first.
  const many = stats.disks.length > 1;
  for (const d of stats.disks) parts.push([many ? `disk ${d.path}` : "disk", percent(d.usedBytes, d.totalBytes)]);
  const over = parts.filter(([, p]) => level(p) !== "ok").sort((a, b) => b[1] - a[1]);
  const worst: Level = over.some(([, p]) => level(p) === "danger") ? "danger" : over.length ? "warn" : "ok";
  return { level: worst, what: over.map(([n, p]) => `${n} ${pct(p)} (${levelWord(level(p))})`) };
}

/**
 * Watches every connected machine but the selected one, every OTHER_STATS_INTERVAL_MS, and returns those that
 * are high or critical, critical first: the bar shows only the selected machine, so a remote's full disk would
 * otherwise hide in the popover.
 */
export function useMachineAlerts(entries: readonly MachineEntry[], selected: string, enabled = true): MachineAlert[] {
  const [byMachine, setByMachine] = useState<ReadonlyMap<string, MachineAlert>>(new Map());
  const others = entries.filter((e) => e.id !== selected && e.state.client);
  const key = others.map((e) => `${e.id}:${clientKey(e.state.client)}`).join(",");
  useEffect(() => {
    setByMachine(new Map());
    if (!enabled) return;
    let stopped = false;
    const subs: { cancel(): void }[] = [];
    for (const e of others) {
      const s = e.state.client!.watchMachineStats(OTHER_STATS_INTERVAL_MS, (stats) => {
        if (stopped) return;
        const a = statsAlert(stats);
        setByMachine((prev) => {
          const next = new Map(prev);
          if (a.level === "ok") next.delete(e.id);
          else next.set(e.id, { machine: e.id, level: a.level, what: a.what });
          return next;
        });
      });
      // An old daemon (no stats) or a dropped connection: no mark for it; the popover says why.
      s.done.catch(() => {});
      subs.push(s);
    }
    return () => {
      stopped = true;
      subs.forEach((s) => s.cancel());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);
  return useMemo(() => [...byMachine.values()].sort((a, b) => (a.level === b.level ? 0 : a.level === "danger" ? -1 : 1)), [byMachine]);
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
