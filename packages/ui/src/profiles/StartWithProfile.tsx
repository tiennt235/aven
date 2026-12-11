import { useEffect, useId, useState, type FormEvent } from "react";
import { ChevronRight } from "lucide-react";
import type { Agent, AgentProfile, AvenClient, Project, Worktree } from "@aven/protocol";
import { worktreeLabel, worktreeOrder } from "../model.js";
import { useAction } from "../useAction.js";
import { Icon, ICON } from "../icons.js";
import { isMac } from "../nav.js";
import "../create/create.css";

/** The client calls StartWithProfile uses; an AvenClient has them all. */
export type StartWithProfileClient = Pick<AvenClient, "listAgentProfiles" | "listProjects" | "listWorktrees" | "startAgent">;

/** The Where select's value for the machine itself: an instant agent in the home folder. */
export const MACHINE_TARGET = "@machine";

export interface StartWithProfileProps {
  client: StartWithProfileClient;
  /**
   * Worktree selected at first (opened from a worktree); the user can pick another.
   * Without one the machine itself is selected: the agent runs in the home folder.
   */
  worktreeId?: string;
  /** Agent selected at first (the Agents page's Start). */
  profile?: string;
  /** The machine the client talks to: its name, and whether it is this computer. */
  machine?: { name: string; host: boolean };
  onStarted?: (agent: Agent) => void;
}

/** The Where option for the machine: "This computer (delulu) · home folder", or "build-01 · home folder". */
export function machineTargetLabel(machine: { name: string; host: boolean } | undefined): string {
  if (!machine) return "This machine · home folder";
  if (machine.host) return machine.name && machine.name !== "This computer" ? `This computer (${machine.name}) · home folder` : "This computer · home folder";
  return `${machine.name} · home folder`;
}

/**
 * Start a saved agent (a profile): pick it and where it runs (the machine's home folder, or a worktree),
 * give a task for this run.
 */
export function StartWithProfile({ client, worktreeId = "", profile: initialProfile = "", machine, onStarted }: StartWithProfileProps) {
  const [profiles, setProfiles] = useState<AgentProfile[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [worktrees, setWorktrees] = useState<Worktree[]>([]);
  const [profile, setProfile] = useState(initialProfile);
  const [target, setTarget] = useState(worktreeId || MACHINE_TARGET);
  const [prompt, setPrompt] = useState("");
  const load = useAction();
  const start = useAction();
  const ids = useId();

  useEffect(() => {
    let live = true;
    void load.run(async () => {
      const [pl, projs, wts] = await Promise.all([client.listAgentProfiles(), client.listProjects(), client.listWorktrees()]);
      if (!live) return;
      setProfiles(pl.profiles);
      setProjects(projs);
      setWorktrees([...wts].sort(worktreeOrder));
      setProfile((p) => p || pl.profiles[0]?.name || "");
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  const chosen = profiles?.find((p) => p.name === profile);
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? "";
  // A profile that makes its own worktree needs one to branch from: the machine is not offered.
  const needsWorktree = !!chosen?.newWorktree;
  useEffect(() => {
    if (needsWorktree && target === MACHINE_TARGET && worktrees[0]) setTarget(worktrees[0].id);
  }, [needsWorktree, target, worktrees]);
  const onMachine = target === MACHINE_TARGET;
  const ready = !!chosen && !!target && !(onMachine && needsWorktree);
  const startingPrompt = chosen?.initialPrompt?.trim() ?? "";
  const firstLine = startingPrompt.split("\n")[0] ?? "";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosen || !ready || start.busy) return;
    const where = onMachine ? { instant: true, cwd: "" } : { worktreeId: target };
    const a = await start.run(() => client.startAgent({ ...where, profile: chosen.name, kind: chosen.kind, prompt: prompt.trim(), cols: 120, rows: 32 }));
    if (a) {
      setPrompt("");
      onStarted?.(a);
    }
  };

  if (profiles !== null && profiles.length === 0) {
    return <p className="muted">No agents yet. Create one on the Agents page.</p>;
  }
  return (
    <form className="create-form start-with-profile" onSubmit={submit} aria-label="Start a saved agent">
      <div className="create-field">
        <label className="create-label" htmlFor={`${ids}-agent`}>
          Agent
        </label>
        <select id={`${ids}-agent`} className="input" value={profile} disabled={!profiles} onChange={(e) => setProfile(e.target.value)}>
          {profiles?.map((p) => (
            <option key={p.name} value={p.name}>
              {p.name}
            </option>
          ))}
        </select>
        {chosen?.description ? <span className="quiet">{chosen.description}</span> : null}
      </div>
      <div className="create-field">
        <label className="create-label" htmlFor={`${ids}-where`}>
          Runs in
        </label>
        <select id={`${ids}-where`} className="input" value={target} disabled={!profiles} onChange={(e) => setTarget(e.target.value)}>
          <option value={MACHINE_TARGET} disabled={needsWorktree}>
            {machineTargetLabel(machine)}
          </option>
          {worktrees.map((w) => (
            <option key={w.id} value={w.id}>
              {[projectName(w.projectId), worktreeLabel(w, projectName(w.projectId))].filter(Boolean).join(" / ")}
            </option>
          ))}
        </select>
        {needsWorktree ? (
          <span className="quiet">Runs in a new worktree branched from the one picked.</span>
        ) : onMachine ? (
          <span className="quiet">
            {machine && !machine.host
              ? "Machine-wide, in no project. Listed on Home and on this page while it runs."
              : "Machine-wide, in no project. Opens in the instant-session window."}
          </span>
        ) : null}
      </div>
      {startingPrompt ? (
        <details className="starting-prompt">
          <summary>
            <span className="caret" aria-hidden="true">
              <Icon icon={ChevronRight} size={ICON.sm} />
            </span>
            <span className="starting-prompt-head">
              <span className="create-label">Starting prompt, sent first</span>
              <span className="starting-prompt-line">{firstLine}</span>
            </span>
          </summary>
          <pre className="starting-prompt-text">{startingPrompt}</pre>
        </details>
      ) : null}
      <div className="create-field">
        <label className="create-label" htmlFor={`${ids}-task`}>
          Task for this run (optional)
        </label>
        <textarea
          id={`${ids}-task`}
          className="input mono"
          rows={3}
          value={prompt}
          aria-describedby={`${ids}-task-help`}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit(e);
          }}
        />
        <span className="quiet" id={`${ids}-task-help`}>
          {chosen && startingPrompt ? `Sent after ${chosen.name}'s starting prompt. ` : ""}
          This run only, not saved. {isMac() ? "⌘↩" : "Ctrl+Enter"} starts.
        </span>
      </div>
      <div className="row">
        <button type="submit" className="btn primary" disabled={start.busy || !ready}>
          Start
        </button>
      </div>
      {load.error ? <p className="form-error" role="alert">{load.error}</p> : null}
      {start.error ? <p className="form-error" role="alert">{start.error}</p> : null}
    </form>
  );
}
