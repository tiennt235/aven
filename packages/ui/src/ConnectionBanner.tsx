import { useEffect, useState } from "react";
import { MachineState, type Machine } from "@aven/protocol";
import { RotateCw } from "lucide-react";
import { ICON } from "./icons.js";
import { IconButton } from "./primitives/IconButton.js";
import type { Connection, ConnectionStatus } from "./connection.js";

/**
 * When the link to the host daemon was lost, while it stays lost (reconnect attempts included), else null.
 * The page then shows the last known state "as of" this time: the banner and Home say the same thing.
 */
export function useLostAt(status: ConnectionStatus): number | null {
  const [lostAt, setLostAt] = useState<number | null>(status.state === "disconnected" ? Date.now() : null);
  useEffect(() => {
    if (status.state === "connected") setLostAt(null);
    else if (status.state === "disconnected") setLostAt((t) => t ?? Date.now());
  }, [status.state]);
  return lostAt;
}

/** "14:02": the time of day the state on screen dates from. */
export function clockTime(unixMs: number): string {
  return new Date(unixMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** A daemon error as a parenthetical: no trailing full stop, so the sentence around it stays one sentence. */
export function reasonText(reason: string): string {
  return reason.trim().replace(/[.…]+$/, "");
}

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
  lostAt = null,
  onMachines,
  onRetryRemote,
  remoteStale = true,
}: {
  status: ConnectionStatus;
  /** When the link was lost (useLostAt): the time the last known state dates from. */
  lostAt?: number | null;
  connection: Connection;
  /** The selected remote machine, when one is selected. */
  remote?: Machine | undefined;
  onMachines: () => void;
  /** Connects the selected remote again (its connection failed). */
  onRetryRemote?: (() => void) | undefined;
  /** The selected remote's last known state is on screen (it was listed in this window). */
  remoteStale?: boolean;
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
          <IconButton icon={RotateCw} iconSize={ICON.sm} label="Retry now" onClick={() => connection.retry?.()} />
        ) : null}
      </div>
    );
  }
  if (status.state === "disconnected") {
    return (
      <div className="daemon-banner conn-banner bad" role="alert">
        <span>
          <strong>Not connected to the Aven daemon</strong>
          {reasonText(status.reason) ? ` (${reasonText(status.reason)})` : ""}. Showing the last known state
          {lostAt !== null ? `, as of ${clockTime(lostAt)}` : ""}.
        </span>
        {connection.retry ? (
          <IconButton icon={RotateCw} iconSize={ICON.sm} label="Retry" onClick={() => connection.retry?.()} />
        ) : null}
      </div>
    );
  }
  if (remote && (remote.state === MachineState.DISCONNECTED || remote.state === MachineState.ERROR)) {
    return (
      <div className="daemon-banner conn-banner bad" role="status">
        <span>
          <strong>{remote.name} is not connected.</strong> {remote.stateDetail ? `${remote.stateDetail}.` : ""}
          {remoteStale ? " Showing its last known state." : ""}
        </span>
        {remote.state === MachineState.ERROR && onRetryRemote ? (
          <IconButton icon={RotateCw} iconSize={ICON.sm} label="Retry" onClick={onRetryRemote} />
        ) : null}
        <button type="button" className="btn small-btn" onClick={onMachines}>
          Machines
        </button>
      </div>
    );
  }
  return null;
}
