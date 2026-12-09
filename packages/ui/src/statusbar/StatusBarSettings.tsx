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
      <label className="check sb-setting">
        <input type="checkbox" checked={s.statusBarStats} onChange={(e) => setSetting("statusBarStats", e.target.checked)} />
        <span>Machine stats (CPU, memory, disk, network of the selected machine)</span>
      </label>
      <label className="check sb-setting">
        <input type="checkbox" checked={s.statusBarUsage} onChange={(e) => setSetting("statusBarUsage", e.target.checked)} />
        <span>Claude Code and Codex usage</span>
      </label>
      <p className="quiet">
        Usage is what the CLIs report: Claude Code after each reply in sessions Aven started, Codex in its session files. Aven makes no API calls for it.
        Stats are read only while the bar shows them. Saved on this device.
      </p>
    </>
  );
}
