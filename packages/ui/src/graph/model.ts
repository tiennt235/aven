import {
  AgentStatus,
  DispatchStatus,
  InteractionSource,
  InteractionVerb,
  OrchestrationMessageType,
  SessionEndReason,
  type Agent,
  type Dispatch,
  type Interaction,
  type OrchestrationMessage,
  type Session,
  type Worktree,
} from "@aven/protocol";
import { kindLabel } from "../kinds/kindLabel.js";
import { basename, isExited, statusLabel } from "../model.js";

/**
 * The project graph (DESIGN.md, Project graph): every terminal and agent of
 * a project's worktrees on one machine, the sources that act on them (you,
 * Telegram, Ask Aven) and the typed relations between them. Pure: built
 * from a store snapshot, so the same state always gives the same graph.
 */

export type SourceKind = "you" | "telegram" | "assistant";
export type NodeKind = SourceKind | "agent" | "terminal";

/** What a node's mark and words say about it. */
export type NodeState = "starting" | "working" | "needs-input" | "idle" | "done" | "failed" | "running" | "exited" | "source";

export interface GraphNode {
  /** "a:<agent>", "s:<session>" or "src:<source>". */
  id: string;
  kind: NodeKind;
  title: string;
  /** "Claude Code", "Terminal", "Telegram"… */
  kindName: string;
  /** Agent kind id for its mark ("claude-code"); "terminal" for shells. */
  mark: string;
  state: NodeState;
  /** The agent's status for StatusMark; undefined for terminals and sources. */
  status?: AgentStatus;
  /** One line under the title on hover/focus and in the details: the agent's status detail, a message, an exit. */
  lastMessage: string;
  worktreeId?: string;
  sessionId?: string;
  agentId?: string;
  /** The node that opened this one (structure), else undefined: a root. */
  parent?: string;
  /** How it came to be: "opened", "coordinates" (a worker of its parent), or a source that started it. */
  openedBy: { node: string; how: "opened" | "coordinates" };
  /** Worker dispatch, when this agent is one. */
  dispatch?: Dispatch;
  /** Ended: done, exited or stopped; drawn muted. */
  ended: boolean;
  /** Ended on its own with a failure: stays, muted, with the cross. */
  failed: boolean;
  /** Someone closed or stopped it on purpose. */
  closedOnPurpose: boolean;
  createdAt: number;
}

export type EdgeType = "coordinates" | "opened" | "typed" | "messaged" | "read" | "closed";

export interface GraphEdge {
  /** `${type}:${from}>${to}` */
  id: string;
  type: EdgeType;
  from: string;
  to: string;
  /** Short words beside the edge: a worker's dispatch state, a source's last verb. */
  label?: string;
  /** Ended relation (a finished dispatch): drawn faint. */
  muted: boolean;
  /** Interactions and messages it stands for. */
  count: number;
  lastAt: number;
}

/** One row of a node's activity list. */
export interface Activity {
  id: string;
  at: number;
  text: string;
  /** The edge it travelled along, for a pulse. */
  edge?: string;
  /** It travelled from `to` back to `from`. */
  reverse?: boolean;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Worktrees with at least one node, in the project's order. */
  worktrees: Worktree[];
  /** Interactions and messages by node, newest first. */
  activity: ReadonlyMap<string, Activity[]>;
  /** Interaction id → the edge and direction it pulses along. */
  pulses: ReadonlyMap<string, { edge: string; reverse: boolean }>;
}

export interface GraphInput {
  worktrees: readonly Worktree[];
  sessions: Iterable<Session>;
  agents: Iterable<Agent>;
  dispatches: Iterable<Dispatch>;
  messages: Iterable<OrchestrationMessage>;
  interactions: readonly Interaction[];
  /** Only this worktree's nodes (the filter); undefined: the whole project. */
  only?: string;
}

const SOURCE_NAME: Record<SourceKind, string> = { you: "You", telegram: "Telegram", assistant: "Ask Aven" };
export const sourceId = (k: SourceKind) => `src:${k}`;
export const isSource = (id: string) => id.startsWith("src:");

/** First line of a prompt, cut to a title's length. */
export function titleOf(text: string, max = 48): string {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

function agentState(a: Agent): NodeState {
  switch (a.status) {
    case AgentStatus.STARTING:
      return "starting";
    case AgentStatus.WORKING:
      return "working";
    case AgentStatus.NEEDS_INPUT:
      return "needs-input";
    case AgentStatus.IDLE:
      return "idle";
    case AgentStatus.DONE:
      return "done";
    case AgentStatus.ERROR:
      return "failed";
  }
  return "idle";
}

/** The words for a node's state, as elsewhere in the app. */
export function stateWords(n: Pick<GraphNode, "state" | "status">, exitCode?: number): string {
  if (n.status !== undefined) return statusLabel(n.status);
  switch (n.state) {
    case "running":
      return "running";
    case "exited":
      return exitCode === undefined ? "exited" : `exited ${exitCode}`;
    case "failed":
      return exitCode === undefined ? "failed" : `failed · exit ${exitCode}`;
    case "source":
      return "acts on this project";
  }
  return n.state;
}

const dispatchWord: Record<number, string> = {
  [DispatchStatus.RUNNING]: "",
  [DispatchStatus.DONE]: "done",
  [DispatchStatus.FAILED]: "failed",
  [DispatchStatus.STOPPED]: "stopped",
};

const messageVerb: Record<number, string> = {
  [OrchestrationMessageType.MESSAGE]: "messaged",
  [OrchestrationMessageType.QUESTION]: "asked",
  [OrchestrationMessageType.REPLY]: "replied to",
  [OrchestrationMessageType.WORKER_DONE]: "reported done to",
  [OrchestrationMessageType.ESCALATION]: "escalated to",
  [OrchestrationMessageType.SYSTEM]: "notified",
};

export function buildGraph(input: GraphInput): Graph {
  const wtIds = new Set(input.worktrees.map((w) => w.id));
  const inScope = (wt: string | undefined) => (wt ? (input.only ? wt === input.only : wtIds.has(wt)) : false);
  const agents = new Map<string, Agent>();
  for (const a of input.agents) if (wtIds.has(a.worktreeId)) agents.set(a.id, a);
  const sessions = new Map<string, Session>();
  for (const s of input.sessions) if (wtIds.has(s.worktreeId)) sessions.set(s.id, s);
  const dispatchOf = new Map<string, Dispatch>();
  for (const d of input.dispatches) dispatchOf.set(d.workerAgentId, d);

  /** A session or agent id → its node id (agents own their sessions' nodes). */
  const nodeOfSession = (id: string) => {
    const s = sessions.get(id);
    if (s?.agentId && agents.has(s.agentId)) return `a:${s.agentId}`;
    return s ? `s:${id}` : undefined;
  };
  const nodeOfAgent = (id: string) => (agents.has(id) ? `a:${id}` : undefined);
  const nodeOf = (sessionId?: string, agentId?: string) => (agentId && nodeOfAgent(agentId)) || (sessionId && nodeOfSession(sessionId)) || undefined;

  // Who opened what, per the interactions (Telegram and Ask Aven starts).
  const startedBy = new Map<string, SourceKind>();
  for (const it of input.interactions) {
    if (it.verb !== InteractionVerb.OPENED) continue;
    const src = sourceOf(it);
    if (src === "agent") continue;
    const n = nodeOf(it.targetSessionId, it.targetAgentId);
    if (n && !startedBy.has(n)) startedBy.set(n, src);
  }

  const nodes = new Map<string, GraphNode>();
  // Agents: live ones, failed ones and ones whose session is still listed.
  for (const a of agents.values()) {
    const s = a.sessionId ? sessions.get(a.sessionId) : undefined;
    const state = agentState(a);
    const ended = state === "done" || state === "failed";
    if (ended && !s && state !== "failed") continue;
    const d = dispatchOf.get(a.id);
    const kindName = a.profile || kindLabel(a.kind);
    nodes.set(`a:${a.id}`, {
      id: `a:${a.id}`,
      kind: "agent",
      title: d?.taskTitle ? titleOf(d.taskTitle) : a.prompt ? titleOf(a.prompt) : kindName,
      kindName,
      mark: a.kind,
      state,
      status: a.status,
      lastMessage: a.statusDetail,
      worktreeId: a.worktreeId,
      sessionId: a.sessionId || undefined,
      agentId: a.id,
      openedBy: { node: sourceId("you"), how: "opened" },
      dispatch: d,
      ended,
      failed: state === "failed",
      closedOnPurpose: s?.endedBy === SessionEndReason.CLOSED,
      createdAt: Number(a.startedAtUnixMs),
    });
  }
  for (const s of sessions.values()) {
    if (s.agentId && agents.has(s.agentId)) continue;
    const exited = isExited(s);
    const failed = exited && s.exitCode !== 0 && s.endedBy !== SessionEndReason.CLOSED;
    nodes.set(`s:${s.id}`, {
      id: `s:${s.id}`,
      kind: "terminal",
      title: s.title || basename(s.argv[0] ?? "") || "shell",
      kindName: "Terminal",
      mark: "terminal",
      state: failed ? "failed" : exited ? "exited" : "running",
      lastMessage: exited ? `exited with code ${s.exitCode}` : s.argv.length > 0 ? s.argv.join(" ") : "",
      worktreeId: s.worktreeId,
      sessionId: s.id,
      openedBy: { node: sourceId("you"), how: "opened" },
      ended: exited,
      failed,
      closedOnPurpose: s.endedBy === SessionEndReason.CLOSED,
      createdAt: Number(s.createdAtUnixMs),
    });
  }

  // Structure: who opened each node.
  for (const n of nodes.values()) {
    const a = n.agentId ? agents.get(n.agentId) : undefined;
    const s = n.sessionId ? sessions.get(n.sessionId) : undefined;
    const d = n.dispatch;
    let parent: string | undefined;
    let how: "opened" | "coordinates" = "opened";
    if (d) {
      parent = nodeOf(d.coordinatorSessionId, d.coordinatorAgentId);
      how = "coordinates";
    }
    if (!parent && s?.parentSessionId) parent = nodeOfSession(s.parentSessionId);
    if (!parent && a?.parentAgentId) parent = nodeOfAgent(a.parentAgentId);
    if (parent === n.id) parent = undefined;
    if (parent && nodes.has(parent)) {
      n.parent = parent;
      n.openedBy = { node: parent, how };
    } else {
      n.openedBy = { node: sourceId(startedBy.get(n.id) ?? "you"), how: "opened" };
    }
  }
  // A cycle (should not happen) would hang the layout: cut it.
  for (const n of nodes.values()) {
    const seen = new Set<string>([n.id]);
    let p = n.parent;
    while (p) {
      if (seen.has(p)) {
        n.parent = undefined;
        break;
      }
      seen.add(p);
      p = nodes.get(p)?.parent;
    }
  }

  // The filter keeps one worktree's nodes; the rest still name the other end of an interaction.
  const everyone = new Map(nodes);
  for (const n of [...nodes.values()]) if (!inScope(n.worktreeId)) nodes.delete(n.id);
  for (const n of nodes.values()) {
    if (n.parent && !nodes.has(n.parent)) {
      n.parent = undefined;
    }
  }

  const edges = new Map<string, GraphEdge>();
  const edge = (type: EdgeType, from: string, to: string, at: number, label?: string, muted = false): GraphEdge => {
    const id = `${type}:${from}>${to}`;
    const e = edges.get(id);
    if (e) {
      e.count++;
      e.lastAt = Math.max(e.lastAt, at);
      if (label) e.label = label;
      return e;
    }
    const ne: GraphEdge = { id, type, from, to, label, muted, count: 1, lastAt: at };
    edges.set(id, ne);
    return ne;
  };
  const sources = new Set<SourceKind>();
  for (const n of nodes.values()) {
    if (n.parent) {
      const d = n.dispatch;
      edge(n.openedBy.how, n.parent, n.id, n.createdAt, d ? dispatchWord[d.status] || undefined : undefined, Boolean(d && d.status !== DispatchStatus.RUNNING));
    } else {
      const src = n.openedBy.node.slice(4) as SourceKind;
      sources.add(src);
      edge("opened", n.openedBy.node, n.id, n.createdAt);
    }
  }
  /** Is there a structural edge between a and b, either way? Pulses then ride on it. */
  const structural = (a: string, b: string) =>
    [...["coordinates", "opened"].flatMap((t) => [`${t}:${a}>${b}`, `${t}:${b}>${a}`])].find((id) => edges.has(id));

  const activity = new Map<string, Activity[]>();
  const pulses = new Map<string, { edge: string; reverse: boolean }>();
  const log = (node: string, a: Activity) => {
    if (!nodes.has(node) && !isSource(node)) return;
    const list = activity.get(node) ?? [];
    list.push(a);
    activity.set(node, list);
  };
  const wtName = new Map(input.worktrees.map((w) => [w.id, w.branch || basename(w.path)]));
  const name = (id: string) => {
    if (isSource(id)) return SOURCE_NAME[id.slice(4) as SourceKind];
    const n = everyone.get(id);
    if (!n) return "a terminal";
    // Outside the filter: say where it is.
    return nodes.has(id) ? n.title : `${n.title} in ${wtName.get(n.worktreeId ?? "") ?? "another worktree"}`;
  };
  /** In the drawing: a source, or a node inside the filter. */
  const shown = (id: string) => isSource(id) || nodes.has(id);

  /** Adds the interaction edge (or finds the structural one) and returns its id and direction. */
  const relate = (type: EdgeType, from: string, to: string, at: number, label?: string) => {
    const along = type === "closed" || type === "read" ? undefined : structural(from, to);
    if (along) {
      const e = edges.get(along)!;
      e.lastAt = Math.max(e.lastAt, at);
      return { edge: along, reverse: e.from !== from };
    }
    return { edge: edge(type, from, to, at, label).id, reverse: false };
  };

  // Messages: kept by the daemon across restarts, so they are the record of "messaged".
  const msgs = [...input.messages].sort((a, b) => Number(a.createdAtUnixMs - b.createdAtUnixMs));
  // The user's messages (`aven` outside a terminal) come from and go to You.
  const you = sourceId("you");
  const known = (id: string) => id === you || everyone.has(id);
  for (const m of msgs) {
    if (m.type === OrchestrationMessageType.SYSTEM) continue;
    const from = m.fromUser ? you : nodeOf(m.fromSessionId, m.fromAgentId);
    const to = m.toUser ? you : nodeOf(m.toSessionId, m.toAgentId);
    if (!from || !to || from === to || !known(from) || !known(to)) continue;
    if (!nodes.has(from) && !nodes.has(to)) continue;
    const at = Number(m.createdAtUnixMs);
    // Both ends drawn: an edge; one outside the filter: only the activity of the one inside.
    const both = shown(from) && shown(to);
    if (both && (from === you || to === you)) sources.add("you");
    const r = both ? relate("messaged", from, to, at) : { edge: undefined, reverse: false };
    const text = `${name(from)} ${messageVerb[m.type] ?? "messaged"} ${to === you ? "you" : name(to)}${m.subject ? `: ${m.subject}` : ""}`;
    const a: Activity = { id: m.id, at, text, edge: r.edge, reverse: r.reverse };
    log(from, a);
    log(to, a);
  }

  for (const it of input.interactions) {
    const src = sourceOf(it);
    const from = src === "agent" ? nodeOf(it.callerSessionId, it.callerAgentId) : sourceId(src);
    const to = nodeOf(it.targetSessionId, it.targetAgentId);
    const at = Number(it.atUnixMs);
    if (!from || !to || from === to) continue;
    if (!isSource(from) && !everyone.has(from)) continue;
    if (!everyone.has(to)) continue;
    const both = shown(from) && nodes.has(to);
    if (!nodes.has(to) && !nodes.has(from)) continue;
    if (src !== "agent" && both) sources.add(src);
    let type: EdgeType;
    let text: string;
    switch (it.verb) {
      case InteractionVerb.OPENED:
        type = "opened";
        text = `${name(from)} opened ${name(to)}`;
        break;
      case InteractionVerb.TYPED:
        type = "typed";
        text = `${name(from)} typed into ${name(to)}`;
        break;
      case InteractionVerb.MESSAGED:
        type = "messaged";
        text = `${name(from)} ${messageVerb[it.messageType] ?? "messaged"} ${name(to)}${it.preview ? `: ${it.preview}` : ""}`;
        break;
      case InteractionVerb.READ_SCREEN:
        type = "read";
        text = `${name(from)} read the screen of ${name(to)}`;
        break;
      case InteractionVerb.CLOSED:
        type = "closed";
        text = `${name(from)} closed ${name(to)}`;
        break;
      case InteractionVerb.STOPPED:
        type = "closed";
        text = `${name(from)} stopped ${name(to)}`;
        break;
      default:
        continue;
    }
    const label = isSource(from) ? edgeVerb[type] : undefined;
    const r = both ? relate(type, from, to, at, label) : { edge: undefined, reverse: false };
    if (r.edge) pulses.set(it.id, { edge: r.edge, reverse: r.reverse });
    // Messages already logged from the message list.
    if (it.verb === InteractionVerb.MESSAGED && it.messageId && msgs.some((m) => m.id === it.messageId)) continue;
    const a: Activity = { id: it.id, at, text, edge: r.edge, reverse: r.reverse };
    log(from, a);
    log(to, a);
  }
  for (const list of activity.values()) list.sort((a, b) => b.at - a.at);

  const order: SourceKind[] = ["you", "telegram", "assistant"];
  const all: GraphNode[] = [];
  for (const k of order) {
    if (!sources.has(k)) continue;
    all.push({
      id: sourceId(k),
      kind: k,
      title: SOURCE_NAME[k],
      kindName: k === "you" ? "You, in the app or the aven command" : k === "telegram" ? "Your phone" : "Aven assistant",
      mark: k,
      state: "source",
      lastMessage: activity.get(sourceId(k))?.[0]?.text ?? "",
      openedBy: { node: sourceId(k), how: "opened" },
      ended: false,
      failed: false,
      closedOnPurpose: false,
      createdAt: 0,
    });
  }
  // Activity is the freshest "last message" for nodes that have none of their own.
  for (const n of nodes.values()) {
    if (!n.lastMessage) n.lastMessage = activity.get(n.id)?.[0]?.text ?? "";
    all.push(n);
  }
  const used = new Set(all.map((n) => n.worktreeId).filter(Boolean));
  return {
    nodes: all,
    edges: [...edges.values()].filter((e) => all.some((n) => n.id === e.from) && all.some((n) => n.id === e.to)),
    worktrees: input.worktrees.filter((w) => used.has(w.id)),
    activity,
    pulses,
  };
}

const edgeVerb: Partial<Record<EdgeType, string>> = { typed: "typed into", read: "read screen", opened: "opened", closed: "closed" };

/** Telegram, Ask Aven and the user's CLI outside a terminal (You) are sources; "agent": a terminal through the CLI. */
function sourceOf(it: Interaction): SourceKind | "agent" {
  switch (it.source) {
    case InteractionSource.TELEGRAM:
      return "telegram";
    case InteractionSource.ASSISTANT:
      return "assistant";
    case InteractionSource.USER:
      return "you";
  }
  return "agent";
}

/** Words for one relation, for the list view and accessible names. */
export function relationWords(e: GraphEdge, name: (id: string) => string, side: "from" | "to"): string {
  const other = name(side === "from" ? e.to : e.from);
  switch (e.type) {
    case "coordinates":
      return side === "from" ? `coordinates ${other}` : `worker of ${other}`;
    case "opened":
      return side === "from" ? `opened ${other}` : `opened by ${other}`;
    case "typed":
      return side === "from" ? `typed into ${other}` : `typed into by ${other}`;
    case "messaged":
      return side === "from" ? `messaged ${other}` : `messaged by ${other}`;
    case "read":
      return side === "from" ? `read the screen of ${other}` : `screen read by ${other}`;
    case "closed":
      return side === "from" ? `closed ${other}` : `closed by ${other}`;
  }
}
