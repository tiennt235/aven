import { AgentStatus, type Agent, type Session } from "@aven/protocol";
import { agentEnded } from "../agents/Restart.js";
import { HOST, type MachineEntry } from "../fleet.js";
import type { StoreState } from "../store.js";

/**
 * A bot: an agent started machine-wide (no worktree) from a template (a saved profile). The daemon runs at most
 * one per template on a machine (start_agent refuses a second with ALREADY_EXISTS).
 */
export const isBot = (a: Pick<Agent, "instant" | "profile">): boolean => a.instant && a.profile !== "";

/** A session that belongs to a bot: shown in the bot's view under Agents, not in the instant-session window. */
export function isBotSession(state: Pick<StoreState, "agents">, s: Pick<Session, "agentId">): boolean {
  const a = s.agentId ? state.agents.get(s.agentId) : undefined;
  return a ? isBot(a) : false;
}

/** A running bot and the machine it runs on. */
export interface BotEntry {
  machine: string;
  agent: Agent;
}

/** needs input first, then working, then the rest; newest first within each. */
const rank = (a: Agent) => (a.status === AgentStatus.NEEDS_INPUT ? 0 : a.status === AgentStatus.WORKING || a.status === AgentStatus.STARTING ? 1 : 2);

/** Running bots of every machine: this computer's first, then the remotes in the order given; waiting ones first within a machine. */
export function runningBots(entries: readonly MachineEntry[]): BotEntry[] {
  const out: BotEntry[] = [];
  const machines = [...entries].sort((x, y) => Number(y.id === HOST) - Number(x.id === HOST));
  for (const e of machines) {
    const bots = [...e.state.agents.values()].filter((a) => isBot(a) && !agentEnded(a));
    bots.sort((x, y) => rank(x) - rank(y) || Number(y.startedAtUnixMs - x.startedAtUnixMs));
    for (const agent of bots) out.push({ machine: e.id, agent });
  }
  return out;
}

/** The running bot of a template on one machine, if any. */
export function runningBotOf(state: Pick<StoreState, "agents">, template: string): Agent | undefined {
  return [...state.agents.values()].find((a) => isBot(a) && a.profile === template && !agentEnded(a));
}

/** A bot's name: its template's. */
export const botName = (a: Pick<Agent, "profile">): string => a.profile;
