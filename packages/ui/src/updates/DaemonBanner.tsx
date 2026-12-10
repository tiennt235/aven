import { RotateCw } from "lucide-react";
import { IconButton } from "../primitives/IconButton.js";
import { count } from "./useUpdates.js";
import type { DaemonHost, DaemonNotice } from "./types.js";

/**
 * After an update, when the old background service still runs terminals or
 * agents and could not be updated in place: restart it now, or Later (only
 * while the protocol still matches). An in-place update shows nothing here
 * (a toast says it, see upgradeToast).
 */
export function DaemonBanner({ host, notice }: { host: DaemonHost; notice: DaemonNotice }) {
  if (notice.state === "none" || notice.state === "upgraded") return null;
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
        <IconButton icon={RotateCw} label="Try again" onClick={() => host.send({ op: "restart" })} />
      </div>
    );
  }
  const stops = [notice.terminals ? count(notice.terminals, "terminal") : "", notice.agents ? count(notice.agents, "agent") : ""].filter(Boolean).join(" and ");
  const why = notice.protocolMismatch
    ? "and this version of Aven cannot talk to it"
    : notice.upgradeError
      ? `and updating it in place failed (${notice.upgradeError})`
      : "and cannot update while it runs";
  return (
    <div className="daemon-banner" role="alert">
      <span>
        The background service is still {notice.running} (Aven is {notice.bundled}), {why}. Restarting stops {stops}
        {notice.agents ? "; you can resume agents from Home" : ""}.
      </span>
      <button type="button" className="btn primary" onClick={() => host.send({ op: "restart" })}>
        Restart now
      </button>
      {notice.protocolMismatch ? null : (
        <button type="button" className="btn ghost" onClick={() => host.send({ op: "later" })}>
          Later
        </button>
      )}
    </div>
  );
}
