import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
    const subs = new Map<string, { cancel(): void }>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const watch = (id: string, client: AvenClient) => {
      const s = client.watchMachineStats(OTHER_STATS_INTERVAL_MS, (stats) => {
        if (stopped) return;
        const a = statsAlert(stats);
        setByMachine((prev) => {
          const next = new Map(prev);
          if (a.level === "ok") next.delete(id);
          else next.set(id, { machine: id, level: a.level, what: a.what });
          return next;
        });
      });
      subs.set(id, s);
      s.done.catch((err: unknown) => {
        // An old daemon (no stats): no mark for it; the popover says why. A dropped stream starts again, as in
        // useMachineStats: the machine may come back on the same client.
        if (stopped || isClosed(err) || isUnimplemented(err)) return;
        const t = setTimeout(() => {
          timers.delete(t);
          watch(id, client);
        }, RETRY_MS);
        timers.add(t);
      });
    };
    for (const e of others) watch(e.id, e.state.client!);
    return () => {
      stopped = true;
      timers.forEach((t) => clearTimeout(t));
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

export interface UsageState {
  usage: UsageEntry[];
  /**
   * Asks every connected machine for live usage now (refresh_usage; get_usage on a daemon that predates it) and
   * takes the answers. Resolves when all answered.
   */
  refresh: () => Promise<void>;
}

/**
 * Usage snapshots of every connected machine: get_usage when a machine
 * connects and every USAGE_REFRESH_MS, usage_upserted events in between.
 * get_usage is also what keeps a daemon's live usage going: it asks the
 * vendor only while some client asks it.
 */
export function useUsage(fleet: Fleet, entries: readonly MachineEntry[], enabled = true): UsageState {
  const [byMachine, setByMachine] = useState<ReadonlyMap<string, ReadonlyMap<string, UsageSnapshot>>>(new Map());
  const key = entries.map((e) => `${e.id}:${clientKey(e.state.client)}`).join(",");
  const putRef = useRef<((machine: string, snaps: UsageSnapshot[], replace: boolean) => void) | null>(null);
  const liveRef = useRef<readonly MachineEntry[]>([]);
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
    putRef.current = put;
    liveRef.current = live;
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
      putRef.current = null;
      clearInterval(timer);
      offs.forEach((o) => o());
    };
    // key stands for entries: their ids and clients.
  }, [fleet, key, enabled]);

  const refresh = useCallback(async () => {
    await Promise.all(
      liveRef.current.map((e) => {
        const c = e.state.client!;
        return c
          .refreshUsage()
          .catch((err: unknown) => (isUnimplemented(err) ? c.getUsage() : Promise.reject(err)))
          .then(
            (snaps) => putRef.current?.(e.id, snaps, true),
            () => {},
          );
      }),
    );
  }, []);

  const usage = useMemo(() => {
    const out: UsageEntry[] = [];
    for (const [machine, snaps] of byMachine) for (const snapshot of snaps.values()) out.push({ machine, snapshot });
    return out;
  }, [byMachine]);
  return { usage, refresh };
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

/** One subscription account of a CLI: its newest snapshot, and the other machines that report the same account. */
export interface UsageAccount {
  entry: UsageEntry;
  /** Older snapshots of the same account from other machines, newest first. */
  also: UsageEntry[];
}

/**
 * cli's snapshots, one per account, newest first. Two snapshots are one account when the daemons gave the same
 * account key, or, when either lacks one, when every window they share resets at the same minute (a 5-hour window
 * starts at an account's first message, so two accounts rarely share it). Different accounts are never merged.
 */
export function usageAccounts(list: readonly UsageEntry[], cli: string): UsageAccount[] {
  const rows = list.filter((u) => u.snapshot.cli === cli).sort((a, b) => Number(b.snapshot.observedAtUnixMs - a.snapshot.observedAtUnixMs));
  const out: UsageAccount[] = [];
  for (const u of rows) {
    const same = out.find((a) => sameAccount(a.entry.snapshot, u.snapshot));
    if (same) same.also.push(u);
    else out.push({ entry: u, also: [] });
  }
  return out;
}

export function sameAccount(a: UsageSnapshot, b: UsageSnapshot): boolean {
  if (a.accountKey && b.accountKey) return a.accountKey === b.accountKey;
  const resetsOf = (s: UsageSnapshot) => new Map(s.windows.filter((w) => w.resetsAtUnixMs > 0n).map((w) => [w.id, Math.round(Number(w.resetsAtUnixMs) / 60_000)]));
  const ra = resetsOf(a);
  const rb = resetsOf(b);
  const shared = [...ra.keys()].filter((id) => rb.has(id));
  return shared.length > 0 && shared.every((id) => ra.get(id) === rb.get(id));
}
