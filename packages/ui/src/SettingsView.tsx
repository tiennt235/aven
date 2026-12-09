import { RemoteAccessSettings } from "./access/index.js";
import type { PickDirectory } from "./forms.js";
import type { ReactNode } from "react";
import { VaultSettings } from "./knowledge/index.js";
import { EmptyState, ErrorState } from "./primitives/States.js";
import { setSetting, useSettings } from "./settings.js";
import { ShortcutMap } from "./ShortcutMap.js";
import { StatusBarSettings } from "./statusbar/index.js";
import { TerminalSettings } from "./TerminalSettings.js";
import type { StoreState } from "./store.js";
import { UpdatesSettings, type UpdatesHost, type UpdateView } from "./updates/index.js";

/**
 * App settings: remote access (host, local socket only), where agents'
 * URLs open, agent profiles, and what the app is connected to.
 */
export function SettingsView({
  hostState,
  localClient,
  embeddedBrowser,
  onProfiles,
  pickDirectory,
  assistant,
  projectsFolder,
  updates,
  updateView,
}: {
  hostState: StoreState;
  /** This client talks to the host daemon over its local socket (desktop), not through remote access. */
  localClient: boolean;
  embeddedBrowser: boolean;
  onProfiles: () => void;
  /** Native folder picker (desktop) for "Use a local folder". */
  pickDirectory?: PickDirectory | undefined;
  /** Settings › Assistant (the CLI, model and clearing conversations). */
  assistant?: ReactNode;
  /** Settings › Projects folder (where clones go, per machine). */
  projectsFolder?: ReactNode;
  /** The desktop shell's updater; web clients have none and show no Updates section. */
  updates?: UpdatesHost | undefined;
  updateView?: UpdateView | null;
}) {
  const settings = useSettings();
  const info = hostState.info;
  const client = hostState.client;
  return (
    <div className="page settings">
      <section className="panel">
        {/* RemoteAccessSettings brings its own heading. */}
        {localClient && client ? null : <h2>Remote access</h2>}
        {localClient && client ? (
          <RemoteAccessSettings client={client} />
        ) : localClient ? (
          <EmptyState>Not connected to the daemon. Remote access settings appear once it is.</EmptyState>
        ) : (
          <p className="muted">
            This device reaches {info?.hostname ?? "the computer"} through remote access. Turning the listener on or off, pairing devices and
            revoking them only work on that computer itself (the daemon accepts these calls on its local socket only), so a paired device
            cannot widen its own access. Open Settings in the Aven desktop app there.
          </p>
        )}
      </section>

      {updates ? (
        <section className="panel" aria-label="Updates">
          <h2>Updates</h2>
          <UpdatesSettings host={updates} view={updateView ?? null} />
        </section>
      ) : null}

      <section className="panel" aria-label="Browser">
        <h2>Browser</h2>
        <label className="setting">
          <span>Open URLs from agents in</span>
          <select className="machine-select" value={settings.openUrlsIn} onChange={(e) => setSetting("openUrlsIn", e.target.value as "system" | "aven")}>
            <option value="system">System browser</option>
            <option value="aven">Aven browser</option>
          </select>
        </label>
        <p className="quiet">
          {embeddedBrowser
            ? "Aven opens them in the browser pane of the agent's worktree; localhost URLs on remote machines are forwarded first."
            : "This client has no embedded browser: Aven browser tabs show a link to open."}{" "}
          Saved on this device.
        </p>
      </section>

      <section className="panel" aria-label="Terminal">
        <h2>Terminal</h2>
        <label className="setting setting-check">
          <input type="checkbox" checked={settings.confirmCloseRunning} onChange={(e) => setSetting("confirmCloseRunning", e.target.checked)} />
          <span>Ask before closing a running terminal</span>
        </label>
        <p className="quiet">
          Closing a worktree tab whose shell or agent still runs asks whether to stop it or keep it running in the background. Off: the ×
          stops it. Saved on this device.
        </p>
      </section>

      {projectsFolder ? (
        <section className="panel" aria-label="Projects folder">
          <h2>Projects folder</h2>
          {projectsFolder}
        </section>
      ) : null}
      <section className="panel" aria-label="Terminal">
        <h2>Terminal</h2>
        <TerminalSettings />
      </section>

      <section className="panel" aria-label="Status bar">
        <h2>Status bar</h2>
        <StatusBarSettings />
      </section>

      <section className="panel" aria-label="Knowledge">
        <h2>Knowledge</h2>
        {client ? (
          <VaultSettings client={client} pickDirectory={localClient ? pickDirectory : undefined} />
        ) : (
          <EmptyState>Not connected to the daemon. Vault settings appear once it is.</EmptyState>
        )}
      </section>

      <section className="panel" aria-label="Agents">
        <h2>Agents</h2>
        <p className="muted">
          Agent profiles are reusable agent setups (CLI, model, system prompt, MCP servers, tools) kept as YAML in ~/.aven/profiles on each
          machine. Start one from a worktree's Start agent menu.
        </p>
        <button type="button" className="btn" onClick={onProfiles}>
          Open agent profiles
        </button>
        <label className="setting setting-check">
          <input
            type="checkbox"
            checked={settings.instantClaudeSkipPermissions}
            onChange={(e) => setSetting("instantClaudeSkipPermissions", e.target.checked)}
          />
          <span>Instant Claude Code: skip permission prompts</span>
        </label>
        <p className="quiet">
          Claude Code started from the instant-session window runs with --dangerously-skip-permissions. Worktree agents and profiles are
          not affected. Saved on this device.
        </p>
      </section>

      {assistant ? (
        <section className="panel" aria-label="Assistant">
          <h2>Assistant</h2>
          {assistant}
        </section>
      ) : null}

      <section className="panel" aria-label="Keyboard shortcuts">
        <h2>Keyboard shortcuts</h2>
        <ShortcutMap />
      </section>

      <section className="panel" aria-label="About">
        <h2>About</h2>
        {info ? (
          <dl className="facts">
            <dt>Host</dt>
            <dd>{info.hostname}</dd>
            <dt>Daemon</dt>
            <dd>avend {info.version}</dd>
            <dt>Protocol</dt>
            <dd>{info.protocolVersion}</dd>
            <dt>Platform</dt>
            <dd>
              {info.os}/{info.arch}
            </dd>
            <dt>Connection</dt>
            <dd>{localClient ? "local socket" : "remote access"}</dd>
          </dl>
        ) : (
          hostState.errors.info ? <ErrorState message={hostState.errors.info} /> : <EmptyState>Not connected to the daemon.</EmptyState>
        )}
      </section>
    </div>
  );
}
