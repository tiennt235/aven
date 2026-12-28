import { useEffect, useState, useSyncExternalStore } from "react";
import { Sparkles } from "lucide-react";
import type { AgentKind } from "@aven/protocol";
import { describeError } from "../errors.js";
import { Icon, ICON } from "../icons.js";
import { isMac } from "../nav.js";
import { ErrorState, LoadingState } from "../primitives/States.js";
import { CommandSettings } from "./Commands.js";
import { ASSISTANT_CLIS } from "./model.js";
import type { AssistantStore } from "./store.js";
import "./assistant.css";

/** Settings › Assistant: the CLI it runs, an optional model, and clearing every conversation. */
export function AssistantSettingsSection({ store, kinds }: { store: AssistantStore; kinds: AgentKind[] | null }) {
  const s = useSyncExternalStore(store.subscribe, store.getState);
  useEffect(() => {
    if (!s.settings && s.connected) void store.loadSettings();
  }, [store, s.settings, s.connected]);
  const [model, setModel] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [cleared, setCleared] = useState("");

  if (!s.connected) return <p className="muted">Not connected to the daemon. Assistant settings appear once it is.</p>;
  if (!s.settings) return s.settingsError ? <ErrorState message={s.settingsError} onRetry={() => void store.loadSettings()} /> : <LoadingState />;
  const settings = s.settings;
  const modelValue = model ?? settings.model;
  /** A remote daemon's machine: these settings, the CLI and its login are that machine's. */
  const where = settings.remote ? settings.machine || "this machine" : "this computer";

  const save = (cli: string, m: string) => {
    setError("");
    setSaved("");
    store.saveSettings(cli, m).then(
      () => setSaved("Saved"),
      (e) => setError(describeError(e)),
    );
  };

  return (
    <>
      <label className="setting">
        <span>CLI</span>
        <select className="machine-select" value={settings.cli} onChange={(e) => save(e.target.value, modelValue)}>
          {ASSISTANT_CLIS.map((c) => {
            const k = kinds?.find((x) => x.id === c.id);
            const missing = kinds !== null && (!k || !k.installed);
            return (
              <option key={c.id} value={c.id} disabled={missing && c.id !== settings.cli}>
                {c.name}
                {missing ? " (not installed)" : ""}
              </option>
            );
          })}
        </select>
      </label>
      <label className="setting">
        <span>Model</span>
        <input
          className="input asst-model"
          value={modelValue}
          placeholder="The CLI's default"
          spellCheck={false}
          onChange={(e) => setModel(e.target.value)}
          onBlur={() => modelValue.trim() !== settings.model && save(settings.cli, modelValue.trim())}
          onKeyDown={(e) => e.key === "Enter" && modelValue.trim() !== settings.model && save(settings.cli, modelValue.trim())}
        />
      </label>
      <p className="quiet">
        The assistant runs your own CLI headless on {where}, with read access to Aven through a local MCP server. The model is passed to
        the CLI's own --model flag. Open it with {isMac() ? "⌘J" : "Ctrl+J"} or the sidebar's
        <Icon icon={Sparkles} size={ICON.sm} /> Ask Aven.
      </p>
      {error ? <p className="form-error">{error}</p> : saved ? <p className="quiet" role="status">{saved}</p> : null}
      {settings.webFetch ? <WebSettings store={store} where={where} /> : null}
      <CommandSettings store={store} where={where} />
      {confirm ? (
        <div className="confirm slim" role="alertdialog" aria-label="Confirm clear">
          <p>Delete every assistant conversation on {where}? This cannot be undone.</p>
          <div className="row">
            <button
              type="button"
              className="btn danger small-btn"
              autoFocus
              onClick={() =>
                store.clearAll().then(
                  (n) => {
                    setConfirm(false);
                    setCleared(n === 1 ? "Deleted 1 conversation" : `Deleted ${n} conversations`);
                  },
                  (e) => {
                    setConfirm(false);
                    setError(describeError(e));
                  },
                )
              }
            >
              Delete all
            </button>
            <button type="button" className="btn small-btn" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="row">
          <button type="button" className="btn" onClick={() => (setCleared(""), setConfirm(true))}>
            Clear all conversations
          </button>
          {cleared ? (
            <span className="quiet" role="status">
              {cleared}
            </span>
          ) : null}
        </div>
      )}
    </>
  );
}

/**
 * Settings › Assistant › Web, per machine like the rest of the section: Claude Code's WebSearch on or off,
 * page fetches asked on a card or off, and the sites "Always allow" added, each removable. Hidden for a
 * daemon that predates web tools (empty web_fetch).
 */
function WebSettings({ store, where }: { store: AssistantStore; where: string }) {
  const settings = useSyncExternalStore(store.subscribe, store.getState).settings!;
  const [error, setError] = useState("");
  const save = (web: Parameters<AssistantStore["saveWebSettings"]>[0]) => {
    setError("");
    store.saveWebSettings(web).catch((e) => setError(describeError(e)));
  };
  const hosts = settings.fetchAllowedHosts;
  const codex = settings.cli === "codex";
  return (
    <div className="asst-web-settings">
      <h3>Web</h3>
      <p className="quiet">
        {codex
          ? "Web search and page fetches are Claude Code tools; with Codex the assistant runs without them."
          : `The assistant runs Claude Code's own web tools on ${where}. Search results and pages are treated as untrusted text.`}
      </p>
      <label className="setting setting-check">
        <input type="checkbox" checked={settings.webSearch} onChange={(e) => save({ webSearch: e.target.checked })} />
        <span>Web search</span>
      </label>
      <label className="setting">
        <span>Open web pages</span>
        <select value={settings.webFetch} onChange={(e) => save({ webFetch: e.target.value as "ask" | "off" })}>
          <option value="ask">Ask every time</option>
          <option value="off">Off</option>
        </select>
      </label>
      <p className="quiet">
        Ask: every page waits for Allow on a card in the thread or in Telegram, and no answer within 5 minutes counts as no. Local network
        addresses and URLs carrying long codes are refused without asking. Off: the assistant cannot open pages.
      </p>
      <div className="setting asst-sites">
        <span id="asst-sites-label">Allowed sites</span>
        {hosts.length === 0 ? (
          <p className="quiet">None. "Always allow" on a page card adds its site here.</p>
        ) : (
          <ul aria-labelledby="asst-sites-label">
            {hosts.map((h) => (
              <li key={h}>
                <span className="mono">{h}</span>
                <button type="button" className="btn ghost small-btn" aria-label={`Remove ${h}`} onClick={() => save({ allowedHosts: hosts.filter((x) => x !== h) })}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {error ? <p className="form-error">{error}</p> : null}
    </div>
  );
}

/** Sidebar bottom row: opens or closes the assistant; shows its shortcut. */
export function AssistantButton({ store }: { store: AssistantStore }) {
  const open = useSyncExternalStore(store.subscribe, () => store.getState().open);
  const keys = isMac() ? "⌘J" : "Ctrl+J";
  return (
    <button
      type="button"
      className="foot-btn asst-btn"
      aria-keyshortcuts="Meta+J Control+J"
      aria-pressed={open}
      title={`Ask Aven (${keys})`}
      onClick={() => store.toggle()}
    >
      <Icon icon={Sparkles} size={ICON.md} />
      <span className="nav-label grow">Ask Aven</span>
      <kbd className="nav-label palette-kbd">{keys}</kbd>
    </button>
  );
}
