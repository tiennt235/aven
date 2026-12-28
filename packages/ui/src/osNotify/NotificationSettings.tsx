import { setSetting, useSettings, type OsNotifySound, type Settings } from "../settings.js";
import type { OsNotificationsControl } from "./useOsNotifications.js";

type Toggle = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];

/** Settings › Notifications: macOS notifications and the Dock count (desktop on macOS), and which sessions notify. */
export function NotificationSettings({ os }: { os: OsNotificationsControl | null }) {
  const settings = useSettings();
  const off = !settings.osNotify;
  const check = (key: Toggle, label: string, disabled = false) => (
    <label className="setting setting-check">
      <input type="checkbox" checked={settings[key]} disabled={disabled} onChange={(e) => setSetting(key, e.target.checked)} />
      <span>{label}</span>
    </label>
  );
  return (
    <div className="notification-settings">
      {os ? (
        <>
          {check("osNotify", "Show macOS notifications")}
          <p className="quiet">
            Banners from every connected machine while another app is in front. Aven has to be running; closing its window is fine. Do Not
            Disturb and Focus are followed.
          </p>
          <div className={`setting-sub ${off ? "off" : ""}`} role="group" aria-label="Notify when">
            {check("osNotifyAttention", "An agent needs input or fails", off)}
            {check("osNotifyFinished", "An agent finishes its turn", off)}
            {check("osNotifyPrs", "Pull request checks fail or changes are requested", off)}
            <label className="setting">
              <span>Play a sound for</span>
              <select className="machine-select" value={settings.osNotifySound} disabled={off} onChange={(e) => setSetting("osNotifySound", e.target.value as OsNotifySound)}>
                <option value="attention">Needs input and failures</option>
                <option value="all">Every notification</option>
                <option value="never">None</option>
              </select>
            </label>
          </div>
          <div className="setting-actions">
            <button type="button" className="btn" disabled={off} onClick={os.sendTest}>
              Send a test
            </button>
            <button type="button" className="btn" onClick={os.openSettings}>
              Open macOS settings
            </button>
          </div>
          {os.refused ? (
            <p className="form-error" role="status">
              macOS refused the last notification. Allow Aven in System Settings › Notifications, then send a test.
            </p>
          ) : (
            <p className="quiet">If a test does not appear, allow Aven in the macOS settings.</p>
          )}
          {check("dockBadge", "Show the unread count on the Dock icon")}
          <p className="quiet">The same number as the bell in the sidebar. macOS has to allow Aven's notifications for it to show.</p>
        </>
      ) : null}
      {check("notifyChildFinished", "Notify when agent-opened sessions finish")}
      <p className="quiet">
        Sessions another agent opened (workers, helpers) always notify when they need input or fail. Off: their finished turns stay quiet,
        since the agent that opened them reads the result. {os ? "Applies to the bell and to macOS. " : ""}Saved on this device.
      </p>
    </div>
  );
}
