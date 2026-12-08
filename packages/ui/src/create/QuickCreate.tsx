import { useState, type FormEvent, type ReactNode } from "react";
import { Bot, FolderPlus, GitBranchPlus, Plus, SquareTerminal, Terminal, UserRoundPlus, type LucideIcon } from "lucide-react";
import type { Agent, Project, Session, Worktree } from "@aven/protocol";
import { describeError } from "../errors.js";
import { AddProjectForm, NewWorktreeForm, type PickDirectory } from "../forms.js";
import { Icon, ICON } from "../icons.js";
import { worktreeLabel } from "../model.js";
import { sortedProjects } from "../nav.js";
import { Dialog } from "../primitives/Dialog.js";
import { MenuButton, MenuItem, MenuSeparator } from "../primitives/Menu.js";
import type { Store, StoreState } from "../store.js";
import { useAction } from "../useAction.js";
import "./create.css";

export type CreateId = "new-worktree" | "start-agent" | "new-terminal" | "instant-session" | "new-profile" | "add-project";

/** One quick-create entry: what it makes, and why it cannot right now. */
export interface CreateAction {
  id: CreateId;
  label: string;
  icon: LucideIcon;
  /** Set when the action cannot run; shown next to it. */
  reason?: string;
  run: () => void;
}

export interface QuickCreateContext {
  /** The machine the sidebar shows. */
  machineName: string;
  store: Store | null;
  state: StoreState | null;
  /** The worktree open in the main area, if any. */
  worktree: Worktree | undefined;
  /** Whether the host daemon is connected (instant sessions run there). */
  hostConnected: boolean;
  pickDirectory?: PickDirectory | undefined;
  openWorktree: (worktreeId: string, sessionId?: string) => void;
  /** Opens the instant-session start menu. */
  startInstant: () => void;
  /** Agents > Profiles with the New menu open. */
  newProfile: () => void;
  onProjectAdded: (p: Project) => void;
  onError: (text: string) => void;
}

type Open = { kind: "worktree" } | { kind: "agent"; worktree: Worktree } | { kind: "project" } | null;

/**
 * The quick-create actions (new worktree, start agent, new terminal,
 * instant session, new profile, add project) for the sidebar's + menu and
 * the command palette, and the dialog the open one shows. Each reuses the
 * form or call the rest of the app already has.
 */
export function useQuickCreate(ctx: QuickCreateContext): { actions: CreateAction[]; dialog: ReactNode } {
  const [open, setOpen] = useState<Open>(null);
  const { store, state, worktree } = ctx;
  const connected = Boolean(store && state?.client);
  const offline = `${ctx.machineName} is not connected`;
  const noWorktree = "Open a worktree first";
  const projects = state ? sortedProjects(state) : [];
  const wtName = (w: Worktree) => worktreeLabel(w, state?.projects.get(w.projectId)?.name);
  const where = worktree ? ` in ${wtName(worktree)}` : "";

  const newTerminal = () => {
    if (!store || !worktree) return;
    store.createSession(worktree.id, 120, 32).then(
      (s: Session) => ctx.openWorktree(worktree.id, s.id),
      (e: unknown) => ctx.onError(`Could not open a terminal: ${describeError(e)}`),
    );
  };

  const actions: CreateAction[] = [
    {
      id: "new-worktree",
      label: "New worktree…",
      icon: GitBranchPlus,
      reason: !connected ? offline : projects.length === 0 ? "Add a project first" : undefined,
      run: () => setOpen({ kind: "worktree" }),
    },
    {
      id: "start-agent",
      label: `Start agent${where}…`,
      icon: Bot,
      reason: !connected ? offline : !worktree ? noWorktree : undefined,
      run: () => worktree && setOpen({ kind: "agent", worktree }),
    },
    {
      id: "new-terminal",
      label: `New terminal${where}`,
      icon: Terminal,
      reason: !connected ? offline : !worktree ? noWorktree : undefined,
      run: newTerminal,
    },
    {
      id: "instant-session",
      label: "Instant session…",
      icon: SquareTerminal,
      reason: ctx.hostConnected ? undefined : "This computer's daemon is not connected",
      run: ctx.startInstant,
    },
    { id: "new-profile", label: "New agent profile…", icon: UserRoundPlus, run: ctx.newProfile },
    {
      id: "add-project",
      label: "Add project…",
      icon: FolderPlus,
      reason: connected ? undefined : offline,
      run: () => setOpen({ kind: "project" }),
    },
  ];

  const close = () => setOpen(null);
  let dialog: ReactNode = null;
  if (open && store && state) {
    if (open.kind === "worktree") {
      dialog = (
        <Dialog title={`New worktree on ${ctx.machineName}`} onClose={close}>
          <NewWorktree
            store={store}
            projects={projects}
            initial={worktree?.projectId}
            onCancel={close}
            onDone={(w) => {
              close();
              ctx.openWorktree(w.id);
            }}
          />
        </Dialog>
      );
    } else if (open.kind === "agent") {
      dialog = (
        <Dialog title={`Start agent in ${wtName(open.worktree)}`} onClose={close}>
          <StartAgentForm
            store={store}
            state={state}
            worktreeId={open.worktree.id}
            onCancel={close}
            onStarted={(a) => {
              close();
              ctx.openWorktree(a.worktreeId, a.sessionId);
            }}
          />
        </Dialog>
      );
    } else {
      dialog = (
        <Dialog title={`Add project on ${ctx.machineName}`} onClose={close}>
          <AddProjectForm
            store={store}
            pickDirectory={ctx.pickDirectory}
            onCancel={close}
            onDone={(p) => {
              close();
              ctx.onProjectAdded(p);
            }}
          />
        </Dialog>
      );
    }
  }
  return { actions, dialog };
}

/** NewWorktreeForm with a project picker in front of it. */
function NewWorktree({
  store,
  projects,
  initial,
  onDone,
  onCancel,
}: {
  store: Store;
  projects: Project[];
  initial: string | undefined;
  onDone: (w: Worktree) => void;
  onCancel: () => void;
}) {
  const [projectId, setProjectId] = useState(initial ?? projects[0]?.id ?? "");
  const project = projects.find((p) => p.id === projectId);
  return (
    <div className="create-form">
      <label className="create-field">
        <span className="create-label">Project</span>
        <select className="input" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {project ? <NewWorktreeForm key={project.id} store={store} project={project} onDone={onDone} onCancel={onCancel} /> : null}
    </div>
  );
}

/** Pick an installed agent CLI and an optional first prompt; the same call as the worktree's Start agent menu. */
export function StartAgentForm({
  store,
  state,
  worktreeId,
  onStarted,
  onCancel,
}: {
  store: Store;
  state: StoreState;
  worktreeId: string;
  onStarted: (a: Agent) => void;
  onCancel: () => void;
}) {
  const kinds = state.agentKinds ?? [];
  const [kind, setKind] = useState(kinds.find((k) => k.installed)?.id ?? "");
  const [prompt, setPrompt] = useState("");
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const a = await run(() => store.startAgent(worktreeId, kind, prompt.trim(), 120, 32));
    if (a) onStarted(a);
  };
  if (state.errors.agentKinds) return <p className="form-error">{state.errors.agentKinds}</p>;
  if (!state.agentKinds) return <p className="muted">Loading…</p>;
  if (!kinds.some((k) => k.installed)) return <p className="muted">No agent CLI is installed on this machine. Agents › Providers lists what the daemon looked for.</p>;
  return (
    <form className="create-form" onSubmit={submit} aria-label="Start agent">
      <label className="create-field">
        <span className="create-label">Agent</span>
        <select className="input" value={kind} onChange={(e) => setKind(e.target.value)} autoFocus>
          {kinds.map((k) => (
            <option key={k.id} value={k.id} disabled={!k.installed}>
              {k.installed ? `${k.displayName} ${k.version}`.trim() : `${k.displayName} (not installed: ${k.command} not on PATH)`}
            </option>
          ))}
        </select>
      </label>
      <label className="create-field">
        <span className="create-label">First prompt (optional)</span>
        <textarea
          className="input mono"
          rows={3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit(e);
          }}
        />
      </label>
      <div className="row">
        <button type="submit" className="btn primary" disabled={busy || !kind}>
          Start
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** The sidebar's + menu: the quick-create actions, each disabled with its reason when it cannot run. */
export function QuickCreateMenu({ actions, collapsed }: { actions: CreateAction[]; collapsed: boolean }) {
  return (
    <MenuButton
      label={
        <>
          <Icon icon={Plus} size={ICON.md} />
          <span className="nav-label">Create</span>
        </>
      }
      buttonLabel="Create"
      menuLabel="Create"
      placement="up"
      buttonClassName={`foot-btn create-btn ${collapsed ? "rail" : ""}`}
      menuClassName="create-menu"
    >
      {(close) =>
        actions.map((a, i) => (
          <div key={a.id} role="none">
            {i === 5 ? <MenuSeparator /> : null}
            <MenuItem
              disabled={Boolean(a.reason)}
              aria-description={a.reason}
              onClick={() => {
                close();
                a.run();
              }}
            >
              <Icon icon={a.icon} size={ICON.md} />
              <span className="grow">
                {a.label}
                {a.reason ? <span className="create-reason">{a.reason}</span> : null}
              </span>
            </MenuItem>
          </div>
        ))
      }
    </MenuButton>
  );
}
