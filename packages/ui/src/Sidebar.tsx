import { useEffect, useRef, useState, type CSSProperties, type DragEvent, type FocusEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  ArrowDownUp,
  Bot,
  ChevronRight,
  FolderTree,
  House,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Server,
  Settings,
  SquareKanban,
  Waypoints,
} from "lucide-react";
import { AgentStatus, MachineState, TransferState, type Agent, type Dispatch, type Project, type Worktree, type WorktreePullRequest } from "@aven/protocol";
import type { ConnectionStatus } from "./connection.js";
import { AvenMark } from "./brand/AvenMark.js";
import { DRAG_TYPE, getDragPayload, type DragPayload } from "./fileEnv.js";
import { NewWorktreeModal } from "./create/NewWorktreeModal.js";
import { workerStatus } from "./orchestration/Workers.js";
import { visibleEntries, workerRunning, worktreeTree } from "./orchestration/nesting.js";
import { describeError } from "./errors.js";
import { connectFailed, HOST, remoteLink, type RemoteLink } from "./fleet.js";
import { githubRepoUrl, iconOf, ProjectIcon } from "./projectIcon/index.js";
import { useOpenUrl } from "./openUrl.js";
import { useAddProject } from "./addProject/context.js";
import { useOpenProjectSetup } from "./create/ProjectSetup.js";
import { Icon, ICON } from "./icons.js";
import { machineDot, machineStateText } from "./machines.js";
import { agentStatusText, worktreeBranch, worktreeLabel } from "./model.js";
import { activityAge, activityFact, agentLines, useActivityClock, useMarkSeen, useSeenAgents, worktreeLead, type WorktreeLead } from "./worktreeActivity.js";
import { projectWorktrees, SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN, sortedProjects, type Nav } from "./nav.js";
import { moveFocus, useRoving } from "./primitives/focus.js";
import { EmptyState, ErrorState, LoadingState } from "./primitives/States.js";
import { PrBadge } from "./pr.js";
import { useOverlay } from "./overlay.js";
import { IconButton } from "./primitives/IconButton.js";
import { ContextMenu, MenuButton, MenuItem, MenuLabel, MenuSeparator, menuPoint } from "./primitives/Menu.js";
import { Popover } from "./primitives/Popover.js";
import { StatusMark } from "./primitives/StatusBadge.js";
import { openCounts } from "./board/model.js";
import { botName, type BotEntry } from "./bots/bots.js";
import "./bots/bots.css";
import { WorktreeLeadMark } from "./WorktreeLeadMark.js";
import { useTooltip } from "./primitives/Tooltip.js";
import type { Store, StoreState } from "./store.js";
import { TransfersPanel } from "./TransfersPanel.js";
import { destinationOf, type Destination, type View } from "./view.js";
import { ResizeHandle } from "./primitives/ResizeHandle.js";
import { carried, projectDrop, stepId, stepWorktree, worktreeDrop, type Drop } from "./sidebarOrder.js";
import { useTreeDrag, type DragItem, type TreeDragState } from "./treeDrag.js";

/**
 * The sidebar: Home with the count of agents that need you, Machines and
 * Agents, the selected machine's project and worktree tree, and a
 * bottom row with notifications, transfers, Settings (a gear) and the
 * workspace menu (the machine switcher).
 * Collapsed it is a 64px icon rail without the tree.
 */
export function Sidebar({
  nav,
  hostStore,
  hostState,
  store,
  state,
  machineLabel,
  needs,
  needsLabel,
  status,
  onView,
  onDropPath,
  tools,
  inbox,
  update,
  onCopyPath,
  onDeleteWorktree,
  onRemoveProject,
  bots = [],
  onStopBot,
}: {
  nav: Nav;
  hostStore: Store;
  hostState: StoreState;
  /** Store of the selected machine, null when it was never connected. */
  store: Store | null;
  state: StoreState | null;
  machineLabel: (machineId: string) => string;
  /** Home's Needs you items across all machines (agents and PRs alike), and that count in words. */
  needs: number;
  needsLabel: string;
  status: ConnectionStatus;
  onView: (v: View) => void;
  /** A file or folder from a Files view dropped on a machine: copy it there. */
  onDropPath?: (machineId: string, p: DragPayload) => void;
  /** Search and quick create, first in the bottom row. */
  tools?: ReactNode;
  /** The notification inbox, after the tools. */
  inbox?: ReactNode;
  /** The update pill (desktop), shown while an update downloads or waits. */
  update?: ReactNode;
  /** A worktree row's "Copy path". */
  onCopyPath?: (path: string) => void;
  /** A worktree row's "Delete worktree…" (not for a main checkout): the confirm dialog. */
  onDeleteWorktree?: ((w: Worktree) => void) | undefined;
  /** A project row's "Remove from Aven…": the confirm dialog (the folder stays on disk). */
  onRemoveProject?: ((p: Project) => void) | undefined;
  /** Running bots of every machine, listed under Agents (runningBots). */
  bots?: BotEntry[];
  /** A bot row's Stop; rejects with why not. */
  onStopBot?: ((machine: string, agentId: string) => Promise<void>) | undefined;
}) {
  const { view, machine, collapsed } = nav;
  const dest = destinationOf(view);
  const machineName = machineLabel(machine);
  const remote = machine ? hostState.machines.get(machine) : undefined;
  const conn: TreeConn = {
    link: machine ? remoteLink(remote, state, status.state === "connected") : "live",
    detail: remote?.stateDetail ?? "",
    retry: () => {
      if (remote) hostStore.connectMachine(remote.id).catch(() => {}); // the machine's state says how it went
    },
  };
  const go = (d: Destination) => onView({ kind: d });
  // Opening a worktree marks its finished agents seen (the row's check clears).
  useMarkSeen(view.kind === "worktree" ? view.worktreeId : undefined, state?.agents);

  return (
    <aside className={`sidebar ${collapsed ? "collapsed" : ""}`} aria-label="Sidebar">
      <div className="brand">
        <span className="brand-lockup">
          <AvenMark size={18} />
          <span className="brand-name">Aven</span>
        </span>
        <IconButton
          icon={collapsed ? PanelLeftOpen : PanelLeftClose}
          label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          className="sidebar-toggle"
          aria-keyshortcuts="Control+B Meta+B"
          onClick={nav.toggleSidebar}
        />
      </div>
      <div className="sidebar-scroll">
        <nav aria-label="Main" className="destinations">
          {/* Projects, Agents and Knowledge are reached from Home's cards, the palette and Cmd/Ctrl+2…4. */}
          <DestItem
            icon={House}
            label="Home"
            active={dest === "home"}
            collapsed={collapsed}
            count={needs}
            countLabel={needsLabel}
            attention
            onClick={() => go("home")}
          />
          <DestItem icon={Server} label="Machines" active={view.kind === "machines"} collapsed={collapsed} onClick={() => onView({ kind: "machines" })} />
          <DestItem
            icon={Bot}
            label="Agents"
            active={view.kind === "agents" || (collapsed && view.kind === "bot")}
            collapsed={collapsed}
            onClick={() => onView({ kind: "agents" })}
          />
          {collapsed || bots.length === 0 ? null : <BotRows bots={bots} view={view} machineLabel={machineLabel} onView={onView} onStop={onStopBot} />}
          {collapsed ? (
            <ProjectsItem
              nav={nav}
              active={dest === "projects"}
              onClick={() => go("projects")}
              flyout={<ProjectTree nav={nav} store={store} state={state} conn={conn} machineName={machineName} onView={onView} onCopyPath={onCopyPath} onDeleteWorktree={onDeleteWorktree} onRemoveProject={onRemoveProject} />}
            />
          ) : null}
        </nav>
        {collapsed && state ? <RailProjects state={state} view={view} machineName={machineName} onView={onView} /> : null}
        {collapsed ? null : (
          <ProjectsSection nav={nav} store={store} state={state} conn={conn} machineName={machineName} onView={onView} onCopyPath={onCopyPath} onDeleteWorktree={onDeleteWorktree} onRemoveProject={onRemoveProject} />
        )}
      </div>
      {onDropPath ? <DropTargets hostState={hostState} status={status} machineLabel={machineLabel} onDropPath={onDropPath} /> : null}
      <div className="sidebar-foot">
        {update}
        {tools}
        {inbox}
        <TransfersButton nav={nav} hostStore={hostStore} hostState={hostState} machineLabel={machineLabel} />
        {/* Settings sits in the bottom-left corner: first in the row, last (lowest) in the rail. */}
        <div className="foot-row">
          {collapsed ? null : <SettingsButton active={view.kind === "settings"} onClick={() => onView({ kind: "settings" })} />}
          <WorkspaceMenu nav={nav} hostState={hostState} status={status} machineLabel={machineLabel} />
          {collapsed ? <SettingsButton active={view.kind === "settings"} onClick={() => onView({ kind: "settings" })} /> : null}
        </div>
      </div>
      {collapsed || nav.narrow ? null : (
        <ResizeHandle
          edge="right"
          label="Resize sidebar"
          value={nav.sidebarWidth}
          min={SIDEBAR_MIN}
          max={SIDEBAR_MAX}
          initial={SIDEBAR_DEFAULT}
          onChange={nav.setSidebarWidth}
        />
      )}
    </aside>
  );
}

/** A destination row: icon, label and count; icon only (with a tooltip) when collapsed. */
function DestItem({
  icon,
  label,
  active,
  collapsed,
  count = 0,
  countLabel,
  attention,
  disabled,
  onClick,
}: {
  icon: typeof House;
  label: string;
  active: boolean;
  collapsed: boolean;
  count?: number;
  /** The count in words, e.g. "2 agents need you": its accessible name and tooltip. */
  countLabel?: string;
  attention?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { anchorProps, tooltip } = useTooltip<HTMLButtonElement>(collapsed ? label : "", false);
  return (
    <>
      <button
        {...anchorProps}
        type="button"
        className={`nav-row dest ${active ? "active" : ""}`}
        aria-current={active ? "page" : undefined}
        disabled={disabled}
        onClick={onClick}
      >
        <span className="glyph" aria-hidden>
          <Icon icon={icon} size={ICON.nav} />
        </span>
        <span className="nav-label grow">{label}</span>
        {count > 0 ? " " : null}
        {count > 0 ? (
          <span className={`badge ${attention ? "attention" : "count"}`} title={countLabel} role="img" aria-label={countLabel}>
            {count}
          </span>
        ) : null}
      </button>
      {tooltip}
    </>
  );
}


/**
 * The rail's projects (collapsed sidebar only): one icon per project of the
 * selected machine, under the Projects icon. A click opens the project's
 * main checkout; the project of the open worktree is marked like an active
 * row. The name is the button's name and tooltip.
 */
function RailProjects({ state, view, machineName, onView }: { state: StoreState; view: View; machineName: string; onView: (v: View) => void }) {
  const projects = sortedProjects(state);
  if (projects.length === 0) return null;
  const current = view.kind === "worktree" ? state.worktrees.get(view.worktreeId)?.projectId : undefined;
  return (
    <ul className="rail-projects" aria-label={`Projects on ${machineName}`}>
      {projects.map((p) => {
        const main = projectWorktrees(state, p.id).find((w) => w.isMain);
        return (
          <li key={p.id}>
            <RailProject
              project={p}
              active={current === p.id}
              disabled={!main}
              onClick={() => main && onView({ kind: "worktree", worktreeId: main.id })}
            />
          </li>
        );
      })}
    </ul>
  );
}

function RailProject({ project, active, disabled, onClick }: { project: Project; active: boolean; disabled: boolean; onClick: () => void }) {
  const name = project.name;
  const { anchorProps, tooltip } = useTooltip<HTMLButtonElement>(name, false);
  return (
    <>
      <button
        {...anchorProps}
        type="button"
        className={`nav-row dest rail-project ${active ? "active" : ""}`}
        aria-current={active ? "true" : undefined}
        aria-label={name}
        disabled={disabled}
        onClick={onClick}
      >
        <ProjectIcon {...iconOf(project)} size={ICON.lg} />
      </button>
      {tooltip}
    </>
  );
}

/**
 * The rail's Projects icon (collapsed sidebar only): hovering or focusing it
 * shows the tree in a flyout beside the rail, so worktrees stay a click
 * away; Tab moves from the button into the flyout, Escape closes it and
 * returns to the button. Clicking opens the Projects page.
 */
function ProjectsItem({ nav, active, onClick, flyout }: { nav: Nav; active: boolean; onClick: () => void; flyout: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  useOverlay(panel, open && flyout !== null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Closed with Escape: focus going back to the button does not reopen it. */
  const dismissed = useRef(false);

  const show = () => {
    if (timer.current) clearTimeout(timer.current);
    if (button.current) setTop(button.current.getBoundingClientRect().top);
    setOpen(true);
  };
  // A short grace period so the pointer can cross from the rail into the flyout.
  const hideSoon = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(false), 150);
  };
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  useEffect(() => {
    if (!flyout) setOpen(false);
  }, [flyout]);

  const blur = (e: FocusEvent<HTMLDivElement>) => {
    if (root.current?.contains(e.relatedTarget as Node | null)) return;
    dismissed.current = false;
    setOpen(false);
  };

  return (
    <div
      ref={root}
      className="projects-item"
      onMouseEnter={flyout ? () => ((dismissed.current = false), show()) : undefined}
      onMouseLeave={flyout ? hideSoon : undefined}
      onFocus={flyout ? () => dismissed.current || show() : undefined}
      onBlur={flyout ? blur : undefined}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.preventDefault();
          e.stopPropagation();
          dismissed.current = true;
          setOpen(false);
          button.current?.focus();
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className={`nav-row dest ${active ? "active" : ""}`}
        aria-current={active ? "page" : undefined}
        aria-expanded={flyout ? open : undefined}
        aria-controls={flyout ? "projects-flyout" : undefined}
        onClick={onClick}
      >
        <span className="glyph" aria-hidden>
          <Icon icon={FolderTree} size={ICON.nav} />
        </span>
        <span className="nav-label grow">Projects</span>
      </button>
      {flyout && open ? (
        <div ref={panel} id="projects-flyout" className="projects-flyout" role="group" aria-label="Projects" style={{ top }}>
          {flyout}
        </div>
      ) : null}
    </div>
  );
}

/** The tree with its heading and Add project (expanded sidebar). */
function ProjectsSection({
  nav,
  store,
  state,
  conn,
  machineName,
  onView,
  onCopyPath,
  onDeleteWorktree,
  onRemoveProject,
}: {
  nav: Nav;
  store: Store | null;
  state: StoreState | null;
  conn: TreeConn;
  machineName: string;
  onView: (v: View) => void;
  onCopyPath?: ((path: string) => void) | undefined;
  onDeleteWorktree?: ((w: Worktree) => void) | undefined;
  onRemoveProject?: ((p: Project) => void) | undefined;
}) {
  const addProject = useAddProject();
  return (
    <section className="tree-section" aria-label={`Projects on ${machineName}`}>
      <div className="section-head">
        <h2 className="ellipsis">
          Projects<span className="section-sub"> · {machineName}</span>
          {/* The machine's connecting ring (its Machines mark) after its name: the word would not fit at 200px. */}
          {conn.link === "connecting" ? (
            <span className="section-conn" title={`${machineName} is connecting`}>
              <span className="dot connecting" aria-hidden />
              <span className="sr-only"> connecting</span>
            </span>
          ) : null}
        </h2>
        <IconButton icon={Plus} label="Add project" onClick={() => addProject(nav.machine)} />
      </div>
      <ProjectTree nav={nav} store={store} state={state} conn={conn} machineName={machineName} onView={onView} onCopyPath={onCopyPath} onDeleteWorktree={onDeleteWorktree} onRemoveProject={onRemoveProject} />
    </section>
  );
}

/**
 * The selected machine's connection, for the tree: the host's own store is always "live" here (the host link
 * has its banner). A remote that is connecting shows its last known tree, or a quiet line when there is none;
 * only a failed connection is an error, with its reason and Retry.
 */
interface TreeConn {
  link: RemoteLink;
  detail: string;
  retry: () => void;
}

/** Projects and their worktrees on the selected machine, with PR, change and agent marks. */
const TREE_ROW = ".nav-row.project, .nav-row.board, .nav-row.worktree";

/**
 * Tree keys: Up/Down/Home/End move between visible rows; Right expands a
 * project (or a worktree with workers' worktrees under it), or moves into
 * its first row; Left collapses it, or moves up to the row it sits under
 * (a worker's worktree to its coordinator's, a worktree to its project).
 * Enter and Space are the buttons' own.
 */
function treeKeys(e: KeyboardEvent<HTMLUListElement>) {
  const row = (e.target as HTMLElement).closest<HTMLElement>(TREE_ROW);
  if (!row || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(TREE_ROW)];
  if (moveFocus(rows, e.key, true)) return e.preventDefault();
  const project = row.matches(".project");
  const expanded = row.getAttribute("aria-expanded");
  const open = expanded === "true";
  if (e.key === "ArrowRight") {
    if (project) {
      e.preventDefault();
      if (!open) row.click();
      else row.closest("li")?.querySelector<HTMLElement>(".nav-row.board, .nav-row.worktree")?.focus();
    } else {
      // A coordinator's worktree: into its first worker's worktree.
      const child = rows.find((r) => r.dataset.parent === row.dataset.rk);
      if (child) (e.preventDefault(), child.focus());
    }
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    if (project) {
      if (open) row.click();
    } else if (row.dataset.parent) {
      rows.find((r) => r.dataset.rk === row.dataset.parent)?.focus();
    } else {
      row.closest("ul.nested")?.closest("li")?.querySelector<HTMLElement>(".nav-row.project")?.focus();
    }
  }
}

function ProjectTree({
  nav,
  store,
  state,
  conn,
  machineName,
  onView,
  onCopyPath,
  onDeleteWorktree,
  onRemoveProject,
}: {
  nav: Nav;
  store: Store | null;
  state: StoreState | null;
  conn: TreeConn;
  machineName: string;
  onView: (v: View) => void;
  onCopyPath?: ((path: string) => void) | undefined;
  onDeleteWorktree?: ((w: Worktree) => void) | undefined;
  onRemoveProject?: ((p: Project) => void) | undefined;
}) {
  const list = useRef<HTMLUListElement>(null);
  const roving = useRoving(list, TREE_ROW);
  const [orderError, setOrderError] = useState("");
  const [moved, setMoved] = useState("");
  const stateRef = useRef(state);
  stateRef.current = state;

  /** Sends a new order; the rows move at once and move back if the daemon refuses. */
  const reorder = (item: DragItem, order: string[]) => {
    if (!store) return;
    setOrderError("");
    setMoved(`Moved ${item.label} to position ${order.indexOf(item.id) + 1} of ${order.length}.`);
    const done = item.kind === "project" ? store.reorderProjects(order) : store.reorderWorktrees(item.projectId, order);
    done.catch((err: unknown) => {
      setMoved("");
      setOrderError(`Could not save the order: ${describeError(err)}`);
    });
  };
  const resolve = (item: DragItem, _x: number, y: number): Drop | null => {
    const s = stateRef.current;
    if (!s || !list.current) return null;
    if (item.kind === "project") {
      for (const li of list.current.querySelectorAll<HTMLElement>(":scope > li[data-project]")) {
        const r = li.getBoundingClientRect();
        if (y >= r.top && y < r.bottom) return projectDrop(sortedProjects(s).map((p) => p.id), item.id, li.dataset.project!, y < r.top + r.height / 2);
      }
      return null;
    }
    for (const li of list.current.querySelectorAll<HTMLElement>(`li[data-wt][data-project="${CSS.escape(item.projectId)}"]`)) {
      const r = li.getBoundingClientRect();
      if (y >= r.top && y < r.bottom) return worktreeDrop(worktreeTree(s, item.projectId), item.id, li.dataset.wt!, y < r.top + r.height / 2);
    }
    return null;
  };
  const { drag, press } = useTreeDrag({ list, resolve, commit: (item, d) => reorder(item, d.order) });
  const failed =
    conn.link === "failed" ? (
      <ErrorState className="tree-state" message={connectFailed(machineName, conn.detail)} onRetry={conn.retry} />
    ) : null;
  const connecting = conn.link === "connecting" && !state?.listed.has("projects");
  if (!state || !store || connecting) {
    if (connecting) return <LoadingState className="tree-state" label={`Connecting to ${machineName}…`} />;
    return failed ?? <EmptyState className="tree-state">Connect {machineName} to see its projects.</EmptyState>;
  }
  const projects = sortedProjects(state);
  const connected = state.client !== null;
  const projectIds = projects.map((p) => p.id);
  const moveProject = (p: Project, dir: -1 | 1) => {
    const order = stepId(projectIds, p.id, dir);
    if (order) reorder({ kind: "project", id: p.id, projectId: p.id, label: p.name }, order);
  };
  return (
    <>
      {failed}
      {state.errors.projects ? <ErrorState className="tree-state" message={state.errors.projects} /> : null}
      {state.errors.worktrees && projects.length > 0 ? <ErrorState className="tree-state" message={`Worktrees: ${state.errors.worktrees}`} /> : null}
      {!state.listed.has("projects") && !state.errors.projects && connected ? <LoadingState className="tree-state" label="Loading projects…" /> : null}
      {state.listed.has("projects") && projects.length === 0 && !state.errors.projects ? <EmptyState className="tree-state">No projects yet. Add one with + above.</EmptyState> : null}
      {orderError ? (
        <p className="form-error tree-state" role="alert">
          {orderError}
        </p>
      ) : null}
      <span className="sr-only" role="status">
        {moved}
      </span>
      <ul className={`tree ${drag ? "tree-dragging" : ""}`} ref={list} onKeyDown={treeKeys} {...roving}>
        {projects.map((p, i) => (
          <ProjectNode
            key={p.id}
            store={store}
            project={p}
            state={state}
            agents={state.agents}
            prs={state.prs}
            view={nav.view}
            open={!nav.isProjectClosed(nav.machine, p.id)}
            onToggle={() => nav.toggleProject(nav.machine, p.id)}
            onView={onView}
            machine={nav.machine}
            onCopyPath={onCopyPath}
            onDeleteWorktree={onDeleteWorktree}
            onRemoveProject={onRemoveProject}
            connected={connected}
            drag={drag}
            press={connected ? press : undefined}
            canMove={{ up: connected && i > 0, down: connected && i < projects.length - 1 }}
            onMove={(dir) => moveProject(p, dir)}
            onMoveWorktree={(item, order) => reorder(item, order)}
          />
        ))}
      </ul>
      {drag ? (
        <div className="tab-ghost tree-ghost" style={{ left: drag.x + 12, top: drag.y + 10 }} aria-hidden>
          {drag.item.label}
        </div>
      ) : null}
    </>
  );
}

/**
 * The project row while renaming (Rename… in its menu): the icon and a name field in the row's place. Enter or
 * leaving the field saves a changed name, Escape puts the old one back; onDone gets the error, if any.
 */
function ProjectRename({ store, project, onDone, onError }: { store: Store; project: Project; onDone: () => void; onError: (error: string | null) => void }) {
  const [value, setValue] = useState(project.name);
  const busy = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  /** viaEnter: a refused save takes focus back for another try; leaving the field never pulls focus back. */
  const finish = async (save: boolean, viaEnter = false) => {
    if (busy.current) return;
    const name = value.trim();
    if (!save || !name || name === project.name) return (onError(null), onDone());
    busy.current = true;
    try {
      await store.updateProject(project.id, { name });
      onError(null);
      onDone();
    } catch (e) {
      // The field stays open with what was typed; Escape gives up.
      busy.current = false;
      onError(`Could not rename ${project.name}: ${describeError(e)}`);
      if (viaEnter) input.current?.focus();
    }
  };
  return (
    <form
      className="nav-row project renaming"
      onSubmit={(e) => {
        e.preventDefault();
        void finish(true, true);
      }}
    >
      <span className="caret" aria-hidden />
      <ProjectIcon {...iconOf(project)} />
      <input
        ref={input}
        className="input rename-input"
        aria-label={`New name for ${project.name}`}
        value={value}
        maxLength={100}
        spellCheck={false}
        autoFocus
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => void finish(true)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            void finish(false);
          }
        }}
      />
    </form>
  );
}

function ProjectNode({
  store,
  state,
  project,
  agents,
  prs,
  view,
  open,
  onToggle,
  onView,
  machine,
  onCopyPath,
  onDeleteWorktree,
  onRemoveProject,
  connected,
  drag,
  press,
  canMove,
  onMove,
  onMoveWorktree,
}: {
  store: Store;
  state: StoreState;
  project: Project;
  agents: ReadonlyMap<string, Agent>;
  prs: ReadonlyMap<string, WorktreePullRequest>;
  view: View;
  open: boolean;
  onToggle: () => void;
  onView: (v: View) => void;
  onCopyPath?: ((path: string) => void) | undefined;
  onDeleteWorktree?: ((w: Worktree) => void) | undefined;
  onRemoveProject?: ((p: Project) => void) | undefined;
  /** The machine the tree is for (the project's setup script). */
  machine: string;
  connected: boolean;
  /** The row drag in progress anywhere in the tree (treeDrag.ts). */
  drag: TreeDragState | null;
  /** A row's onPointerDown that may start a drag; unset while reordering is off (not connected). */
  press?: ((item: DragItem) => (e: ReactPointerEvent<HTMLElement>) => void) | undefined;
  /** Whether Move up and Move down apply to the project. */
  canMove: { up: boolean; down: boolean };
  onMove: (dir: -1 | 1) => void;
  /** A worktree moved with its menu or keys: the project's new worktree order. */
  onMoveWorktree: (item: DragItem, order: string[]) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [projectMenu, setProjectMenu] = useState<{ x: number; y: number; row: HTMLElement } | null>(null);
  const openSetup = useOpenProjectSetup();
  const openUrl = useOpenUrl();
  const github = githubRepoUrl(project.originUrl);
  /** Rename…: the row turns into a name field until Enter, Escape or leaving it. */
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const rowRef = useRef<HTMLButtonElement>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  // Workers' worktrees sit under the worktree whose agent started them (orchestration/nesting.ts).
  const tree = worktreeTree(state, project.id);
  const entries = visibleEntries(tree, () => false);
  const projectItem: DragItem = { kind: "project", id: project.id, projectId: project.id, label: project.name };
  const wtItem = (w: Worktree): DragItem => ({ kind: "worktree", id: w.id, projectId: project.id, label: worktreeLabel(w, project.name) });
  const stepWt = (w: Worktree, dir: -1 | 1) => (connected ? stepWorktree(tree, w.id, dir) : null);
  const moveWt = (w: Worktree, dir: -1 | 1) => {
    const order = stepWt(w, dir);
    if (order) onMoveWorktree(wtItem(w), order);
  };
  /** Alt+Shift+Up/Down on a row: Move up / Move down (Alt+Up/Down alone switches worktrees). */
  const moveKey = (ev: KeyboardEvent<HTMLElement>, move: (dir: -1 | 1) => void) => {
    if (!ev.altKey || !ev.shiftKey || ev.ctrlKey || ev.metaKey || (ev.key !== "ArrowUp" && ev.key !== "ArrowDown")) return false;
    ev.preventDefault();
    ev.stopPropagation();
    move(ev.key === "ArrowUp" ? -1 : 1);
    return true;
  };
  const moving = drag?.item.kind === "project" && drag.item.id === project.id;
  const carriedIds = drag?.item.kind === "worktree" && drag.item.projectId === project.id ? carried(tree, drag.item.id) : null;
  const lineAt = (id: string) => (drag?.drop && drag.drop.line === id ? `drop-${drag.drop.edge}` : "");
  const [menu, setMenu] = useState<{ x: number; y: number; w: Worktree; row: HTMLElement; dispatch?: Dispatch } | null>(null);
  const now = useActivityClock();
  const seen = useSeenAgents();
  const boardOpen = view.kind === "board" && view.projectId === project.id;
  const onBoard = openCounts(state).get(project.id) ?? 0;
  const graphOpen = view.kind === "graph" && view.projectId === project.id;

  return (
    <li data-project={project.id} className={`project-item ${moving ? "dragging" : ""} ${drag?.item.kind === "project" ? lineAt(project.id) : ""}`}>
      <div className="project-row">
        {renaming ? (
          <ProjectRename
            store={store}
            project={project}
            onError={setRenameError}
            onDone={() => {
              setRenaming(false);
              requestAnimationFrame(() => rowRef.current?.focus());
            }}
          />
        ) : (
        <button
          ref={rowRef}
          type="button"
          className="nav-row project"
          data-rk={`p:${project.id}`}
          aria-expanded={open}
          aria-keyshortcuts="Alt+Shift+ArrowUp Alt+Shift+ArrowDown"
          title={project.path}
          onClick={onToggle}
          onPointerDown={press?.(projectItem)}
          onContextMenu={(ev) => {
            ev.preventDefault();
            setProjectMenu({ ...menuPoint(ev), row: ev.currentTarget });
          }}
          onKeyDown={(ev) => {
            if (moveKey(ev, (dir) => (dir < 0 ? canMove.up : canMove.down) && onMove(dir))) return;
            if (!((ev.shiftKey && ev.key === "F10") || ev.key === "ContextMenu")) return;
            ev.preventDefault();
            const r = ev.currentTarget.getBoundingClientRect();
            setProjectMenu({ x: r.left + 24, y: r.bottom, row: ev.currentTarget });
          }}
        >
          <span className={`caret ${open ? "open" : ""}`} aria-hidden>
            <Icon icon={ChevronRight} size={ICON.sm} />
          </span>
          <ProjectIcon {...iconOf(project)} />
          <span className="grow ellipsis">{project.name}</span>
        </button>
        )}
        <IconButton
          icon={Waypoints}
          label={`${project.name} graph`}
          description="its worktrees, agents and workers"
          className={graphOpen ? "current" : undefined}
          aria-current={graphOpen ? "page" : undefined}
          onClick={() => onView({ kind: "graph", projectId: project.id })}
        />
        <IconButton
          icon={Plus}
          label={`New worktree in ${project.name}`}
          disabled={!connected}
          onClick={() => setCreating(true)}
        />
      </div>
      {renameError ? (
        <p className="form-error indent" role="alert">
          {renameError}
        </p>
      ) : null}
      {creating ? (
        <NewWorktreeModal
          store={store}
          projects={[project]}
          onCancel={() => setCreating(false)}
          onDone={(w) => {
            setCreating(false);
            if (!open) onToggle();
            onView({ kind: "worktree", worktreeId: w.id });
          }}
        />
      ) : null}
      {open ? (
        <ul className="tree nested">
          {/* First under the project: what only the user can settle there. */}
          {state.hasBoards ? (
            <li>
              <button
                type="button"
                className={`nav-row board ${boardOpen ? "active" : ""}`}
                data-rk={`b:${project.id}`}
                aria-current={boardOpen ? "page" : undefined}
                aria-label={`${project.name} board${onBoard ? `, ${onBoard} open ${onBoard === 1 ? "item" : "items"}` : ""}`}
                onClick={() => onView({ kind: "board", projectId: project.id })}
              >
                <span className="board-glyph" aria-hidden>
                  <Icon icon={SquareKanban} size={ICON.sm} />
                </span>
                <span className="grow">Board</span>
                {onBoard ? <span className="wt-age">{onBoard}</span> : null}
              </button>
            </li>
          ) : null}
          {entries.map((e) => {
            const w = e.worktree;
            const d = e.dispatch;
            const mine = [...agents.values()].filter((a) => a.worktreeId === w.id);
            const active = view.kind === "worktree" && view.worktreeId === w.id;
            // No error mark on the row: the tooltip's agent lines and the agent's tab banner say it.
            const lead = worktreeLead(mine, seen, { errors: false });
            const age = activityAge(w.lastActivityUnixMs, now);
            const label = worktreeLabel(w, project.name);
            // A worker's worktree names its task right after its name (tooltip and description).
            const task = d ? `Worker task: ${d.taskTitle}${workerRunning(d) ? "" : ` (${workerStatus(state, d).text})`}` : "";
            const facts = worktreeFacts(w, project.name, [...agentLines(mine, seen), activityFact(w, now)], task);
            const descId = `wt-desc-${w.id}`;
            const parentRk = e.ancestors[0] ? `w:${e.ancestors[0]}` : undefined;
            return (
              <li
                key={w.id}
                className={`wt-item ${carriedIds?.has(w.id) ? "dragging" : ""} ${drag?.item.kind === "worktree" ? lineAt(w.id) : ""}`}
                data-wt={w.id}
                data-project={project.id}
                style={{ "--depth": e.depth } as CSSProperties}
              >
                <button
                  type="button"
                  className={`nav-row worktree ${active ? "active" : ""} ${e.depth > 0 ? "worker-wt" : ""}`}
                  data-rk={`w:${w.id}`}
                  data-parent={parentRk}
                  aria-current={active ? "page" : undefined}
                  aria-describedby={descId}
                  aria-keyshortcuts="Alt+Shift+ArrowUp Alt+Shift+ArrowDown"
                  title={facts}
                  onClick={() => onView({ kind: "worktree", worktreeId: w.id })}
                  onPointerDown={press?.(wtItem(w))}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    setMenu({ ...menuPoint(ev), w, row: ev.currentTarget, ...(d ? { dispatch: d } : {}) });
                  }}
                  onKeyDown={(ev) => {
                    if (moveKey(ev, (dir) => moveWt(w, dir))) return;
                    if (!((ev.shiftKey && ev.key === "F10") || ev.key === "ContextMenu")) return;
                    ev.preventDefault();
                    const r = ev.currentTarget.getBoundingClientRect();
                    setMenu({ x: r.left + 24, y: r.bottom, w, row: ev.currentTarget, ...(d ? { dispatch: d } : {}) });
                  }}
                >
                  <WorktreeLeadMark lead={lead} isMain={w.isMain} />
                  <span className="grow ellipsis mono">{label}</span>
                  <PrBadge entry={prs.get(w.id)} />
                  {age ? (
                    <span className="wt-age" aria-hidden>
                      {age}
                    </span>
                  ) : null}
                </button>
                {/* Outside the button, so it describes the row without joining its name. */}
                <span id={descId} className="sr-only">
                  {sentences(facts.split("\n").slice(1))}
                </span>
              </li>
            );
          })}
          {stopError ? (
            <li className="form-error indent" role="alert">
              {stopError}
            </li>
          ) : null}
          {entries.length === 0 ? <li className="quiet indent">No worktrees listed.</li> : null}
        </ul>
      ) : null}
      {projectMenu ? (
        <ContextMenu x={projectMenu.x} y={projectMenu.y} label={`Project ${project.name}`} onClose={() => (setProjectMenu(null), projectMenu.row.focus())}>
          <MenuItem disabled={!connected} onClick={() => (setProjectMenu(null), setCreating(true))}>
            New worktree…
          </MenuItem>
          <MenuItem onClick={() => (setProjectMenu(null), onView({ kind: "graph", projectId: project.id }))}>Open graph</MenuItem>
          {state.hasBoards ? <MenuItem onClick={() => (setProjectMenu(null), onView({ kind: "board", projectId: project.id }))}>Open board</MenuItem> : null}
          <MenuItem disabled={!connected} onClick={() => (setProjectMenu(null), setRenameError(null), setRenaming(true))}>
            Rename…
          </MenuItem>
          <MenuItem onClick={() => (setProjectMenu(null), openSetup(machine, project.id, "general"))}>Project settings…</MenuItem>
          {github ? <MenuItem onClick={() => (setProjectMenu(null), openUrl(github))}>Open on GitHub</MenuItem> : null}
          <MenuItem disabled={!onCopyPath} onClick={() => (setProjectMenu(null), onCopyPath?.(project.path), projectMenu.row.focus())}>
            Copy path
          </MenuItem>
          <MenuSeparator />
          <MenuItem disabled={!canMove.up} onClick={() => (setProjectMenu(null), onMove(-1), projectMenu.row.focus())}>
            Move up
          </MenuItem>
          <MenuItem disabled={!canMove.down} onClick={() => (setProjectMenu(null), onMove(1), projectMenu.row.focus())}>
            Move down
          </MenuItem>
          {onRemoveProject ? (
            <>
              <MenuSeparator />
              <MenuItem className="danger" disabled={!connected} title="Aven forgets the project; its folder and files stay on disk" onClick={() => (setProjectMenu(null), onRemoveProject(project))}>
                Remove from Aven…
              </MenuItem>
            </>
          ) : null}
        </ContextMenu>
      ) : null}
      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} label={`Worktree ${worktreeLabel(menu.w, project.name)}`} onClose={() => (setMenu(null), menu.row.focus())}>
          <MenuItem onClick={() => (setMenu(null), onView({ kind: "worktree", worktreeId: menu.w.id }))}>Open</MenuItem>
          {menu.dispatch && workerRunning(menu.dispatch) ? (
            <MenuItem
              className="danger"
              disabled={!connected}
              title={`Stop the worker on "${menu.dispatch.taskTitle}"; its worktree stays`}
              onClick={() => {
                const id = menu.dispatch!.id;
                setMenu(null);
                setStopError(null);
                menu.row.focus();
                store.stopDispatch(id).catch((err: unknown) => setStopError(`Could not stop the worker: ${describeError(err)}`));
              }}
            >
              Stop worker
            </MenuItem>
          ) : null}
          <MenuItem disabled={!onCopyPath} onClick={() => (setMenu(null), onCopyPath?.(menu.w.path), menu.row.focus())}>
            Copy path
          </MenuItem>
          {menu.w.headSha ? (
            <MenuItem disabled={!onCopyPath} onClick={() => (setMenu(null), onCopyPath?.(menu.w.headSha), menu.row.focus())}>
              Copy commit SHA
            </MenuItem>
          ) : null}
          <MenuSeparator />
          <MenuItem disabled={!stepWt(menu.w, -1)} onClick={() => (setMenu(null), moveWt(menu.w, -1), menu.row.focus())}>
            Move up
          </MenuItem>
          <MenuItem disabled={!stepWt(menu.w, 1)} onClick={() => (setMenu(null), moveWt(menu.w, 1), menu.row.focus())}>
            Move down
          </MenuItem>
          {!menu.w.isMain && onDeleteWorktree ? (
            <>
              <MenuSeparator />
              <MenuItem className="danger" disabled={!connected} onClick={() => (setMenu(null), onDeleteWorktree(menu.w))}>
                Delete worktree…
              </MenuItem>
            </>
          ) : null}
        </ContextMenu>
      ) : null}
    </li>
  );
}

/**
 * While a file or folder from a Files view is being dragged, the machines
 * it can be copied to appear here as drop targets.
 */
function DropTargets({
  hostState,
  status,
  machineLabel,
  onDropPath,
}: {
  hostState: StoreState;
  status: ConnectionStatus;
  machineLabel: (machineId: string) => string;
  onDropPath: (machineId: string, p: DragPayload) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const [over, setOver] = useState<string | null>(null);
  useEffect(() => {
    const start = (e: globalThis.DragEvent) => {
      if (e.dataTransfer && [...e.dataTransfer.types].includes(DRAG_TYPE)) setDragging(true);
    };
    const end = () => {
      setDragging(false);
      setOver(null);
    };
    document.addEventListener("dragstart", start);
    document.addEventListener("dragend", end);
    return () => {
      document.removeEventListener("dragstart", start);
      document.removeEventListener("dragend", end);
    };
  }, []);
  if (!dragging) return null;

  const linked = status.state === "connected";
  const targets = [
    { id: "", ok: linked },
    ...[...hostState.machines.values()].sort((a, b) => a.name.localeCompare(b.name)).map((m) => ({ id: m.id, ok: linked && m.state === MachineState.CONNECTED })),
  ].filter((t) => t.ok);
  const props = (id: string) => ({
    onDragOver: (e: DragEvent) => {
      if (![...e.dataTransfer.types].includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setOver(id);
    },
    onDragLeave: () => setOver(null),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      setOver(null);
      setDragging(false);
      const p = getDragPayload(e.dataTransfer);
      if (p) onDropPath(id, p);
    },
  });
  return (
    <section className="drop-targets" aria-label="Copy to machine">
      <h2>Copy to</h2>
      {targets.map((t) => (
        <button key={t.id} type="button" className={`nav-row machine ${over === t.id ? "drop" : ""}`} title={`Copy to ${machineLabel(t.id)}`} {...props(t.id)}>
          <span className="dot connected" aria-hidden />
          <span className="nav-label grow ellipsis">{machineLabel(t.id)}</span>
        </button>
      ))}
    </section>
  );
}

/** Bottom row: copies between machines, shown only while there are any. */
function TransfersButton({
  nav,
  hostStore,
  hostState,
  machineLabel,
}: {
  nav: Nav;
  hostStore: Store;
  hostState: StoreState;
  machineLabel: (machineId: string) => string;
}) {
  const all = [...hostState.transfers.values()];
  if (all.length === 0) return null;
  const running = all.filter((t) => t.state === TransferState.QUEUED || t.state === TransferState.RUNNING).length;
  const failed = all.some((t) => t.state === TransferState.FAILED);
  return (
    <Popover
      open={nav.transfersOpen}
      onOpenChange={nav.setTransfersOpen}
      label="Transfers"
      placement="up"
      className="transfers-root"
      buttonClassName={`foot-btn ${failed ? "failed" : ""}`}
      trigger={
        <>
          <Icon icon={ArrowDownUp} size={ICON.md} />
          <span className="nav-label">{running > 0 ? `${running} copying` : "Transfers"}</span>
          {failed ? <span className="dot disconnected" title="A transfer failed" /> : null}
        </>
      }
    >
      <TransfersPanel hostStore={hostStore} hostState={hostState} label={machineLabel} />
    </Popover>
  );
}

/** Bottom row: the gear that opens Settings, marked while Settings is open. */
function SettingsButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  return (
    <IconButton
      icon={Settings}
      label="Settings"
      iconSize={ICON.nav}
      className={`foot-icon ${active ? "active" : ""}`}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
    />
  );
}

/** Bottom row: the selected machine, and the menu that switches it. */
function WorkspaceMenu({
  nav,
  hostState,
  status,
  machineLabel,
}: {
  nav: Nav;
  hostState: StoreState;
  status: ConnectionStatus;
  machineLabel: (machineId: string) => string;
}) {
  const linked = status.state === "connected";
  const remotes = [...hostState.machines.values()].sort((a, b) => a.name.localeCompare(b.name));
  const dot = (id: string) => {
    if (id === "") return status.state;
    const m = hostState.machines.get(id);
    return linked && m ? machineDot(m) : "idle";
  };
  const name = machineLabel(nav.machine);
  return (
    <MenuButton
      label={
        <>
          <span className={`dot ${dot(nav.machine)}`} aria-hidden />
          <span className="nav-label ellipsis">{name}</span>
        </>
      }
      buttonLabel={`Workspace: ${name}`}
      menuLabel="Workspace"
      placement="up"
      buttonClassName="foot-btn workspace-btn"
      menuClassName="workspace-menu"
    >
      {(close) => (
        <>
          <MenuLabel>Machine</MenuLabel>
          {[{ id: "", text: "host" }, ...remotes.map((m) => ({ id: m.id, text: linked ? machineStateText(m) : "unknown" }))].map((m) => (
            <MenuItem
              key={m.id}
              role="menuitemradio"
              aria-checked={nav.machine === m.id}
              onClick={() => {
                close();
                nav.selectMachine(m.id);
              }}
            >
              <span className={`dot ${dot(m.id)}`} aria-hidden />
              <span className="grow ellipsis">{machineLabel(m.id)}</span>
              <span className="muted small">{m.text}</span>
            </MenuItem>
          ))}
        </>
      )}
    </MenuButton>
  );
}

/** A worktree row's tooltip: what the old worktree header showed, one fact per line. */
/** Lines read as sentences: "Branch main. Uncommitted changes. Allow Bash?" */
function sentences(lines: readonly string[]): string {
  return lines.map((l) => (/[.?!]$/.test(l) ? l : `${l}.`)).join(" ");
}

/**
 * A worktree row's tooltip: label, branch, path · sha, main checkout and
 * uncommitted changes, then extra lines (one per agent, last activity).
 */
export function worktreeFacts(w: Worktree, projectName: string, extra: readonly string[] = [], task = ""): string {
  const branch = worktreeBranch(w);
  return [
    worktreeLabel(w, projectName),
    task,
    branch ? `Branch ${branch}` : "No branch (detached)",
    `${w.path}${w.headSha ? ` · ${w.headSha.slice(0, 8)}` : ""}`,
    [w.isMain ? "Main checkout" : "", w.dirty ? "Uncommitted changes" : ""].filter(Boolean).join(" · "),
    ...extra,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The start of a worktree row: the most urgent agent state (a spinner while
 * one works), else the branch or main-checkout glyph.
 */
/**
 * The running bots under Agents, like worktrees under a project: lead mark (spinner while it works, the state
 * mark when it needs you or failed, else its template's monogram), name, the machine for a remote, last activity.
 * A click opens the bot; the row menu (right click, Shift+F10) has Open and Stop.
 */
function BotRows({
  bots,
  view,
  machineLabel,
  onView,
  onStop,
}: {
  bots: BotEntry[];
  view: View;
  machineLabel: (id: string) => string;
  onView: (v: View) => void;
  onStop?: ((machine: string, agentId: string) => Promise<void>) | undefined;
}) {
  const now = useActivityClock();
  const [menu, setMenu] = useState<{ x: number; y: number; bot: BotEntry; row: HTMLElement } | null>(null);
  const [error, setError] = useState("");
  return (
    <>
      <ul className="tree nested bot-rows" aria-label="Running agents">
        {bots.map((b) => {
          const a = b.agent;
          const name = botName(a);
          const active = view.kind === "bot" && view.machine === b.machine && view.agentId === a.id;
          const where = b.machine === HOST ? "" : machineLabel(b.machine);
          const state = agentStatusText(a);
          const age = activityAge(a.updatedAtUnixMs, now);
          const working = a.status === AgentStatus.WORKING || a.status === AgentStatus.STARTING;
          const loud = a.status === AgentStatus.NEEDS_INPUT || a.status === AgentStatus.ERROR;
          return (
            <li key={`${b.machine}/${a.id}`}>
              <button
                type="button"
                className={`nav-row bot-row ${active ? "active" : ""}`}
                aria-current={active ? "page" : undefined}
                aria-label={`${name}${where ? ` on ${where}` : ""}: ${state}`}
                title={`${name}${where ? ` on ${where}` : ""}: ${state}`}
                onClick={() => onView({ kind: "bot", machine: b.machine, agentId: a.id })}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  setMenu({ ...menuPoint(ev), bot: b, row: ev.currentTarget });
                }}
                onKeyDown={(ev) => {
                  if (!((ev.shiftKey && ev.key === "F10") || ev.key === "ContextMenu")) return;
                  ev.preventDefault();
                  const r = ev.currentTarget.getBoundingClientRect();
                  setMenu({ x: r.left + 24, y: r.bottom, bot: b, row: ev.currentTarget });
                }}
              >
                <span className="branch-glyph wt-lead">
                  {working ? (
                    <span className="wt-spinner" aria-hidden />
                  ) : loud ? (
                    <StatusMark status={a.status} small decorative />
                  ) : (
                    <ProjectIcon name={name} size={14} />
                  )}
                </span>
                <span className="grow ellipsis">{name}</span>
                {where ? <span className="bot-machine">{where}</span> : null}
                {age ? (
                  <span className="wt-age" aria-hidden>
                    {age}
                  </span>
                ) : null}
              </button>
            </li>
          );
        })}
        {error ? (
          <li className="form-error indent" role="alert">
            {error}
          </li>
        ) : null}
      </ul>
      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} label={`Agent ${botName(menu.bot.agent)}`} onClose={() => (setMenu(null), menu.row.focus())}>
          <MenuItem onClick={() => (setMenu(null), onView({ kind: "bot", machine: menu.bot.machine, agentId: menu.bot.agent.id }))}>Open</MenuItem>
          <MenuItem
            className="danger"
            disabled={!onStop}
            onClick={() => {
              const { machine: m, agent } = menu.bot;
              setMenu(null);
              setError("");
              menu.row.focus();
              onStop?.(m, agent.id).catch((err: unknown) => setError(`Could not stop ${botName(agent)}: ${describeError(err)}`));
            }}
          >
            Stop
          </MenuItem>
        </ContextMenu>
      ) : null}
    </>
  );
}
