import { CODEX_USAGE_HINT, StartClaudeButton, USAGE_HINT } from "./StatusBar.js";
import { setSetting, useSettings } from "../settings.js";

/** Whether the status bar shows at all (either half is on). */
export function useStatusBarVisible(): boolean {
  const s = useSettings();
  return s.statusBarStats || s.statusBarUsage;
}

/** Settings › Status bar: which halves of the bar show. Saved on this device. */
export function StatusBarSettings() {
  const s = useSettings();
  return (
    <>
      <label className="setting setting-check">
        <input type="checkbox" checked={s.statusBarStats} onChange={(e) => setSetting("statusBarStats", e.target.checked)} />
        <span>Machine stats (CPU, memory, disk, network of the selected machine)</span>
      </label>
      <label className="setting setting-check">
        <input type="checkbox" checked={s.statusBarUsage} onChange={(e) => setSetting("statusBarUsage", e.target.checked)} />
        <span>Claude Code and Codex usage</span>
      </label>
      <p className="quiet">Usage is what the CLIs report; Aven reads no credentials and makes no API calls for it. Stats are read only while the bar shows them. Saved on this device.</p>
      <section className="sb-settings-usage" aria-labelledby="sb-usage-h">
        <h3 id="sb-usage-h">Subscription usage</h3>
        <dl className="sb-settings-sources">
          <dt>Claude Code</dt>
          <dd>
            <span>{USAGE_HINT}</span>
            <StartClaudeButton />
          </dd>
          <dt>Codex</dt>
          <dd>{CODEX_USAGE_HINT}</dd>
        </dl>
      </section>
    </>
  );
}
