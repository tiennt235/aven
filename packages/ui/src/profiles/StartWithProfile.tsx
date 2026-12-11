import { useEffect, useState, type FormEvent } from "react";
import type { Agent, AgentProfile, AvenClient, Project, Worktree } from "@aven/protocol";
import { worktreeLabel, worktreeOrder } from "../model.js";
import { useAction } from "../useAction.js";

/** The client calls StartWithProfile uses; an AvenClient has them all. */
export type StartWithProfileClient = Pick<AvenClient, "listAgentProfiles" | "listProjects" | "listWorktrees" | "startAgent">;

export interface StartWithProfileProps {
  client: StartWithProfileClient;
  /** Worktree selected at first; the user can pick another. */
  worktreeId?: string;
  /** Agent selected at first (the Agents page's Start). */
  profile?: string;
  onStarted?: (agent: Agent) => void;
}

/** Start a saved agent (a profile): pick it and a worktree, give a prompt. */
export function StartWithProfile({ client, worktreeId = "", profile: initialProfile = "", onStarted }: StartWithProfileProps) {
  const [profiles, setProfiles] = useState<AgentProfile[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [worktrees, setWorktrees] = useState<Worktree[]>([]);
  const [profile, setProfile] = useState(initialProfile);
  const [worktree, setWorktree] = useState(worktreeId);
  const [prompt, setPrompt] = useState("");
  const load = useAction();
  const start = useAction();

  useEffect(() => {
    let live = true;
    void load.run(async () => {
      const [pl, projs, wts] = await Promise.all([client.listAgentProfiles(), client.listProjects(), client.listWorktrees()]);
      if (!live) return;
      setProfiles(pl.profiles);
      setProjects(projs);
      setWorktrees([...wts].sort(worktreeOrder));
      setProfile((p) => p || pl.profiles[0]?.name || "");
      setWorktree((w) => w || wts[0]?.id || "");
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  const chosen = profiles?.find((p) => p.name === profile);
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? "";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosen || !worktree) return;
    const a = await start.run(() =>
      client.startAgent({ worktreeId: worktree, profile: chosen.name, kind: chosen.kind, prompt: prompt.trim(), cols: 120, rows: 32 }),
    );
    if (a) {
      setPrompt("");
      onStarted?.(a);
    }
  };

  if (profiles !== null && profiles.length === 0) {
    return <p className="muted">No agents yet. Create one on the Agents page.</p>;
  }
  return (
    <form className="inline-form start-with-profile" onSubmit={submit} aria-label="Start a saved agent">
      <div className="row">
        <select className="input" aria-label="Agent" value={profile} disabled={!profiles} onChange={(e) => setProfile(e.target.value)}>
          {profiles?.map((p) => (
            <option key={p.name} value={p.name}>
              {p.name}
            </option>
          ))}
        </select>
        <select className="input" aria-label="Worktree" value={worktree} disabled={!profiles} onChange={(e) => setWorktree(e.target.value)}>
          {worktrees.map((w) => (
            <option key={w.id} value={w.id}>
              {[projectName(w.projectId), worktreeLabel(w, projectName(w.projectId))].filter(Boolean).join(" / ")}
            </option>
          ))}
        </select>
      </div>
      {chosen?.description ? <p className="muted small">{chosen.description}</p> : null}
      {chosen?.newWorktree ? <p className="muted small">Runs in a new worktree branched from the one picked.</p> : null}
      <textarea
        className="input"
        aria-label="Prompt"
        rows={3}
        placeholder={chosen?.initialPrompt ? `after: ${chosen.initialPrompt}` : "prompt (optional)"}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
      />
      <div className="row">
        <button type="submit" className="btn primary" disabled={start.busy || !chosen || !worktree}>
          Start
        </button>
      </div>
      {load.error ? <p className="form-error" role="alert">{load.error}</p> : null}
      {start.error ? <p className="form-error" role="alert">{start.error}</p> : null}
    </form>
  );
}
