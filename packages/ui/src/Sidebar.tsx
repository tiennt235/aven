import { useEffect, useRef, useState, type DragEvent, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import {
  ArrowDownUp,
  BookOpen,
  Bot,
  ChevronRight,
  FolderGit2,
  GitBranch,
  GitCommitVertical,
  House,
  PanelLeftClose,
  PanelLeftOpen,
  PencilLine,
  Plus,
} from "lucide-react";
import { MachineState, TransferState, type Agent, type Project, type Worktree, type WorktreePullRequest } from "@aven/protocol";
import type { ConnectionStatus } from "./connection.js";
import { DRAG_TYPE, getDragPayload, type DragPayload } from "./fileEnv.js";
import { AddProjectForm, NewWorktreeForm, type PickDirectory } from "./forms.js";
import { Icon, ICON } from "./icons.js";
import { machineDot, machineStateText } from "./machines.js";
import { statusLabel, worktreeBranch, worktreeLabel } from "./model.js";
import { projectWorktrees, sortedProjects, type Nav } from "./nav.js";
import { useOverlay } from "./overlay.js";
import { moveFocus, useRoving } from "./primitives/focus.js";
import { EmptyState, ErrorState, LoadingState } from "./primitives/States.js";
import { PrBadge } from "./pr.js";
import { IconButton } from "./primitives/IconButton.js";
import { MenuButton, MenuItem, MenuLabel, MenuSeparator } from "./primitives/Menu.js";
import { Popover } from "./primitives/Popover.js";
import { StatusMark } from "./primitives/StatusBadge.js";
import { useTooltip } from "./primitives/Tooltip.js";
import type { Store, StoreState } from "./store.js";
import { TransfersPanel } from "./TransfersPanel.js";
import { destinationOf, type Destination, type View } from "./view.js";

/**
 * The sidebar: Home, Projects, Agents and Knowledge with their counts, the
 * selected machine's project and worktree tree, and a bottom row with
 * notifications, transfers and the workspace menu (machine switcher, Machines, Settings).
 * Collapsed it is a 64px icon rail; Projects then shows the tree in a
 * flyout on hover or focus.
 */
export function Sidebar({
  nav,
  hostStore,
  hostState,
  store,
  state,
  machineLabel,
  needsInput,
  knowledgeCount,
  status,
  onView,
  pickDirectory,
  onDropPath,
  tools,
  inbox,
  update,
}: {
  nav: Nav;
  hostStore: Store;
  hostState: StoreState;
  /** Store of the selected machine, null when it was never connected. */
  store: Store | null;
  state: StoreState | null;
  machineLabel: (machineId: string) => string;
  /** Agents waiting for input across all machines. */
  needsInput: number;
  /** Knowledge candidates waiting for review. */
  knowledgeCount: number;
  status: ConnectionStatus;
  onView: (v: View) => void;
  pickDirectory?: PickDirectory | undefined;
  /** A file or folder from a Files view dropped on a machine: copy it there. */
  onDropPath?: (machineId: string, p: DragPayload) => void;
  /** Search and quick create, first in the bottom row. */
  tools?: ReactNode;
  /** The notification inbox, after the tools. */
  inbox?: ReactNode;
  /** The update pill (desktop), shown while an update downloads or waits. */
  update?: ReactNode;
}) {
  const { view, machine, collapsed } = nav;
  const dest = destinationOf(view);
  const machineName = machineLabel(machine);
  const go = (d: Destination) => onView({ kind: d });

  return (
    <aside className={`sidebar ${collapsed ? "collapsed" : ""}`} aria-label="Sidebar">
      <div className="brand">
        <span className="brand-name">Aven</span>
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
          <DestItem icon={House} label="Home" active={dest === "home"} collapsed={collapsed} onClick={() => go("home")} />
          <ProjectsItem
            nav={nav}
            active={dest === "projects"}
            onClick={() => go("projects")}
            flyout={collapsed ? <ProjectTree nav={nav} store={store} state={state} machineName={machineName} onView={onView} /> : null}
          />
          <DestItem
            icon={Bot}
            label="Agents"
            active={dest === "agents"}
            collapsed={collapsed}
            count={needsInput}
            countTitle={`${needsInput} waiting for input`}
            attention
            onClick={() => go("agents")}
          />
          <DestItem
            icon={BookOpen}
            label="Knowledge"
            active={dest === "knowledge"}
            collapsed={collapsed}
            count={knowledgeCount}
            countTitle={`${knowledgeCount} to review`}
            onClick={() => go("knowledge")}
          />
        </nav>
        {collapsed ? null : (
          <ProjectsSection nav={nav} store={store} state={state} machineName={machineName} onView={onView} pickDirectory={pickDirectory} />
        )}
      </div>
      {onDropPath ? <DropTargets hostState={hostState} status={status} machineLabel={machineLabel} onDropPath={onDropPath} /> : null}
      <div className="sidebar-foot">
        {update}
        {tools}
        {inbox}
        <TransfersButton nav={nav} hostStore={hostStore} hostState={hostState} machineLabel={machineLabel} />
        <WorkspaceMenu nav={nav} hostState={hostState} status={status} machineLabel={machineLabel} onView={onView} />
      </div>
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
  countTitle,
  attention,
  disabled,
  onClick,
}: {
  icon: typeof House;
  label: string;
  active: boolean;
  collapsed: boolean;
  count?: number;
  countTitle?: string;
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
        {count > 0 ? (
          <span className={`badge ${attention ? "attention" : "count"}`} title={countTitle}>
            {count}
          </span>
        ) : null}
      </button>
      {tooltip}
    </>
  );
}

/**
 * The Projects destination. Collapsed, hovering or focusing it shows the
 * tree in a flyout beside the rail; Tab moves from the button into the
 * flyout, Escape closes it and returns to the button.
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
          <Icon icon={FolderGit2} size={ICON.nav} />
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
  machineName,
  onView,
  pickDirectory,
}: {
  nav: Nav;
  store: Store | null;
  state: StoreState | null;
  machineName: string;
  onView: (v: View) => void;
  pickDirectory?: PickDirectory | undefined;
}) {
  const [adding, setAdding] = useState(false);
  const connected = state?.client != null;
  return (
    <section className="tree-section" aria-label={`Projects on ${machineName}`}>
      <div className="section-head">
        <h2 className="ellipsis">
          Projects<span className="section-sub"> · {machineName}</span>
        </h2>
        <IconButton icon={Plus} label="Add project" disabled={!connected} onClick={() => setAdding((v) => !v)} />
      </div>
      {adding && store ? (
        <AddProjectForm
          store={store}
          pickDirectory={nav.machine ? undefined : pickDirectory}
          onDone={() => setAdding(false)}
          onCancel={() => setAdding(false)}
        />
      ) : null}
      <ProjectTree nav={nav} store={store} state={state} machineName={machineName} onView={onView} />
    </section>
  );
}

/** Projects and their worktrees on the selected machine, with PR, change and agent marks. */
const TREE_ROW = ".nav-row.project, .nav-row.worktree";

/**
 * Tree keys: Up/Down/Home/End move between visible rows; Right expands a
 * project, or moves into its first worktree; Left collapses it, or moves
 * from a worktree up to its project. Enter and Space are the buttons' own.
 */
function treeKeys(e: KeyboardEvent<HTMLUListElement>) {
  const row = (e.target as HTMLElement).closest<HTMLElement>(TREE_ROW);
  if (!row || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(TREE_ROW)];
  if (moveFocus(rows, e.key, true)) return e.preventDefault();
  const project = row.matches(".project");
  const open = row.getAttribute("aria-expanded") === "true";
  if (e.key === "ArrowRight" && project) {
    e.preventDefault();
    if (!open) row.click();
    else row.closest("li")?.querySelector<HTMLElement>(".nav-row.worktree")?.focus();
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    if (project) {
      if (open) row.click();
    } else {
      row.closest("ul.nested")?.closest("li")?.querySelector<HTMLElement>(".nav-row.project")?.focus();
    }
  }
}

function ProjectTree({
  nav,
  store,
  state,
  machineName,
  onView,
}: {
  nav: Nav;
  store: Store | null;
  state: StoreState | null;
  machineName: string;
  onView: (v: View) => void;
}) {
  const list = useRef<HTMLUListElement>(null);
  const roving = useRoving(list, TREE_ROW);
  if (!state || !store) return <EmptyState className="tree-state">Connect {machineName} to see its projects.</EmptyState>;
  const projects = sortedProjects(state);
  const connected = state.client !== null;
  return (
    <>
      {state.errors.projects ? <ErrorState className="tree-state" message={state.errors.projects} /> : null}
      {state.errors.worktrees && projects.length > 0 ? <ErrorState className="tree-state" message={`Worktrees: ${state.errors.worktrees}`} /> : null}
      {!state.loaded && !state.errors.projects ? <LoadingState className="tree-state" label="Loading projects…" /> : null}
      {state.loaded && projects.length === 0 && !state.errors.projects ? <EmptyState className="tree-state">No projects yet. Add one with + above.</EmptyState> : null}
      <ul className="tree" ref={list} onKeyDown={treeKeys} {...roving}>
        {projects.map((p) => (
          <ProjectNode
            key={p.id}
            store={store}
            project={p}
            worktrees={projectWorktrees(state, p.id)}
            agents={state.agents}
            prs={state.prs}
            view={nav.view}
            open={!nav.isProjectClosed(nav.machine, p.id)}
            onToggle={() => nav.toggleProject(nav.machine, p.id)}
            onView={onView}
            connected={connected}
          />
        ))}
      </ul>
    </>
  );
}

function ProjectNode({
  store,
  project,
  worktrees,
  agents,
  prs,
  view,
  open,
  onToggle,
  onView,
  connected,
}: {
  store: Store;
  project: Project;
  worktrees: Worktree[];
  agents: ReadonlyMap<string, Agent>;
  prs: ReadonlyMap<string, WorktreePullRequest>;
  view: View;
  open: boolean;
  onToggle: () => void;
  onView: (v: View) => void;
  connected: boolean;
}) {
  const [creating, setCreating] = useState(false);

  return (
    <li>
      <div className="project-row">
        <button type="button" className="nav-row project" data-rk={`p:${project.id}`} aria-expanded={open} title={project.path} onClick={onToggle}>
          <span className={`caret ${open ? "open" : ""}`} aria-hidden>
            <Icon icon={ChevronRight} size={ICON.sm} />
          </span>
          <span className="grow ellipsis">{project.name}</span>
        </button>
        <IconButton
          icon={Plus}
          label={`New worktree in ${project.name}`}
          disabled={!connected}
          onClick={() => {
            if (!open) onToggle();
            setCreating((v) => !v);
          }}
        />
      </div>
      {creating ? (
        <NewWorktreeForm
          store={store}
          project={project}
          onCancel={() => setCreating(false)}
          onDone={(w) => {
            setCreating(false);
            onView({ kind: "worktree", worktreeId: w.id });
          }}
        />
      ) : null}
      {open ? (
        <ul className="tree nested">
          {worktrees.map((w) => {
            const mine = [...agents.values()].filter((a) => a.worktreeId === w.id);
            const active = view.kind === "worktree" && view.worktreeId === w.id;
            return (
              <li key={w.id}>
                <button
                  type="button"
                  className={`nav-row worktree ${active ? "active" : ""}`}
                  data-rk={`w:${w.id}`}
                  aria-current={active ? "page" : undefined}
                  title={`${worktreeBranch(w) || "no branch"} · ${w.path}`}
                  onClick={() => onView({ kind: "worktree", worktreeId: w.id })}
                >
                  <span className="branch-glyph" aria-hidden>
                    <Icon icon={w.isMain ? GitCommitVertical : GitBranch} size={ICON.sm} />
                  </span>
                  <span className="grow ellipsis mono">{worktreeLabel(w, project.name)}</span>
                  <PrBadge entry={prs.get(w.id)} />
                  {w.dirty ? (
                    <span className="dirty" role="img" title="Uncommitted changes" aria-label="uncommitted changes">
                      <Icon icon={PencilLine} size={12} />
                    </span>
                  ) : null}
                  {mine.map((a) => (
                    <StatusMark
                      key={a.id}
                      status={a.status}
                      small
                      label={`${a.kind}: ${statusLabel(a.status)}`}
                      title={`${a.kind}: ${statusLabel(a.status)}${a.statusDetail ? ` · ${a.statusDetail}` : ""}`}
                    />
                  ))}
                </button>
              </li>
            );
          })}
          {worktrees.length === 0 ? <li className="quiet indent">No worktrees listed.</li> : null}
        </ul>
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

/** Bottom row: the selected machine, and the menu that switches it and opens Machines and Settings. */
function WorkspaceMenu({
  nav,
  hostState,
  status,
  machineLabel,
  onView,
}: {
  nav: Nav;
  hostState: StoreState;
  status: ConnectionStatus;
  machineLabel: (machineId: string) => string;
  onView: (v: View) => void;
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
          <MenuSeparator />
          <MenuItem onClick={() => (close(), onView({ kind: "machines" }))}>Machines</MenuItem>
          <MenuItem onClick={() => (close(), onView({ kind: "files" }))} disabled={!linked && nav.machine === ""}>
            Files
          </MenuItem>
          <MenuItem onClick={() => (close(), onView({ kind: "agents", tab: "profiles" }))}>Agent profiles</MenuItem>
          <MenuItem onClick={() => (close(), onView({ kind: "settings" }))}>Settings</MenuItem>
        </>
      )}
    </MenuButton>
  );
}
