import { useEffect, useState } from "react";
import { MachineState, type Machine } from "@aven/protocol";
import type { Connection, ConnectionStatus } from "./connection.js";

/** How long "connecting" may last before it is worth a line (a normal start takes less). */
export const CONNECTING_GRACE_MS = 1000;

/**
 * The link to the daemon, shown only when it is not fine: connecting for
 * more than a second, or disconnected with the reason and Retry. A
 * selected remote that is down gets a line too. Nothing when all is well.
 */
export function ConnectionBanner({
  status,
  connection,
  remote,
  onMachines,
}: {
  status: ConnectionStatus;
  connection: Connection;
  /** The selected remote machine, when one is selected. */
  remote?: Machine | undefined;
  onMachines: () => void;
}) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (status.state !== "connecting") return;
    const t = setTimeout(() => setSlow(true), CONNECTING_GRACE_MS);
    return () => clearTimeout(t);
  }, [status.state]);

  if (status.state === "connecting") {
    if (!slow) return null;
    return (
      <div className="daemon-banner conn-banner" role="status">
        <span className="spinner" aria-hidden />
        <span>Connecting to the Aven daemon…</span>
        {connection.retry ? (
          <button type="button" className="btn small-btn" onClick={() => connection.retry?.()}>
            Retry now
          </button>
        ) : null}
      </div>
    );
  }
  if (status.state === "disconnected") {
    return (
      <div className="daemon-banner conn-banner bad" role="alert">
        <span>
          <strong>Not connected to the Aven daemon.</strong> {status.reason}
          {/[.…]$/.test(status.reason) ? "" : "."} Showing the last known state.
        </span>
        {connection.retry ? (
          <button type="button" className="btn small-btn" onClick={() => connection.retry?.()}>
            Retry
          </button>
        ) : null}
      </div>
    );
  }
  if (remote && (remote.state === MachineState.DISCONNECTED || remote.state === MachineState.ERROR)) {
    return (
      <div className="daemon-banner conn-banner bad" role="status">
        <span>
          <strong>{remote.name} is not connected.</strong> {remote.stateDetail ? `${remote.stateDetail}. ` : ""}Showing its last known state.
        </span>
        <button type="button" className="btn small-btn" onClick={onMachines}>
          Machines
        </button>
      </div>
    );
  }
  return null;
}
