import { count } from "./useUpdates.js";
import type { DaemonHost, DaemonNotice } from "./types.js";

/**
 * After an update, when the old background service still runs terminals or
 * agents: restart it now, or Later (only while the protocol still matches).
 */
export function DaemonBanner({ host, notice }: { host: DaemonHost; notice: DaemonNotice }) {
  if (notice.state === "none") return null;
  if (notice.state === "restarting") {
    return (
      <div className="daemon-banner" role="status">
        <span>Restarting the background service…</span>
      </div>
    );
  }
  if (notice.state === "failed") {
    return (
      <div className="daemon-banner" role="alert">
        <span>Restarting the background service failed: {notice.message}</span>
        <button type="button" className="btn" onClick={() => host.send({ op: "restart" })}>
          Try again
        </button>
      </div>
    );
  }
  const stops = [notice.terminals ? count(notice.terminals, "terminal") : "", notice.agents ? count(notice.agents, "agent") : ""].filter(Boolean).join(", ");
  return (
    <div className="daemon-banner" role="alert">
      <span>
        Aven updated, the background service is still {notice.running}.
        {notice.protocolMismatch
          ? ` This version of Aven cannot talk to it (protocol changed), so it has to restart. That stops ${stops}.`
          : ""}
      </span>
      <button type="button" className="btn primary" onClick={() => host.send({ op: "restart" })}>
        Restart it now (stops {stops})
      </button>
      {notice.protocolMismatch ? null : (
        <button type="button" className="btn ghost" onClick={() => host.send({ op: "later" })}>
          Later
        </button>
      )}
    </div>
  );
}
