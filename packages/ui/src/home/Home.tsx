import { useEffect, useRef, useState, type ReactNode } from "react";
import { AgentStatus, ChecksState, MachineState, PullRequestState, ReviewDecision, type Agent, type BoardItem, type Project } from "@aven/protocol";
import { iconOf, ProjectIcon } from "../projectIcon/index.js";
import { RestartActions, agentEnded } from "../agents/Restart.js";
import { clockTime } from "../ConnectionBanner.js";
import type { ConnectionStatus } from "../connection.js";
import { connectFailed, HOST, remoteLink, type MachineEntry, type RemoteLink } from "../fleet.js";
import { useAddProject } from "../addProject/context.js";
import { KindIcon } from "../kinds/kindIcons.js";
import { ICON } from "../icons.js";
import { machineDot, machineStateText } from "../machines.js";
import { machineWidePlace, worktreeLabel } from "../model.js";
import { projectWorktrees, sortedProjects } from "../nav.js";
import { useRovingRows } from "../primitives/rovingRows.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import type { Store, StoreState } from "../store.js";
import type { View } from "../view.js";
import { ItemIcon } from "../board/icons.js";
import { blocksName, boardName, byUrgency, openCounts, priorityLabel, since, waitsOnUser } from "../board/model.js";
import { useActivityClock } from "../worktreeActivity.js";
import { agentName, listNames } from "./names.js";
import { SessionsTable } from "./SessionsTable.js";
import "./home.css";

/** Something waiting on the user, opened with its number key on Home. */
export interface NeedsItem {
  key: string;
  /** ended: an agent the last daemon restart ended, to resume or restart. */
  kind: "input" | "checks" | "review" | "ended" | "board";
  machine: string;
  worktreeId: string;
  sessionId?: string;
  agent?: Agent;
  /** The agent's kind id, for its mark (input and ended items). */
  agentKind?: string;
  title: string;
  detail: string;
  /** The board item (kind board): something only the user can settle that someone waits for. */
  item?: BoardItem;
  /** Who or what waits for the item. */
  blocks?: string;
  /** From a machine that is not connected now: its last known state. */
  stale: boolean;
}

/**
 * The machines whose state Home and the sidebar show: connected ones, and the
 * ones that were connected and keep their last known state (the host while
 * the link to its daemon is down, a remote that dropped).
 */
export function shownEntries(entries: MachineEntry[]): MachineEntry[] {
  return entries.filter((e) => e.state.client || e.state.listed.size > 0);
}

/**
 * Agents waiting for input, then open PRs with failing checks or changes
 * requested, then board items that block someone (board/model.ts
 * waitsOnUser; the rest stay on their boards), then agents the last daemon
 * restart ended (still in their worktree), on every machine Home shows (shownEntries). The sidebar's Home
 * badge counts the same list.
 */
export function needsYou(entries: MachineEntry[], machineLabel: (id: string) => string): NeedsItem[] {
  const multi = entries.length > 1;
  const where = (e: MachineEntry, worktreeId: string, agent?: Agent) => {
    const wt = e.state.worktrees.get(worktreeId);
    const p = wt ? e.state.projects.get(wt.projectId) : undefined;
    const place = wt ? `${p?.name ?? "project"} / ${worktreeLabel(wt, p?.name)}` : machineWidePlace(agent);
    return multi ? `${place} · ${machineLabel(e.id)}` : place;
  };
  const input = entries.flatMap((e) =>
    [...e.state.agents.values()]
      .filter((a) => a.status === AgentStatus.NEEDS_INPUT)
      .map(
        (a): NeedsItem => ({
          key: `input/${e.id}/${a.id}`,
          kind: "input",
          machine: e.id,
          worktreeId: a.worktreeId,
          sessionId: a.sessionId,
          agentKind: a.kind,
          title: `${agentName(a, e.state.agentKinds ?? undefined)} needs input`,
          detail: [where(e, a.worktreeId, a), a.statusDetail].filter(Boolean).join(" · "),
          stale: !e.state.client,
        }),
      ),
  );
  const prs = entries.flatMap((e) =>
    [...e.state.prs.entries()].flatMap(([worktreeId, entry]): NeedsItem[] => {
      const pr = entry.pullRequest;
      if (!pr || pr.state !== PullRequestState.OPEN || !e.state.worktrees.has(worktreeId)) return [];
      const out: NeedsItem[] = [];
      const stale = !e.state.client;
      if (pr.checksState === ChecksState.FAILURE) {
        out.push({
          key: `checks/${e.id}/${worktreeId}`,
          kind: "checks",
          machine: e.id,
          worktreeId,
          title: `#${pr.number} checks failing`,
          detail: `${where(e, worktreeId)} · ${pr.checksFailed} of ${pr.checksTotal} failed`,
          stale,
        });
      }
      if (pr.reviewDecision === ReviewDecision.CHANGES_REQUESTED) {
        out.push({ key: `review/${e.id}/${worktreeId}`, kind: "review", machine: e.id, worktreeId, title: `#${pr.number} changes requested`, detail: where(e, worktreeId), stale });
      }
      return out;
    }),
  );
  const board = entries
    .flatMap((e) => [...e.state.boardItems.values()].filter(waitsOnUser).map((item) => ({ e, item })))
    .sort((a, b) => byUrgency(a.item, b.item))
    .map(
      ({ e, item }): NeedsItem => ({
        key: `board/${e.id}/${item.id}`,
        kind: "board",
        machine: e.id,
        worktreeId: "",
        item,
        blocks: blocksName(e.state, item),
        title: item.title,
        detail: [boardName(e.state, item.projectId), multi ? machineLabel(e.id) : ""].filter(Boolean).join(" · "),
        stale: !e.state.client,
      }),
    );
  const ended = entries.flatMap((e) =>
    [...e.state.agents.values()]
      .filter((a) => a.endedByRestart && agentEnded(a) && (a.instant || e.state.worktrees.has(a.worktreeId)))
      .map(
        (a): NeedsItem => ({
          key: `ended/${e.id}/${a.id}`,
          kind: "ended",
          machine: e.id,
          worktreeId: a.worktreeId,
          agent: a,
          agentKind: a.kind,
          title: `${agentName(a, e.state.agentKinds ?? undefined)} ended by restart`,
          detail: [where(e, a.worktreeId, a), a.prompt ? `“${a.prompt.split("\n")[0]}”` : ""].filter(Boolean).join(" · "),
          stale: !e.state.client,
        }),
      ),
  );
  return [...input, ...prs, ...board, ...ended];
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The Needs you list in words, for the sidebar's Home badge (its accessible
 * name and tooltip): "Needs you: 2 agents waiting for input, 1 pull request".
 */
export function needsLabel(items: NeedsItem[]): string {
  const input = items.filter((n) => n.kind === "input").length;
  const prs = new Set(items.filter((n) => n.kind === "checks" || n.kind === "review").map((n) => `${n.machine}/${n.worktreeId}`)).size;
  const ended = items.filter((n) => n.kind === "ended").length;
  const board = items.filter((n) => n.kind === "board").length;
  const parts = [
    input ? plural(input, "agent waiting for input", "agents waiting for input") : "",
    prs ? plural(prs, "pull request", "pull requests") : "",
    board ? plural(board, "board item", "board items") : "",
    ended ? plural(ended, "agent ended by restart", "agents ended by restart") : "",
  ].filter(Boolean);
  return `Needs you: ${parts.join(", ")}`;
}

/** True when a bare key press belongs to a field or a terminal, not to the page. */
function typing(el: Element | null): boolean {
  return !!el && (el.matches("input, textarea, select, [contenteditable=''], [contenteditable='true']") || !!el.closest(".xterm, .monaco-editor, [role='menu'], [role='dialog']"));
}

/**
 * Home: what needs the user, a line per project, every agent, machine
 * status, forwards and knowledge waiting. While the link to the daemon is
 * down it shows the last known state, as of when the link was lost, the
 * same state the sidebar and the banner keep.
 */
export function Home({
  entries,
  hostState,
  status,
  lostAt = null,
  machineLabel,
  storeOf,
  knowledgeCount,
  onView,
  onOpenSession,
  onRestartAgent,
  onOpenWorktree,
  onOpenBoard,
  onOpenPr,
  forwards,
}: {
  entries: MachineEntry[];
  hostState: StoreState;
  status: ConnectionStatus;
  /** When the link to the host daemon was lost (useLostAt); null while connected. */
  lostAt?: number | null;
  machineLabel: (machineId: string) => string;
  storeOf: (machineId: string) => Store;
  knowledgeCount: number;
  onView: (v: View) => void;
  onOpenSession: (machineId: string, worktreeId: string, sessionId: string) => void;
  /** Restart or resume an ended agent (Needs you, Sessions), then open it. */
  onRestartAgent?: (machineId: string, agentId: string, resume: boolean) => Promise<unknown>;
  onOpenWorktree: (machineId: string, worktreeId: string) => void;
  /** Opens a board; with an item, that item ready to answer. */
  onOpenBoard: (machineId: string, projectId: string, itemId?: string) => void;
  /** Opens the worktree with its context panel on the PR tab. */
  onOpenPr: (machineId: string, worktreeId: string) => void;
  /** The Forwarded ports card (it renders nothing when there are none). */
  forwards?: ReactNode;
}) {
  const shown = shownEntries(entries);
  const items = needsYou(shown, machineLabel);
  // Disconnected: what is on screen is the last known state, not "nothing".
  const lost = status.state !== "connected" && lostAt !== null ? lostAt : null;
  const links = remoteLinks(entries, hostState, status);
  // Remotes the host is connecting to: until they list, "nothing waiting" and "no agents" are not known.
  const connecting = [...links].filter(([, l]) => l.link === "connecting").map(([id]) => machineLabel(id));
  // A connected machine whose agents or PRs have not listed yet (a failing listing is retried): "nothing waiting" is not known.
  const listing = shown.some((e) => e.state.client && !(e.state.listed.has("agents") && e.state.listed.has("prs")));
  const retry = (id: string) => {
    storeOf(HOST).connectMachine(id).catch(() => {}); // the machine's state says how it went
  };

  const open = (n: NeedsItem) => {
    if (n.item) onOpenBoard(n.machine, n.item.projectId, n.item.id);
    else if (n.kind === "input" && n.sessionId) onOpenSession(n.machine, n.worktreeId, n.sessionId);
    else if (n.kind === "input" || n.kind === "ended") {
      if (n.worktreeId) onOpenWorktree(n.machine, n.worktreeId);
    } else onOpenPr(n.machine, n.worktreeId);
  };
  // One-key open: 1..9 opens the matching "Needs you" item.
  const latest = useRef({ items, open });
  latest.current = { items, open };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !/^Digit[1-9]$/.test(e.code) || typing(document.activeElement)) return;
      const n = latest.current.items[Number(e.code.slice(5)) - 1];
      if (!n) return;
      e.preventDefault();
      latest.current.open(n);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  return (
    <div className="page home">
      <NeedsYou items={items} status={status} lostAt={lost} loaded={shown.length > 0} listing={listing} connecting={connecting} onOpen={open} onRestart={onRestartAgent} boards={<OpenBoards entries={shown} machineLabel={machineLabel} onOpen={onOpenBoard} />} />

      <div className="home-grid">
        <div className="home-main">
          <section className="panel" aria-labelledby="home-projects-h">
            <div className="panel-head">
              <h2 id="home-projects-h">Projects</h2>
              <button type="button" className="link" onClick={() => onView({ kind: "projects" })}>
                All projects
              </button>
            </div>
            <HomeProjects entries={shown} links={links} status={status} machineLabel={machineLabel} onOpenWorktree={onOpenWorktree} onRetry={retry} />
          </section>
        </div>
        <aside className="home-side" aria-label="Status">
          <MachinesCard hostState={hostState} status={status} machineLabel={machineLabel} onMachines={() => onView({ kind: "machines" })} />
          {forwards}
          <section className="panel" aria-labelledby="home-knowledge-h">
            <div className="panel-head">
              <h2 id="home-knowledge-h">Knowledge</h2>
              <button type="button" className="link" aria-label="Open Knowledge" onClick={() => onView({ kind: "knowledge" })}>
                Open
              </button>
            </div>
            <p className="stat">
              <span className="stat-num">{knowledgeCount}</span> {knowledgeCount === 1 ? "candidate" : "candidates"} waiting for review
            </p>
          </section>
        </aside>
      </div>
      <SessionsTable entries={shown} connecting={connecting} machineLabel={machineLabel} storeOf={storeOf} onOpen={onOpenSession} onRestart={onRestartAgent} />
    </div>
  );
}

function NeedsYou({
  items,
  status,
  lostAt,
  loaded,
  listing,
  connecting,
  onOpen,
  onRestart,
  boards,
}: {
  items: NeedsItem[];
  status: ConnectionStatus;
  /** Set while disconnected: the time the list dates from. */
  lostAt: number | null;
  /** Some machine's state was ever loaded (live or last known). */
  loaded: boolean;
  /** Some connected machine's agents or PRs are still listing. */
  listing: boolean;
  /** Names of the remotes the host is connecting to: what waits there is not known yet. */
  connecting: string[];
  onOpen: (n: NeedsItem) => void;
  onRestart?: (machineId: string, agentId: string, resume: boolean) => Promise<unknown>;
  /** Links to the boards with open items, under the list. */
  boards: ReactNode;
}) {
  const now = useActivityClock();
  const roving = useRovingRows<HTMLOListElement>();
  const [busy, setBusy] = useState<string | null>(null);
  const restart = (n: NeedsItem, resume: boolean) => {
    if (!onRestart || !n.agent) return;
    setBusy(n.key);
    void onRestart(n.machine, n.agent.id, resume).finally(() => setBusy(null));
  };
  // Nothing ever loaded: no claim about what is waiting.
  const empty = !loaded
    ? status.state === "connecting"
      ? null
      : "Not connected to the Aven daemon, so Aven cannot tell what is waiting."
    : lostAt !== null
      ? `Nothing was waiting on you when the connection dropped at ${clockTime(lostAt)}.`
      : "Nothing is waiting on you.";
  return (
    <section className={`needs-you ${items.length ? "has-items" : ""}`} aria-labelledby="needs-h">
      <div className="needs-head">
        <h2 id="needs-h">
          Needs you{items.length ? <span className="badge attention">{items.length}</span> : null}
        </h2>
        {lostAt !== null && items.length ? <span className="muted small">Last known state, as of {clockTime(lostAt)}</span> : null}
      </div>
      {items.length === 0 ? (
        empty === null ? (
          <LoadingState label="Connecting…" />
        ) : listing && lostAt === null ? (
          <LoadingState label="Loading agents…" />
        ) : connecting.length > 0 && lostAt === null ? (
          <LoadingState label={`Connecting to ${listNames(connecting)}…`} />
        ) : (
          <EmptyState>{empty}</EmptyState>
        )
      ) : (
        <ol className="needs-list" {...roving}>
          {items.map((n, i) => (
            <li key={n.key} className={n.kind === "ended" ? "needs-ended" : undefined} data-row={n.key}>
              <button type="button" className={`needs-item needs-${n.kind}`} data-row-focus="" tabIndex={-1} aria-keyshortcuts={i < 9 ? String(i + 1) : undefined} onClick={() => onOpen(n)}>
                {i < 9 ? (
                  <kbd className="needs-key" aria-hidden>
                    {i + 1}
                  </kbd>
                ) : null}
                <span className="needs-text">
                  <span className="needs-title">
                    <StatusMark status={n.kind === "input" || n.kind === "board" ? AgentStatus.NEEDS_INPUT : AgentStatus.ERROR} small decorative />
                    {n.item ? <ItemIcon item={n.item} /> : null}
                    {n.agentKind ? <KindIcon kind={n.agentKind} size={ICON.sm} /> : null}
                    <span className="ellipsis">{n.title}</span>
                  </span>
                  <span className="needs-detail ellipsis">
                    {n.item ? `Blocks ${n.blocks} · ${priorityLabel(n.item.priority)} · ${since(n.item.createdAtUnixMs, now)} · ` : ""}
                    {n.detail}
                    {n.stale && lostAt === null ? " · last known" : ""}
                  </span>
                </span>
              </button>
              {n.kind === "ended" && n.agent && onRestart && !n.stale ? (
                <RestartActions agent={n.agent} name={n.title.replace(/ ended by restart$/, "")} busy={busy === n.key} tabbable={false} resumeFirst onRestart={(resume) => restart(n, resume)} />
              ) : null}
            </li>
          ))}
        </ol>
      )}
      {boards}
    </section>
  );
}

/** What waits on the boards beyond Needs you: a link and a count per board with open items, "no project" last. */
function OpenBoards({ entries, machineLabel, onOpen }: { entries: MachineEntry[]; machineLabel: (id: string) => string; onOpen: (machineId: string, projectId: string) => void }) {
  const multi = entries.length > 1;
  const boards = entries.flatMap((e) => {
    const n = openCounts(e.state);
    return [...sortedProjects(e.state).map((p) => ({ id: p.id, name: p.name })), { id: "", name: "no project" }]
      .filter((b) => n.has(b.id))
      .map((b) => ({ ...b, machine: e.id, name: multi ? `${b.name} (${machineLabel(e.id)})` : b.name, count: n.get(b.id)! }));
  });
  if (boards.length === 0) return null;
  return (
    <p className="needs-boards">
      Open on boards:
      {boards.map((b) => (
        <button key={`${b.machine}/${b.id}`} type="button" className="link" aria-label={`Open board: ${b.name}, ${b.count} ${b.count === 1 ? "item" : "items"}`} onClick={() => onOpen(b.machine, b.id)}>
          {b.name} {b.count}
        </button>
      ))}
    </p>
  );
}

/**
 * One line per project (name, then what is waiting, worktrees, agents and open
 * PRs); the sidebar holds the worktree tree. Grouped by machine when more than
 * one is shown. One roving list: a single Tab stop, arrows between projects.
 */
function HomeProjects({
  entries,
  links,
  status,
  machineLabel,
  onOpenWorktree,
  onRetry,
}: {
  entries: MachineEntry[];
  links: Map<string, MachineLink>;
  status: ConnectionStatus;
  machineLabel: (id: string) => string;
  onOpenWorktree: (machineId: string, worktreeId: string) => void;
  onRetry: (machineId: string) => void;
}) {
  const addProject = useAddProject();
  const roving = useRovingRows<HTMLDivElement>();
  // Remotes being connected that have no last known state: a group each, saying so. One whose connection failed
  // and that has nothing to show gets none: the Machines card says so, without a red block on every Home.
  const shownIds = new Set(entries.map((e) => e.id));
  const placeholders = [...links].filter(([id, l]) => !shownIds.has(id) && l.link === "connecting");
  if (entries.length === 0) {
    return status.state === "connecting" ? <LoadingState label="Connecting…" /> : <EmptyState>Not connected to the Aven daemon.</EmptyState>;
  }
  const multi = entries.length + placeholders.length > 1;
  const failure = (id: string) => {
    const l = links.get(id);
    return l?.link === "failed" ? <ErrorState message={connectFailed(machineLabel(id), l.detail)} onRetry={() => onRetry(id)} /> : null;
  };
  return (
    <div className="home-projects-groups" {...roving}>
      {entries.map((e) => {
        const projects = sortedProjects(e.state);
        const link = links.get(e.id)?.link ?? "live";
        const body = link === "connecting" && !e.state.listed.has("projects") ? (
          <LoadingState className="group-loading" label="Connecting…" />
        ) : !e.state.listed.has("projects") && !e.state.errors.projects ? (
          <LoadingState label="Loading projects…" />
        ) : e.state.errors.projects ? (
          <ErrorState message={e.state.errors.projects} />
        ) : projects.length === 0 ? (
          <EmptyState
            title="No projects yet"
            action={
              e.state.client ? (
                <button type="button" className="btn primary" onClick={() => addProject(e.id)}>
                  Add project…
                </button>
              ) : undefined
            }
          >
            <p>Add a git repository on {machineLabel(e.id)}. Its worktrees, terminals and agents show up in the sidebar.</p>
          </EmptyState>
        ) : (
          <ul className="home-projects">
            {projects.map((p) => (
              <ProjectRow key={p.id} machine={e.id} state={e.state} project={p} onOpenWorktree={onOpenWorktree} />
            ))}
          </ul>
        );
        return multi ? (
          <section key={e.id} className="machine-group" aria-label={`Projects on ${machineLabel(e.id)}`}>
            <GroupHead name={machineLabel(e.id)} link={link} stale={!e.state.client} />
            {failure(e.id)}
            {body}
          </section>
        ) : (
          <div key={e.id}>
            {failure(e.id)}
            {body}
          </div>
        );
      })}
      {placeholders.map(([id]) => (
        <section key={id} className="machine-group" aria-label={`Projects on ${machineLabel(id)}`}>
          <h3>{machineLabel(id)}</h3>
          <LoadingState className="group-loading" label="Connecting…" />
        </section>
      ))}
    </div>
  );
}

/** A machine group's heading: its name, then "· connecting…" with the connecting ring, or "· last known". */
function GroupHead({ name, link, stale }: { name: string; link: RemoteLink; stale: boolean }) {
  return (
    <h3>
      {name}
      {link === "connecting" ? (
        <span className="group-note group-conn">
          {" · "}
          <span className="dot connecting" aria-hidden />
          connecting…
        </span>
      ) : stale ? (
        <span className="group-note"> · last known</span>
      ) : null}
    </h3>
  );
}

/** A remote's connection, as Home shows it. */
interface MachineLink {
  link: RemoteLink;
  /** Why the last attempt failed (the machine's state detail). */
  detail: string;
}

/** Every remote machine's link (remoteLink), by id; the host is not in it (its link has the banner). */
function remoteLinks(entries: MachineEntry[], hostState: StoreState, status: ConnectionStatus): Map<string, MachineLink> {
  const out = new Map<string, MachineLink>();
  const linked = status.state === "connected";
  for (const m of [...hostState.machines.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const e = entries.find((x) => x.id === m.id);
    out.set(m.id, { link: remoteLink(m, e?.state, linked), detail: m.stateDetail });
  }
  return out;
}

/** A project's line: opens its main checkout (the first worktree when it has none). */
function ProjectRow({ machine, state, project, onOpenWorktree }: { machine: string; state: StoreState; project: Project; onOpenWorktree: (machineId: string, worktreeId: string) => void }) {
  const wts = projectWorktrees(state, project.id);
  const ids = new Set(wts.map((w) => w.id));
  const agents = [...state.agents.values()].filter((a) => ids.has(a.worktreeId));
  const waiting = agents.filter((a) => a.status === AgentStatus.NEEDS_INPUT).length;
  const running = agents.filter((a) => a.status !== AgentStatus.DONE && a.status !== AgentStatus.ERROR).length;
  const prs = wts.filter((w) => state.prs.get(w.id)?.pullRequest?.state === PullRequestState.OPEN).length;
  const target = wts.find((w) => w.isMain) ?? wts[0];
  const facts = [plural(wts.length, "worktree", "worktrees"), running ? plural(running, "agent", "agents") : "", prs ? plural(prs, "open PR", "open PRs") : ""].filter(Boolean).join(" · ");
  return (
    <li data-row={`${machine}/${project.id}`}>
      <button type="button" className="home-project" data-row-focus="" tabIndex={-1} onClick={() => target && onOpenWorktree(machine, target.id)}>
        <ProjectIcon {...iconOf(project)} />
        <span className="project-name ellipsis">{project.name}</span>
        {waiting ? (
          <span className="project-waiting">
            <StatusMark status={AgentStatus.NEEDS_INPUT} small decorative />
            {waiting} waiting
          </span>
        ) : null}
        <span className="project-facts muted">{facts}</span>
      </button>
    </li>
  );
}

function MachinesCard({
  hostState,
  status,
  machineLabel,
  onMachines,
}: {
  hostState: StoreState;
  status: ConnectionStatus;
  machineLabel: (id: string) => string;
  onMachines: () => void;
}) {
  const linked = status.state === "connected";
  const remotes = [...hostState.machines.values()].sort((a, b) => a.name.localeCompare(b.name));
  const up = remotes.filter((m) => m.state === MachineState.CONNECTED).length + 1;
  return (
    <section className="panel" aria-labelledby="home-machines-h">
      <div className="panel-head">
        <h2 id="home-machines-h">Machines</h2>
        {/* Disconnected, the remotes' states are unknown: no count that could be wrong. */}
        <span className="muted small">{linked ? `${up} of ${remotes.length + 1} connected` : "not connected"}</span>
        <button type="button" className="link" aria-label="Manage machines" onClick={onMachines}>
          Manage
        </button>
      </div>
      <ul className="machine-status">
        <li>
          <span className={`dot ${status.state}`} aria-hidden />
          <span className="grow ellipsis">{machineLabel("")}</span>
          <span className="muted small">{linked ? "this computer" : status.state}</span>
        </li>
        {remotes.map((m) => (
          <li key={m.id}>
            <span className={`dot ${linked ? machineDot(m) : "idle"}`} aria-hidden />
            <span className="grow ellipsis">{m.name}</span>
            <span className="muted small ellipsis">{linked ? machineStateText(m) : "unknown"}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
