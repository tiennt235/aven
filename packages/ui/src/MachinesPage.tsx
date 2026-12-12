import type { ReactNode } from "react";
import { MachineState, type Machine } from "@aven/protocol";
import type { ConnectionStatus } from "./connection.js";
import type { DragPayload } from "./fileEnv.js";
import { MachineList, MachinePanel } from "./machines.js";
import type { Store, StoreState } from "./store.js";

/** Machines: the host and remotes, the selected remote's controls, its daemon facts. */
export function MachinesPage({
  hostStore,
  hostState,
  status,
  machine,
  remote,
  state,
  onSelect,
  onAdded,
  onDropPath,
  children,
}: {
  hostStore: Store;
  hostState: StoreState;
  status: ConnectionStatus;
  machine: string;
  remote: Machine | undefined;
  state: StoreState | null;
  onSelect: (machineId: string) => void;
  /** A machine was just added: select it. */
  onAdded: (machineId: string) => void;
  onDropPath?: (machineId: string, p: DragPayload) => void;
  /** The selected machine's listening ports and forwards. */
  children?: ReactNode;
}) {
  const info = state?.info;
  // A paused remote store keeps showing its last lists; say so.
  const stale = remote && remote.state !== MachineState.CONNECTED;
  return (
    <div className="page machines-page">
      <section className="panel machine-list">
        <MachineList hostStore={hostStore} hostState={hostState} status={status} selected={machine} onSelect={onSelect} onAdded={onAdded} onDropPath={onDropPath} />
      </section>
      {remote ? <MachinePanel hostStore={hostStore} machine={remote} onRemoved={() => onSelect("")} /> : null}
      {stale ? (
        <p className="quiet">
          {remote.state === MachineState.CONNECTING ? `Showing the last known state while ${remote.name} connects.` : `Showing the last known state; ${remote.name} is not connected.`}
        </p>
      ) : null}
      {stale ? null : children}
      <section className="panel">
        <h2>Daemon</h2>
        {info ? (
          <dl className="facts">
            <dt>Version</dt>
            <dd>{info.version}</dd>
            <dt>Protocol</dt>
            <dd>{info.protocolVersion}</dd>
            <dt>Platform</dt>
            <dd>
              {info.os}/{info.arch}
            </dd>
            <dt>PID</dt>
            <dd>{info.pid}</dd>
            <dt>Started</dt>
            <dd>{new Date(Number(info.startedAtUnixMs)).toLocaleString()}</dd>
          </dl>
        ) : (
          <p className="quiet">
            {state?.errors.info ?? (status.state === "connected" && state?.client ? "Loading…" : "No daemon connection.")}
          </p>
        )}
        {state?.errors.events ? <p className="quiet">Live updates: {state?.errors.events}</p> : null}
      </section>
    </div>
  );
}
