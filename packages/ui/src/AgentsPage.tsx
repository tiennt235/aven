import { useEffect, useState } from "react";
import type { AgentKind } from "@aven/protocol";
import { AgentsDashboard } from "./AgentsDashboard.js";
import type { MachineEntry } from "./fleet.js";
import { EmptyState, ErrorState, LoadingState } from "./primitives/States.js";
import { Tabs, panelProps } from "./primitives/Tabs.js";
import { ProfilesPanel } from "./profiles/ProfilesPanel.js";
import { agentsTabs, type AgentsTab, type ProfileDraftRequest } from "./view.js";
import { KindIcon } from "./kinds/kindIcons.js";
import { ICON } from "./icons.js";

const tabLabels: Record<AgentsTab, string> = { runs: "Runs", profiles: "Profiles", providers: "Providers" };

/**
 * The Agents destination: Runs (every agent on every connected machine),
 * Profiles (one machine's agent profiles) and Providers (the agent CLIs each
 * machine has).
 */
export function AgentsPage({
  entries,
  machine,
  machineLabel,
  tab,
  onTab,
  onOpen,
  onRestart,
  newProfile,
  profileDraft,
  savedProfile,
}: {
  entries: MachineEntry[];
  /** Aven's Edit…: a profile to open unsaved in the editor. */
  profileDraft?: ProfileDraftRequest | undefined;
  /** A profile saved from Aven's card: the list reloads and selects it. */
  savedProfile?: { name: string; seq: number } | undefined;
  /** The machine the sidebar shows: where Profiles starts. */
  machine: string;
  machineLabel: (machineId: string) => string;
  tab: AgentsTab;
  onTab: (tab: AgentsTab) => void;
  /** Open the New profile menu (quick create); a new number each time. */
  newProfile?: number | undefined;
  onOpen: (machineId: string, worktreeId: string, sessionId: string) => void;
  onRestart?: (machineId: string, agentId: string, resume: boolean) => Promise<unknown>;
}) {
  return (
    <div className="agents-page">
      <Tabs
        label="Agents"
        idPrefix="agents"
        className="page-tabs"
        value={tab}
        onChange={onTab}
        items={agentsTabs.map((id) => ({ id, label: tabLabels[id] }))}
      />
      <div className="agents-panel" {...panelProps("agents", tab)}>
        {tab === "runs" ? (
          <AgentsDashboard entries={entries} machineLabel={machineLabel} onOpen={onOpen} onRestart={onRestart} />
        ) : tab === "profiles" ? (
          <MachineProfiles entries={entries} machine={machine} machineLabel={machineLabel} newProfile={newProfile} draft={profileDraft} saved={savedProfile} />
        ) : (
          <Providers entries={entries} machineLabel={machineLabel} />
        )}
      </div>
    </div>
  );
}

/** Profiles live in ~/.aven/profiles on each machine: pick the machine, then edit its profiles. */
function MachineProfiles({
  entries,
  machine,
  machineLabel,
  newProfile,
  draft,
  saved,
}: {
  entries: MachineEntry[];
  machine: string;
  machineLabel: (id: string) => string;
  newProfile?: number | undefined;
  draft?: ProfileDraftRequest | undefined;
  saved?: { name: string; seq: number } | undefined;
}) {
  const [picked, setPicked] = useState(machine);
  // Switching machine in the sidebar moves the picker with it.
  // A draft from Aven also brings the picker back to its machine (the sidebar's).
  useEffect(() => setPicked(machine), [machine, draft?.seq]);
  // The sidebar's machine is listed even before it ever connected.
  const ids = [...new Set([...entries.map((e) => e.id), machine])];
  const id = ids.includes(picked) ? picked : machine;
  const client = entries.find((e) => e.id === id)?.state.client;
  return (
    <div className="agents-profiles">
      <div className="agents-toolbar">
        <label className="agents-picker">
          <span className="profile-label">Machine</span>
          <select className="machine-select" value={id} onChange={(e) => setPicked(e.target.value)}>
            {ids.map((m) => (
              <option key={m} value={m}>
                {`${machineLabel(m)}${entries.find((e) => e.id === m)?.state.client ? "" : " (not connected)"}`}
              </option>
            ))}
          </select>
        </label>
        <p className="muted small">Profiles are YAML files in ~/.aven/profiles on {machineLabel(id)}.</p>
      </div>
      {client ? (
        <ProfilesPanel key={id} client={client} openNew={newProfile} draft={id === machine ? draft : undefined} saved={id === machine ? saved : undefined} />
      ) : (
        <EmptyState title={`${machineLabel(id)} is not connected`}>Connect it from Machines to edit its agent profiles.</EmptyState>
      )}
    </div>
  );
}

/** Each connected machine's agent CLIs: installed with its version, or why not. */
function Providers({ entries, machineLabel }: { entries: MachineEntry[]; machineLabel: (id: string) => string }) {
  const connected = entries.filter((e) => e.state.client);
  if (connected.length === 0) return <EmptyState title="No machine connected">Agent CLIs are listed once a machine's daemon is connected.</EmptyState>;
  return (
    <div className="providers">
      {connected.map((e) => (
        <section key={e.id} className="provider-machine" aria-label={machineLabel(e.id)}>
          <h2>{machineLabel(e.id)}</h2>
          <KindList kinds={e.state.agentKinds} error={e.state.errors.agentKinds} loaded={e.state.loaded} />
        </section>
      ))}
    </div>
  );
}

function KindList({ kinds, error, loaded }: { kinds: AgentKind[] | null; error?: string; loaded: boolean }) {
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
