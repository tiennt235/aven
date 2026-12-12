import { useEffect, useMemo, useState } from "react";
import { AgentStatus, type Agent, type AgentKind } from "@aven/protocol";
import { agentEnded } from "./agents/Restart.js";
import { guardLeave } from "./leaveGuard.js";
import { HOST, type MachineEntry, type RemoteLink } from "./fleet.js";
import { Modal } from "./Modal.js";
import { worktreeLabel } from "./model.js";
import { EmptyState, ErrorState, LoadingState } from "./primitives/States.js";
import { ProfilesPanel, type Instance } from "./profiles/ProfilesPanel.js";
import { StartWithProfile } from "./profiles/StartWithProfile.js";
import { KindIcon } from "./kinds/kindIcons.js";
import { ICON } from "./icons.js";
import type { ProfileDraftRequest } from "./view.js";

/**
 * The Agents destination: the agents (saved agent definitions, "bots") of one
 * machine, each with its soul, prompt, skills, MCP servers, memory and
 * permission, and the instances of each that run there. Past runs and their
 * Resume conversation live on Home, in the worktree and in the palette.
 */
export function AgentsPage({
  entries,
  machine,
  machineLabel,
  onOpen,
  newProfile,
  profileDraft,
  savedProfile,
  linkOf,
}: {
  entries: MachineEntry[];
  /** A machine's connection (fleet.ts remoteLink): one that is connecting is not "not connected". */
  linkOf?: (machineId: string) => RemoteLink;
  /** Aven's Edit…: an agent to open unsaved in the editor. */
  profileDraft?: ProfileDraftRequest | undefined;
  /** An agent saved from Aven's card: the list reloads and selects it. */
  savedProfile?: { name: string; seq: number } | undefined;
  /** The machine the sidebar shows: where the page starts. */
  machine: string;
  machineLabel: (machineId: string) => string;
  /** Open the New agent menu (quick create); a new number each time. */
  newProfile?: number | undefined;
  onOpen: (machineId: string, worktreeId: string, sessionId: string) => void;
}) {
  const [picked, setPicked] = useState(machine);
  // Switching machine in the sidebar moves the picker with it.
  // A draft from Aven also brings the picker back to its machine (the sidebar's).
  useEffect(() => setPicked(machine), [machine, profileDraft?.seq]);
  const [starting, setStarting] = useState<string | null>(null);
  // The sidebar's machine is listed even before it ever connected.
  const ids = [...new Set([...entries.map((e) => e.id), machine])];
  const id = ids.includes(picked) ? picked : machine;
  const state = entries.find((e) => e.id === id)?.state;
  const client = state?.client;
  const label = machineLabel(id);

  // Running agents by the saved agent they started from.
  const instances = useMemo(() => {
    const m = new Map<string, Instance[]>();
    if (!state) return m;
    for (const a of state.agents.values()) {
      if (!a.profile || agentEnded(a)) continue;
      const wt = a.worktreeId ? state.worktrees.get(a.worktreeId) : undefined;
      const project = wt ? state.projects.get(wt.projectId) : undefined;
      const place = a.instant || !wt ? "instant" : `${project?.name ?? "project"} / ${worktreeLabel(wt, project?.name)}`;
      m.set(a.profile, [...(m.get(a.profile) ?? []), { agent: a, place }]);
    }
    // The ones waiting for an answer first, as on Home.
    const waits = (i: Instance) => (i.agent.status === AgentStatus.NEEDS_INPUT ? 0 : 1);
    for (const list of m.values()) list.sort((x, y) => waits(x) - waits(y));
    return m;
  }, [state]);
  const projectPaths = useMemo(() => (state ? [...state.projects.values()].map((p) => p.path).filter(Boolean) : []), [state]);

  return (
    <div className="agents-page">
      <div className="agents-toolbar">
        {ids.length > 1 ? (
          <label className="agents-picker">
            <span className="profile-label">Machine</span>
            <select className="machine-select" value={id} onChange={(e) => {
                const next = e.target.value;
                guardLeave(() => setPicked(next));
              }}>
              {ids.map((m) => (
                <option key={m} value={m}>
                  {`${machineLabel(m)}${entries.find((e) => e.id === m)?.state.client ? "" : " (not connected)"}`}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <p className="muted small">
          Agents are YAML files in <code>~/.aven/profiles</code> on {label}.
        </p>
      </div>
      {client && state ? (
        <ProfilesPanel
          key={id}
          client={client}
          openNew={newProfile}
          draft={id === machine ? profileDraft : undefined}
          saved={id === machine ? savedProfile : undefined}
          machineLabel={label}
          kinds={state.agentKinds}
          skipByDefault={state.agentSettings ? state.agentSettings.skipPermissions : null}
          instances={instances}
          projectPaths={projectPaths}
          onOpenInstance={(a: Agent) => onOpen(id, a.worktreeId, a.sessionId)}
          onStart={setStarting}
        />
      ) : linkOf?.(id) === "connecting" ? (
        <LoadingState label={`Connecting to ${label}…`} />
      ) : (
        <EmptyState title={`${label} is not connected`}>Connect it from Machines to see and edit its agents.</EmptyState>
      )}
      {starting && client ? (
        <Modal title={`Start ${starting}`} onClose={() => setStarting(null)}>
          <StartWithProfile
            client={client}
            profile={starting}
            machine={{ name: label, host: id === HOST }}
            onStarted={(a) => {
              setStarting(null);
              // A machine-wide agent, here or on a remote, opens in the instant window.
              if (a.sessionId) onOpen(id, a.worktreeId, a.sessionId);
            }}
          />
        </Modal>
      ) : null}
    </div>
  );
}

/**
 * Each connected machine's agent CLIs, installed with the version or why not (Settings › Agents; it was the
 * Agents page's Providers tab).
 */
export function AgentClis({ entries, machineLabel }: { entries: MachineEntry[]; machineLabel: (id: string) => string }) {
  const connected = entries.filter((e) => e.state.client);
  if (connected.length === 0) return <p className="quiet">Agent CLIs are listed once a machine's daemon is connected.</p>;
  return (
    <div className="providers">
      <h3>Agent CLIs</h3>
      <p className="quiet">What each machine can run, found on its PATH. Aven does not install CLIs.</p>
      {connected.map((e) => (
        <section key={e.id} className="provider-machine" aria-label={`Agent CLIs on ${machineLabel(e.id)}`}>
          <h4>{machineLabel(e.id)}</h4>
          <KindList kinds={e.state.agentKinds} error={e.state.errors.agentKinds} loaded={e.state.listed.has("agentKinds")} />
        </section>
      ))}
    </div>
  );
}

function KindList({ kinds, error, loaded }: { kinds: AgentKind[] | null; error?: string | undefined; loaded: boolean }) {
  if (error) return <ErrorState message={error} />;
  if (!kinds) return loaded ? <EmptyState>The daemon did not list its agent CLIs.</EmptyState> : <LoadingState />;
  if (kinds.length === 0) return <EmptyState>The daemon knows no agent CLIs.</EmptyState>;
  return (
    <ul className="provider-list">
      {kinds.map((k) => (
        <li key={k.id} className={`provider-row ${k.installed ? "installed" : "missing"}`}>
          <span className="provider-name">
            <KindIcon kind={k.id} size={ICON.sm} />
            {k.displayName || k.id}
          </span>
          <code className="provider-command">{k.command}</code>
          {k.installed ? (
            <span className="provider-state">
              <span className="tag ok">installed</span>
              <span className="mono ellipsis">{k.version || <span className="muted">version unknown</span>}</span>
            </span>
          ) : (
            <span className="provider-state">
              <span className="tag">not installed</span>
              {/* The daemon's words when it refuses to start this kind (agents.go). */}
              <span className="muted ellipsis">“{k.command}” not found on PATH</span>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
