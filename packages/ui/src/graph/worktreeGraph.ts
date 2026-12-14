import { DispatchStatus, OrchestrationMessageType, type Agent, type Dispatch, type OrchestrationMessage, type Worktree } from "@aven/protocol";
import { coordinatorHome, worktreeTree } from "../orchestration/nesting.js";
import { workerStatus } from "../orchestration/Workers.js";
import type { StoreState } from "../store.js";
import { buildGraph, isSource, type GraphNode } from "./model.js";

/**
 * The project graph (DESIGN.md, Project graph): one card per worktree of the
 * project, holding its agents and terminals (who opened whom inside it as
 * indentation), and one link per worker a coordinator started in another
 * worktree, carrying its task, its state and the messages between the two.
 * Pure: the same store state gives the same graph.
 */

export interface CardItem {
  node: GraphNode;
  /** 0 for something nothing in this worktree opened; 1 for what that opened, and so on. */
  depth: number;
}

export interface Card {
  worktree: Worktree;
  /** Its column: 0 at the project's top level, 1 for a worker's worktree (the sidebar's nesting). */
  depth: number;
  /** The coordinator's worktree, for a worker's worktree. */
  parent?: string;
  items: CardItem[];
  /** The worktree's agents, for its lead mark. */
  agents: Agent[];
}

export type MessageKind = "question" | "reply" | "done" | "message" | "escalation";

export interface LinkMessage {
  id: string;
  at: number;
  kind: MessageKind;
  /** "asks", "replied", "reported done", "says", "escalated". */
  verb: string;
  subject: string;
  /** Sent by the worker (travels against the link's direction). */
  fromWorker: boolean;
}

export interface Link {
  /** `l:<coordinator worktree>><worker worktree>` */
  id: string;
  from: string;
  to: string;
  dispatch: Dispatch;
  /** The coordinator's item in its card, where the link leaves from while the card is open. */
  fromNode?: string;
  /** The worker's state in words: its live status while it runs, else how it ended. */
  stateText: string;
  running: boolean;
  failed: boolean;
  /** Newest first. */
  messages: LinkMessage[];
}

export interface WorktreeGraph {
  cards: Card[];
  links: Link[];
  /** Message id → the link it travels along and whether it goes worker → coordinator. */
  pulses: ReadonlyMap<string, { link: string; reverse: boolean; text: string }>;
}

const KIND: Partial<Record<OrchestrationMessageType, [MessageKind, string]>> = {
  [OrchestrationMessageType.QUESTION]: ["question", "asks"],
  [OrchestrationMessageType.REPLY]: ["reply", "replied"],
  [OrchestrationMessageType.WORKER_DONE]: ["done", "reported done"],
  [OrchestrationMessageType.MESSAGE]: ["message", "says"],
  [OrchestrationMessageType.ESCALATION]: ["escalation", "escalated"],
};

export function buildWorktreeGraph(state: StoreState, projectId: string): WorktreeGraph {
  const tree = worktreeTree(state, projectId);
  const worktrees = tree.map((e) => e.worktree);
  const g = buildGraph({
    worktrees,
    sessions: state.sessions.values(),
    agents: state.agents.values(),
    dispatches: state.dispatches.values(),
    messages: [],
    interactions: [],
  });
  const nodes = g.nodes.filter((n) => !isSource(n.id));
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const cards: Card[] = tree.map((e) => {
    const wt = e.worktree.id;
    const mine = nodes.filter((n) => n.worktreeId === wt);
    // Inside a card, a node nests under what opened it only when that is in the same worktree.
    const parentHere = (n: GraphNode) => {
      const p = n.parent ? byId.get(n.parent) : undefined;
      return p && p.worktreeId === wt ? p.id : undefined;
    };
    const kids = new Map<string, GraphNode[]>();
    const roots: GraphNode[] = [];
    for (const n of mine) {
      const p = parentHere(n);
      if (p) kids.set(p, [...(kids.get(p) ?? []), n]);
      else roots.push(n);
    }
    const older = (a: GraphNode, b: GraphNode) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
    const items: CardItem[] = [];
    const walk = (n: GraphNode, depth: number) => {
      items.push({ node: n, depth });
      for (const c of (kids.get(n.id) ?? []).sort(older)) walk(c, depth + 1);
    };
    for (const r of roots.sort(older)) walk(r, 0);
    return {
      worktree: e.worktree,
      depth: e.depth,
      ...(e.ancestors[0] ? { parent: e.ancestors[0] } : {}),
      items,
      agents: [...state.agents.values()].filter((a) => a.worktreeId === wt),
    };
  });

  const inProject = new Set(worktrees.map((w) => w.id));
  const links: Link[] = [];
  const linkOf = new Map<string, Link>();
  const dispatches = [...state.dispatches.values()].sort((a, b) => Number(a.createdAtUnixMs - b.createdAtUnixMs));
  for (const d of dispatches) {
    const home = coordinatorHome(state, d);
    if (!home || home === d.worktreeId || !inProject.has(home) || !inProject.has(d.worktreeId)) continue;
    const id = `l:${home}>${d.worktreeId}`;
    // A worktree reused by a later dispatch: the newest one speaks for the link.
    const old = linkOf.get(id);
    if (old) links.splice(links.indexOf(old), 1);
    const coord = d.coordinatorAgentId ? `a:${d.coordinatorAgentId}` : undefined;
    const ws = workerStatus(state, d);
    const link: Link = {
      id,
      from: home,
      to: d.worktreeId,
      dispatch: d,
      ...(coord && byId.get(coord)?.worktreeId === home ? { fromNode: coord } : {}),
      stateText: ws.text,
      running: d.status === DispatchStatus.RUNNING,
      failed: d.status === DispatchStatus.FAILED,
      messages: [],
    };
    links.push(link);
    linkOf.set(id, link);
    linkOf.set(d.id, link);
  }

  const pulses = new Map<string, { link: string; reverse: boolean; text: string }>();
  const msgs = [...state.messages.values()].sort((a, b) => Number(a.createdAtUnixMs - b.createdAtUnixMs));
  for (const m of msgs) {
    const link = linkOf.get(m.dispatchId);
    const k = KIND[m.type];
    if (!link || !k || link.dispatch.id !== m.dispatchId) continue;
    const msg = linkMessage(m, link.dispatch, k);
    link.messages.unshift(msg);
    pulses.set(m.id, { link: link.id, reverse: msg.fromWorker, text: `${link.dispatch.taskTitle}: ${msg.fromWorker ? "worker" : "coordinator"} ${msg.verb}${msg.subject ? `: ${msg.subject}` : ""}` });
  }
  return { cards, links, pulses };
}

function linkMessage(m: OrchestrationMessage, d: Dispatch, [kind, verb]: [MessageKind, string]): LinkMessage {
  const fromWorker = m.fromAgentId ? m.fromAgentId === d.workerAgentId : kind === "question" || kind === "done" || kind === "escalation";
  return { id: m.id, at: Number(m.createdAtUnixMs), kind, verb, subject: m.subject, fromWorker };
}

/** Counts for a card's second line: "2 agents · 1 terminal", or that nothing runs. */
export function cardCounts(c: Card): string {
  const agents = c.items.filter((i) => i.node.kind === "agent").length;
  const terms = c.items.length - agents;
  const parts = [agents ? `${agents} ${agents === 1 ? "agent" : "agents"}` : "", terms ? `${terms} ${terms === 1 ? "terminal" : "terminals"}` : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : "Nothing running";
}
