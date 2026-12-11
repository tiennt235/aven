import { execFile } from "node:child_process";
import type { DaemonNotice } from "../shared/bridge";

/** What `avend version` prints: "avend v1.2.3 (protocol 1, darwin/arm64)". */
export interface AvendBuild {
  version: string;
  protocol: number;
}

export function parseAvendVersion(out: string): AvendBuild | null {
  const m = /^avend (\S+) \(protocol (\d+)/m.exec(out.trim());
  return m ? { version: m[1]!, protocol: Number(m[2]) } : null;
}

/** Runs the bundled `avend version`. */
export function bundledAvend(bin: string): Promise<AvendBuild | null> {
  return new Promise((resolve) => {
    execFile(bin, ["version"], { timeout: 10_000, windowsHide: true }, (err, stdout) => resolve(err ? null : parseAvendVersion(stdout)));
  });
}

/** Terminals and agents alive in the running daemon (stopping it ends them). */
export interface Running {
  terminals: number;
  agents: number;
}

export type DaemonDecision =
  | { action: "keep" }
  | { action: "restart" }
  /** Busy, same protocol: leave it running until it is idle. */
  | { action: "wait"; notice: Extract<DaemonNotice, { state: "waiting" }> }
  /** Busy, and this app cannot talk to it: only a restart helps. */
  | { action: "ask"; notice: Extract<DaemonNotice, { state: "outdated" }> };

/**
 * After the app updated, the detached avend may still be the old build.
 * Same version: keep it. Different and idle: restart it without asking.
 * Different with terminals or agents running: wait for them to end (it
 * still serves this app), unless the protocol differs, then ask.
 */
export function decideDaemon(bundled: AvendBuild, running: AvendBuild, live: Running): DaemonDecision {
  if (bundled.version === running.version) return { action: "keep" };
  if (live.terminals === 0 && live.agents === 0) return { action: "restart" };
  const notice = { running: running.version, bundled: bundled.version, terminals: live.terminals, agents: live.agents };
  if (bundled.protocol !== running.protocol) return { action: "ask", notice: { state: "outdated", ...notice } };
  return { action: "wait", notice: { state: "waiting", ...notice } };
}

/** Counts running sessions: those with an agent are agents, the rest terminals. */
export function countRunning(sessions: { state: number; agentId: string }[], runningState: number): Running {
  let terminals = 0;
  let agents = 0;
  for (const s of sessions) {
    if (s.state !== runningState) continue;
    if (s.agentId) agents++;
    else terminals++;
  }
  return { terminals, agents };
}
