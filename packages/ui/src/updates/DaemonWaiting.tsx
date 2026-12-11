import type { DaemonHost, DaemonNotice } from "./types.js";
import { stopsText } from "./DaemonBanner.js";

/**
 * Settings → Updates: the old background service that could not update in
 * place and is left running until its terminals and agents end, then
 * restarts by itself. One quiet line, the in-place error when there was
 * one, and Restart now for those who want it at once. Nothing otherwise.
 */
export function DaemonWaiting({ host, notice }: { host: DaemonHost; notice: DaemonNotice }) {
  if (notice.state !== "waiting") return null;
  const stops = stopsText(notice);
  return (
    <div className="daemon-waiting">
      <p className="quiet">
        The background service is still {notice.running}. It updates by itself when its last terminal and agent end.
        {notice.upgradeError ? ` Updating it in place failed: ${notice.upgradeError}.` : ""}
      </p>
      <div className="update-actions">
        <button type="button" className="btn" onClick={() => host.send({ op: "restart" })}>
          Restart now (stops {stops})
        </button>
      </div>
    </div>
  );
}
