import { useSyncExternalStore } from "react";
import { AgentStatus, SessionState, type Agent, type Session } from "@aven/protocol";

/**
 * Worktree terminal tabs closed with "Keep running in background": the
 * session keeps running and stays in Home › Sessions, but this window shows
 * no tab for it until it is opened again (Home, palette, Agents). Per
 * device, in localStorage, so a reload keeps them hidden.
 */
const KEY = "aven.hiddenTabs";
/** Old ids of sessions long gone are dropped past this many. */
const MAX = 200;
const subs = new Set<() => void>();
let current: ReadonlySet<string> = load();

function load(): ReadonlySet<string> {
  try {
    return parseHidden(globalThis.localStorage?.getItem(KEY));
  } catch {
    return new Set();
  }
}

/** The stored list. "<worktree>><session>" entries hid a worker's tab shown in its coordinator's worktree; those tabs are gone. */
export function parseHidden(raw: string | null | undefined): ReadonlySet<string> {
  try {
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string" && !x.includes(">")) : []);
  } catch {
    return new Set();
  }
}

function save(next: ReadonlySet<string>) {
  current = next;
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify([...next].slice(-MAX)));
  } catch {
    // Private mode or no storage: keep it for this run.
  }
  subs.forEach((cb) => cb());
}

export function hideTab(sessionId: string): void {
  if (!current.has(sessionId)) save(new Set([...current, sessionId]));
}

/** Show the session's tab again; a no-op when it is not hidden. */
export function showTab(sessionId: string): void {
  if (!current.has(sessionId)) return;
  const next = new Set(current);
  next.delete(sessionId);
  save(next);
}

export function hiddenTabs(): ReadonlySet<string> {
  return current;
}

/** Tests: forget every hidden tab. */
export function resetHiddenTabs(): void {
  save(new Set());
}

export function useHiddenTabs(): ReadonlySet<string> {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    hiddenTabs,
    hiddenTabs,
  );
}

const RANK: Partial<Record<AgentStatus, number>> = {
  [AgentStatus.NEEDS_INPUT]: 0,
  [AgentStatus.WORKING]: 1,
  [AgentStatus.STARTING]: 1,
  [AgentStatus.IDLE]: 2,
};

/**
 * The worktree's main agent session, to show when the worktree is opened
 * with nothing in its main area: a live agent session (not a plain shell,
 * not an ended one) that needs input, else one running, else the most
 * recent idle one; the newest wins within a rank.
 */
export function mainAgentSession(sessions: readonly Session[], agents: ReadonlyMap<string, Agent>): Session | undefined {
  let best: { s: Session; rank: number } | undefined;
  for (const s of sessions) {
    if (!s.agentId || s.state === SessionState.EXITED) continue;
    const a = agents.get(s.agentId);
    const rank = a ? RANK[a.status] : undefined;
    if (rank === undefined) continue;
    if (!best || rank < best.rank || (rank === best.rank && s.createdAtUnixMs > best.s.createdAtUnixMs)) best = { s, rank };
  }
  return best?.s;
}
