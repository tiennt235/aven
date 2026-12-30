import { AgentStatus, BoardClosedBy, BoardItemKind, BoardPriority, BoardSourceKind, type Agent, type BoardItem } from "@aven/protocol";
import { agentName } from "../home/names.js";
import { age, machineWidePlace, worktreeLabel } from "../model.js";
import type { StoreState } from "../store.js";

/** The fixed columns' keys; the user's columns use their BoardColumn id. */
export const INBOX = "";
export const DONE = "done";

export interface Column {
  /** INBOX, DONE or a BoardColumn id. */
  key: string;
  name: string;
  items: BoardItem[];
  /** How many it holds: for Done the whole history, more than items when only the newest are loaded. */
  count: number;
}

export const isOpen = (i: BoardItem): boolean => i.closedAtUnixMs === 0n;

/** Someone cannot go on until the user acts: these items join Home's Needs you. An answer or a hand-off ends the wait. */
export const waitsOnUser = (i: BoardItem): boolean => isOpen(i) && i.blocks !== "" && i.answer === "" && i.handedToAgentId === "";

/** Blocking first, then by priority, then the oldest. */
export function byUrgency(a: BoardItem, b: BoardItem): number {
  return Number(waitsOnUser(b)) - Number(waitsOnUser(a)) || rank(a) - rank(b) || Number(a.createdAtUnixMs - b.createdAtUnixMs) || a.id.localeCompare(b.id);
}
const rank = (i: BoardItem) => i.priority || BoardPriority.P2;

/** The open item on the same board that i is marked a duplicate of: the board shows them together until the user decides. */
export function sameAs(state: StoreState, i: BoardItem): BoardItem | undefined {
  const first = i.duplicateOf && isOpen(i) ? state.boardItems.get(i.duplicateOf) : undefined;
  // One level only: the daemon names the first item of a chain.
  return first && isOpen(first) && first.projectId === i.projectId && !first.duplicateOf ? first : undefined;
}

/** Inbox, the user's columns in order, Done. Items marked as the same point stand together in the first one's column, placed by the most urgent of them. */
export function boardColumns(state: StoreState, projectId: string): Column[] {
  const board = state.boards.get(projectId);
  const items = [...state.boardItems.values()].filter((i) => i.projectId === projectId);
  const open: BoardItem[] = [];
  const groups = new Map<string, BoardItem[]>();
  for (const i of items.filter(isOpen).sort(byUrgency)) {
    const id = (sameAs(state, i) ?? i).id;
    groups.set(id, [...(groups.get(id) ?? []), i]);
  }
  const columnOf = new Map<string, string>();
  for (const [id, group] of groups) {
    const first = group.find((i) => i.id === id)!;
    const oldest = group.filter((i) => i !== first).sort((a, b) => Number(a.createdAtUnixMs - b.createdAtUnixMs));
    for (const i of [first, ...oldest]) {
      open.push(i);
      columnOf.set(i.id, first.columnId);
    }
  }
  const named = board?.columns ?? [];
  const known = new Set(named.map((c) => c.id));
  const column = (key: string, name: string, list: BoardItem[]): Column => ({ key, name, items: list, count: list.length });
  const done = items.filter((i) => !isOpen(i)).sort((a, b) => Number(b.closedAtUnixMs - a.closedAtUnixMs));
  return [
    // A column that just went away: its items are in Inbox.
    column(INBOX, "Inbox", open.filter((i) => !known.has(columnOf.get(i.id)!))),
    ...named.map((c) => column(c.id, c.name, open.filter((i) => columnOf.get(i.id) === c.id))),
    { key: DONE, name: "Done", items: done, count: Math.max(board?.doneCount ?? 0, done.length) },
  ];
}

/** Open items per board, by project id. */
export function openCounts(state: StoreState): Map<string, number> {
  const n = new Map<string, number>();
  for (const i of state.boardItems.values()) if (isOpen(i)) n.set(i.projectId, (n.get(i.projectId) ?? 0) + 1);
  return n;
}

/** "aven board"; items with no project have their own. */
export const boardName = (state: StoreState, projectId: string): string => (projectId ? `${state.projects.get(projectId)?.name ?? "project"} board` : "No-project board");

export const kinds: { kind: BoardItemKind; label: string }[] = [
  { kind: BoardItemKind.ACTION, label: "Action" },
  { kind: BoardItemKind.DECISION, label: "Decision" },
  { kind: BoardItemKind.QUESTION, label: "Question" },
  { kind: BoardItemKind.FOLLOW_UP, label: "Follow-up" },
];
export const priorities = [BoardPriority.P1, BoardPriority.P2, BoardPriority.P3];

export const kindLabel = (k: BoardItemKind): string => kinds.find((x) => x.kind === k)?.label ?? "Action";
export const priorityLabel = (p: BoardPriority): string => `P${p || BoardPriority.P2}`;

/** An event's item: added and closed by GitHub, not by someone. */
export const fromEvent = (i: BoardItem): boolean => i.source?.kind === BoardSourceKind.PULL_REQUEST || i.source?.kind === BoardSourceKind.CI_RUN;
/** Items the user answers in words; an action is done, a follow-up started. */
export const wantsAnswer = (i: BoardItem): boolean => i.kind === BoardItemKind.DECISION || i.kind === BoardItemKind.QUESTION;

/** An agent that takes messages, now or once it has started. */
export const takesMessages = (a: Agent | undefined): a is Agent => !!a && a.kind !== "shell" && a.status !== AgentStatus.DONE && a.status !== AgentStatus.ERROR;

/** Longest agent name on a card, as the daemon cuts the ones it stores. */
const MAX_NAME = 40;

/**
 * An agent's name as it is now: an item is often added before the chat has its title, so the stored name can be
 * the first prompt. The stored one stays for an agent that is gone or has no title.
 */
export function nameNow(state: StoreState, agentId: string | undefined, stored = ""): string {
  const name = ((agentId && state.agents.get(agentId)?.title) || stored).trim();
  return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME - 1).trimEnd()}…` : name;
}

/** Who or what waits: an agent by its current name, or the words given. */
export const blocksName = (state: StoreState, i: BoardItem): string => (i.blocksAgentId ? nameNow(state, i.blocksAgentId, i.blocks) : i.blocks);

/** Who gets the answer, as the daemon picks them: who asked, whom it blocks, whom it was handed to. Unset: the answer closes the item. */
export function answersTo(state: StoreState, i: BoardItem): { agent: Agent; label: string } | undefined {
  const source = i.source;
  for (const [id, label] of [
    [source?.agentId, source?.label],
    [i.blocksAgentId, i.blocks],
    [i.handedToAgentId, i.handedToLabel],
  ]) {
    const agent = id ? state.agents.get(id) : undefined;
    if (takesMessages(agent)) return { agent, label: nameNow(state, id, label) || agentName(agent) };
  }
  return undefined;
}

/** Agents besides `to` whose own item was merged into this one: they get the answer too. */
export function alsoAnswers(state: StoreState, i: BoardItem, to?: Agent): string[] {
  const agents = new Map(i.merged.map((m) => [m.source?.agentId ?? "", nameNow(state, m.source?.agentId, m.source?.label)]));
  return [...agents].filter(([id]) => id !== to?.id && takesMessages(state.agents.get(id))).map(([, name]) => name);
}

/** "a", "a and b", "a, b and c". */
export const listed = (names: string[]): string => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** Running agents an item can go to: the project's first, then by name. */
export function chatsFor(state: StoreState, projectId: string): { agent: Agent; name: string; where: string }[] {
  return [...state.agents.values()]
    .filter(takesMessages)
    .map((agent) => {
      const wt = state.worktrees.get(agent.worktreeId);
      const p = wt ? state.projects.get(wt.projectId) : undefined;
      return { agent, name: agentName(agent, state.agentKinds ?? undefined), where: wt ? `${p?.name ?? "project"} / ${worktreeLabel(wt, p?.name)}` : machineWidePlace(agent), here: !!projectId && wt?.projectId === projectId };
    })
    .sort((a, b) => Number(b.here) - Number(a.here) || a.name.localeCompare(b.name));
}

/** "4m", or "now" in the first minute. */
export const since = (unixMs: bigint, now: number): string => (now - Number(unixMs) < 60_000 ? "now" : age(unixMs, now));

/** "today", else "Dec 27". */
export function day(unixMs: bigint, now: number): string {
  const d = new Date(Number(unixMs));
  return d.toDateString() === new Date(now).toDateString() ? "today" : d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** What a finished card says: what was decided, who closed it, when. */
export function closedFacts(i: BoardItem, now: number): string[] {
  const said = i.resolution.trim();
  if (i.mergedInto) return [said, day(i.closedAtUnixMs, now)];
  if (i.dismissed) return ["Dismissed by you", i.answerToAgentId ? `${i.answerToLabel} decides` : "", day(i.closedAtUnixMs, now)].filter(Boolean);
  const byEvent = i.closedBy === BoardClosedBy.EVENT;
  const verb = i.kind === BoardItemKind.DECISION ? "Decided " : i.kind === BoardItemKind.QUESTION ? "Answered " : "";
  return [
    byEvent ? `Closed itself${said ? `: ${said}` : ""}` : said ? `${verb}“${said}”` : "",
    byEvent ? "" : i.closedBy === BoardClosedBy.AGENT ? `closed by ${i.closedByLabel || "an agent"}` : "closed by you",
    day(i.closedAtUnixMs, now),
  ].filter(Boolean);
}
