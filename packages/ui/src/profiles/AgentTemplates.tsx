import { useEffect, useMemo, useState } from "react";
import { AgentStatus, type Agent } from "@aven/protocol";
import { agentEnded } from "../agents/Restart.js";
import { guardLeave } from "../leaveGuard.js";
import { HOST, type MachineEntry, type RemoteLink } from "../fleet.js";
import { Modal } from "../Modal.js";
import { worktreeLabel } from "../model.js";
import { EmptyState, LoadingState } from "../primitives/States.js";
import { ProfilesPanel, type Instance } from "./ProfilesPanel.js";
import { StartWithProfile } from "./StartWithProfile.js";
import type { ProfileDraftRequest } from "../view.js";

/**
 * The Agents page's Settings tab: the templates (saved agent profiles, YAML in ~/.aven/profiles) of one machine,
 * each with its soul, prompt, skills, MCP servers, memory and permission, and the instances of each that run
 * there. Agents (the sidebar) lists the bots started from them; past runs live on Home.
 */
export function AgentTemplates({
  entries,
  machine,
  machineLabel,
  onOpen,
  onOpenBot,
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
  /** A template started machine-wide (a bot): opens in the main area under Agents. */
  onOpenBot: (machineId: string, agentId: string) => void;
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
      const place = a.instant || !wt ? "machine-wide" : `${project?.name ?? "project"} / ${worktreeLabel(wt, project?.name)}`;
      m.set(a.profile, [...(m.get(a.profile) ?? []), { agent: a, place }]);
    }
    // The ones waiting for an answer first, as on Home.
    const waits = (i: Instance) => (i.agent.status === AgentStatus.NEEDS_INPUT ? 0 : 1);
    for (const list of m.values()) list.sort((x, y) => waits(x) - waits(y));
    return m;
  }, [state]);
  const projectPaths = useMemo(() => (state ? [...state.projects.values()].map((p) => p.path).filter(Boolean) : []), [state]);

  return (
    <div className="agents-page agent-templates">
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
          Templates are YAML files in <code>~/.aven/profiles</code> on {label}.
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
        <EmptyState title={`${label} is not connected`}>Connect it from Machines to see and edit its templates.</EmptyState>
      )}
      {starting && client ? (
        <Modal title={`Start ${starting}`} onClose={() => setStarting(null)}>
          <StartWithProfile
            client={client}
            profile={starting}
            machine={{ name: label, host: id === HOST }}
            onStarted={(a) => {
              setStarting(null);
              // Machine-wide, here or on a remote, it is a bot: its view under Agents.
              if (a.instant && a.profile) onOpenBot(id, a.id);
              else if (a.sessionId) onOpen(id, a.worktreeId, a.sessionId);
            }}
          />
        </Modal>
      ) : null}
    </div>
  );
}

