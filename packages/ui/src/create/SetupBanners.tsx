import { useState } from "react";
import { Wrench, X } from "lucide-react";
import { AgentSetupWait, AgentStatus, WorktreeSetupState, type Agent, type Project, type Worktree } from "@aven/protocol";
import { Icon, ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import type { Store, StoreState } from "../store.js";
import { useAction } from "../useAction.js";
import { ProjectSetupDialog } from "./ProjectSetup.js";
import "./create.css";

const kindName = (state: StoreState, a: Agent) => state.agentKinds?.find((k) => k.id === a.kind)?.displayName ?? a.kind;

/**
 * Agents of this worktree held back by its setup script: while it runs,
 * "<agent> starts when setup finishes" with Start now; when it failed, a
 * danger line with Start anyway and Don't start. Both open the setup
 * terminal. Agents without a session have no tab, so this is where they show.
 */
export function SetupWaitBanners({
  store,
  state,
  worktree,
  connected,
  activeSessionId,
  onActivate,
}: {
  store: Store;
  state: StoreState;
  worktree: Worktree;
  connected: boolean;
  /** The terminal in front: "Open setup terminal" goes while it is the setup one. */
  activeSessionId?: string;
  onActivate: (sessionId: string) => void;
}) {
  const action = useAction();
  const held = [...state.agents.values()].filter((a) => a.worktreeId === worktree.id && a.setupWait !== AgentSetupWait.UNSPECIFIED && !a.sessionId);
  if (held.length === 0) return null;
  const setupSession = worktree.setup?.sessionId && state.sessions.has(worktree.setup.sessionId) ? worktree.setup.sessionId : "";
  const exit = worktree.setup?.exitCode ?? 0;
  const start = async (a: Agent) => {
    const next = await action.run(() => store.startAgentNow(a.id));
    if (next?.sessionId) onActivate(next.sessionId);
  };
  return (
    <>
      {held.map((a) => {
        const failed = a.setupWait === AgentSetupWait.FAILED;
        const name = kindName(state, a);
        return (
          <div key={a.id} className={`agent-banner setup-wait ${failed ? "error" : ""}`} role={failed ? "alert" : "status"}>
            <StatusMark status={failed ? AgentStatus.ERROR : AgentStatus.STARTING} small decorative />
            <span className="grow">
              {failed
                ? `Setup failed${worktree.setup?.state === WorktreeSetupState.FAILED && exit >= 0 ? ` (exit code ${exit})` : ""}. ${name} did not start.`
                : `${name} starts when setup finishes.`}
            </span>
            <div className="row">
              {setupSession && setupSession !== activeSessionId ? (
                <button type="button" className="btn ghost" onClick={() => onActivate(setupSession)}>
                  Open setup terminal
                </button>
              ) : null}
              {failed ? (
                <button type="button" className="btn ghost" disabled={!connected || action.busy} onClick={() => void action.run(() => store.stopAgent(a.id))}>
                  Don't start
                </button>
              ) : null}
              <button type="button" className={`btn ${failed ? "" : "ghost"}`} disabled={!connected || action.busy} onClick={() => void start(a)}>
                {failed ? "Start anyway" : "Start now"}
              </button>
            </div>
            {action.error ? <span className="form-error">{action.error}</span> : null}
          </div>
        );
      })}
    </>
  );
}

const DISMISS_KEY = "aven.setupHintDismissed";

function dismissedProjects(): Set<string> {
  try {
    const raw = globalThis.localStorage?.getItem(DISMISS_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * Once per project: a new worktree whose project had no setup script gets
 * a quiet line offering to create one. Dismissing it is remembered for the
 * project on this client.
 */
export function NoSetupHint({ store, worktree, project }: { store: Store; worktree: Worktree; project: Project | undefined }) {
  const [dismissed, setDismissed] = useState(() => (project ? dismissedProjects().has(project.id) : true));
  const [open, setOpen] = useState(false);
  if (!project || dismissed || worktree.setup?.state !== WorktreeSetupState.NONE || project.setupScript) return null;
  const dismiss = () => {
    const all = dismissedProjects();
    all.add(project.id);
    try {
      globalThis.localStorage?.setItem(DISMISS_KEY, JSON.stringify([...all]));
    } catch {
      // Private mode: dismissed for this view only.
    }
    setDismissed(true);
  };
  return (
    <div className="setup-hint">
      <Icon icon={Wrench} size={ICON.sm} />
      <span className="grow">
        No setup script ran: {project.name} has none.{" "}
        <button type="button" className="link-btn inline" onClick={() => setOpen(true)}>
          Create one
        </button>
      </span>
      <IconButton icon={X} label="Dismiss for this project" onClick={dismiss} />
      {open ? <ProjectSetupDialog store={store} project={project} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}
