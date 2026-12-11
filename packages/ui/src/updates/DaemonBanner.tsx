import { RotateCw } from "lucide-react";
import { IconButton } from "../primitives/IconButton.js";
import { count } from "./useUpdates.js";
import type { DaemonHost, DaemonNotice } from "./types.js";

/** "2 terminals and 1 agent": what a restart of the background service stops. */
export function stopsText(n: { terminals: number; agents: number }): string {
  return [n.terminals ? count(n.terminals, "terminal") : "", n.agents ? count(n.agents, "agent") : ""].filter(Boolean).join(" and ");
}

/**
 * The page-top banner for the background service, only when nothing works
 * without a restart: the old one this app cannot talk to (protocol
 * mismatch), a restart under way, or one that failed. An old service that
 * still talks to the app waits quietly for its sessions to end (Settings →
 * Updates, DaemonWaiting); an in-place update shows a toast (upgradeToast).
 */
export function DaemonBanner({ host, notice }: { host: DaemonHost; notice: DaemonNotice }) {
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
  if (notice.state !== "outdated") return null;
  return (
    <div className="daemon-banner" role="alert">
      <span>
        The background service is still {notice.running} (Aven is {notice.bundled}), and this version of Aven cannot talk to it. Restarting
        stops {stopsText(notice)}
        {notice.agents ? "; you can resume agents from Home" : ""}.
      </span>
      <button type="button" className="btn primary" onClick={() => host.send({ op: "restart" })}>
        Restart now
      </button>
    </div>
  );
}
