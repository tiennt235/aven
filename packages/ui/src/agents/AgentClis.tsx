import type { AgentKind } from "@aven/protocol";
import type { MachineEntry } from "../fleet.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import { KindIcon } from "../kinds/kindIcons.js";
import { ICON } from "../icons.js";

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
