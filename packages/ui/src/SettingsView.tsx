import { RemoteAccessSettings } from "./access/index.js";
import type { PickDirectory } from "./forms.js";
import { VaultSettings } from "./knowledge/index.js";
import { setSetting, useSettings } from "./settings.js";
import type { StoreState } from "./store.js";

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
}: {
  hostState: StoreState;
  /** This client talks to the host daemon over its local socket (desktop), not through remote access. */
  localClient: boolean;
  embeddedBrowser: boolean;
  onProfiles: () => void;
  /** Native folder picker (desktop) for "Use a local folder". */
  pickDirectory?: PickDirectory | undefined;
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
          <p className="quiet">Not connected to the daemon.</p>
        ) : (
          <p className="muted">
            This device reaches {info?.hostname ?? "the computer"} through remote access. Turning the listener on or off, pairing devices and
            revoking them only work on that computer itself (the daemon accepts these calls on its local socket only), so a paired device
            cannot widen its own access. Open Settings in the Aven desktop app there.
          </p>
        )}
      </section>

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

      <section className="panel" aria-label="Knowledge">
        <h2>Knowledge</h2>
        {client ? (
          <VaultSettings client={client} pickDirectory={localClient ? pickDirectory : undefined} />
        ) : (
          <p className="quiet">Not connected to the daemon.</p>
        )}
      </section>

      <section className="panel" aria-label="Agents">
        <h2>Agents</h2>
        <p className="muted">
          Agent profiles are reusable agent setups (CLI, model, system prompt, MCP servers, tools) kept as YAML in ~/.aven/profiles on each
          machine. Start one from a worktree's Start agent menu.
        </p>
        <button type="button" className="btn" onClick={onProfiles}>
          Open Profiles
        </button>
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
          <p className="quiet">{hostState.errors.info ?? "Not connected to the daemon."}</p>
        )}
      </section>
    </div>
  );
}
