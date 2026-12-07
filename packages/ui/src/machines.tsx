import { useEffect, useState, type DragEvent, type FormEvent } from "react";
import { MachineState, type Machine, type SshConfigHost } from "@aven/protocol";
import type { ConnectionStatus } from "./connection.js";
import { DRAG_TYPE, getDragPayload, type DragPayload } from "./fileEnv.js";
import type { Store, StoreState } from "./store.js";
import { useAction } from "./useAction.js";

const stateText: Record<MachineState, string> = {
  [MachineState.UNSPECIFIED]: "unknown",
  [MachineState.DISCONNECTED]: "disconnected",
  [MachineState.CONNECTING]: "connecting",
  [MachineState.CONNECTED]: "connected",
  [MachineState.ERROR]: "error",
};

export function machineStateText(m: Machine): string {
  return stateText[m.state] ?? "unknown";
}

/** Dot class shared with the host's connection dot. */
export function machineDot(m: Machine): string {
  switch (m.state) {
    case MachineState.CONNECTED:
      return "connected";
    case MachineState.CONNECTING:
      return "connecting";
    case MachineState.ERROR:
      return "disconnected";
    default:
      return "idle";
  }
}

export function sshTarget(m: Machine): string {
  if (m.target.case !== "ssh") return m.target.case ?? "";
  const t = m.target.value;
  return `${t.user ? `${t.user}@` : ""}${t.host}${t.port ? `:${t.port}` : ""}`;
}

/** The Machines section of the sidebar: the host, then each remote machine. */
export function MachineList({
  hostStore,
  hostState,
  status,
  selected,
  onSelect,
  onDropPath,
}: {
  hostStore: Store;
  hostState: StoreState;
  status: ConnectionStatus;
  /** Selected machine id, or null when the view is not about one machine. */
  selected: string | null;
  onSelect: (machineId: string) => void;
  /** Something from a Files view dropped on a machine row: copy it there. */
  onDropPath?: (machineId: string, p: DragPayload) => void;
}) {
  const [dropOn, setDropOn] = useState<string | null>(null);
  /** Drag handlers for a machine row that can take a drop (connected only). */
  const dropProps = (id: string, ok: boolean) =>
    onDropPath && ok
      ? {
          onDragOver: (e: DragEvent) => {
            if (![...e.dataTransfer.types].includes(DRAG_TYPE)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            setDropOn(id);
          },
          onDragLeave: () => setDropOn(null),
          onDrop: (e: DragEvent) => {
            e.preventDefault();
            setDropOn(null);
            const p = getDragPayload(e.dataTransfer);
            if (p) onDropPath(id, p);
          },
        }
      : {};
  const [adding, setAdding] = useState(false);
  const machines = [...hostState.machines.values()].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <div className="section-head first">
        <h2>Machines</h2>
        <button
          type="button"
          className="icon-btn"
          title="Add machine"
          aria-label="Add machine"
          disabled={status.state !== "connected"}
          onClick={() => setAdding((v) => !v)}
        >
          +
        </button>
      </div>
      <button
        className={`nav-row machine ${selected === "" ? "active" : ""} ${dropOn === "" ? "drop" : ""}`}
        type="button"
        onClick={() => onSelect("")}
        {...dropProps("", status.state === "connected")}
      >
        <span className={`dot ${status.state}`} aria-hidden />
        <span className="grow ellipsis">{hostState.info?.hostname ?? "This computer"}</span>
        <span className="machine-kind">host</span>
      </button>
      {machines.map((m) => (
        <button
          key={m.id}
          className={`nav-row machine ${selected === m.id ? "active" : ""} ${dropOn === m.id ? "drop" : ""}`}
          type="button"
          {...dropProps(m.id, m.state === MachineState.CONNECTED)}
          title={`${sshTarget(m)} · ${machineStateText(m)}${m.stateDetail ? ` · ${m.stateDetail}` : ""}`}
          onClick={() => onSelect(m.id)}
        >
          <span className={`dot ${machineDot(m)}`} aria-hidden />
          <span className="grow machine-text">
            <span className="ellipsis">{m.name}</span>
            {m.state === MachineState.CONNECTING || m.state === MachineState.ERROR ? (
              <span className={`machine-progress ellipsis ${m.state === MachineState.ERROR ? "bad" : ""}`}>
                {m.stateDetail || machineStateText(m)}
              </span>
            ) : null}
          </span>
          <span className="machine-kind">ssh</span>
        </button>
      ))}
      {hostState.errors.machines ? <p className="quiet">Remote machines: {hostState.errors.machines}</p> : null}
      {adding ? (
        <AddMachineForm
          store={hostStore}
          onCancel={() => setAdding(false)}
          onDone={(m) => {
            setAdding(false);
            onSelect(m.id);
          }}
        />
      ) : null}
    </>
  );
}

/** Pick a host from ~/.ssh/config or type one; connects right away by default. */
export function AddMachineForm({ store, onDone, onCancel }: { store: Store; onDone: (m: Machine) => void; onCancel: () => void }) {
  const [hosts, setHosts] = useState<SshConfigHost[] | null>(null);
  const [hostsError, setHostsError] = useState<string | null>(null);
  const [host, setHost] = useState("");
  const [user, setUser] = useState("");
  const [port, setPort] = useState("");
  const [name, setName] = useState("");
  const [connect, setConnect] = useState(true);
  const { busy, error, run } = useAction();
  const lookup = useAction();

  useEffect(() => {
    let live = true;
    void lookup.run(() => store.listSshConfigHosts()).then((h) => live && setHosts(h ?? []));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store]);
  useEffect(() => setHostsError(lookup.error), [lookup.error]);

  const pick = (h: SshConfigHost) => {
    setHost(h.alias);
    setName(h.alias);
    setUser("");
    setPort("");
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = port.trim() ? Number(port) : 0;
    const m = await run(() => store.addMachine(name.trim() || host.trim(), host.trim(), user.trim(), Number.isFinite(p) ? p : 0, connect));
    if (m) onDone(m);
  };

  return (
    <form className="inline-form" onSubmit={submit} aria-label="Add machine">
      {hosts && hosts.length > 0 ? (
        <div className="ssh-hosts" role="group" aria-label="Hosts from ~/.ssh/config">
          {hosts.map((h) => (
            <button
              key={h.alias}
              type="button"
              className={`chip ${host === h.alias ? "active" : ""}`}
              title={`${h.user ? `${h.user}@` : ""}${h.hostname || h.alias}${h.port ? `:${h.port}` : ""}`}
              onClick={() => pick(h)}
            >
              {h.alias}
            </button>
          ))}
        </div>
      ) : null}
      {hostsError ? <p className="quiet">~/.ssh/config: {hostsError}</p> : null}
      <input className="input mono" aria-label="SSH host" placeholder="host or ~/.ssh/config alias" value={host} onChange={(e) => setHost(e.target.value)} autoFocus />
      <div className="row">
        <input className="input mono" aria-label="SSH user" placeholder="user" value={user} onChange={(e) => setUser(e.target.value)} />
        <input className="input mono port" aria-label="SSH port" placeholder="22" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} />
      </div>
      <input className="input" aria-label="Machine name" placeholder={`name (default: ${host || "host"})`} value={name} onChange={(e) => setName(e.target.value)} />
      <label className="check">
        <input type="checkbox" checked={connect} onChange={(e) => setConnect(e.target.checked)} />
        Connect now
      </label>
      <div className="row">
        <button type="submit" className="btn primary" disabled={busy || !host.trim()}>
          Add machine
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </form>
  );
}

/** Facts and connect / disconnect / remove for one remote machine. */
export function MachinePanel({ hostStore, machine, onRemoved }: { hostStore: Store; machine: Machine; onRemoved: () => void }) {
  const action = useAction();
  const [confirm, setConfirm] = useState(false);
  const connected = machine.state === MachineState.CONNECTED;
  const connecting = machine.state === MachineState.CONNECTING;
  return (
    <section className="panel">
      <h2>Machine</h2>
      <dl className="facts">
        <dt>SSH</dt>
        <dd>{sshTarget(machine)}</dd>
        <dt>State</dt>
        <dd>
          {machineStateText(machine)}
          {machine.stateDetail ? <span className="muted"> · {machine.stateDetail}</span> : null}
        </dd>
        {machine.os ? (
          <>
            <dt>Platform</dt>
            <dd>
              {machine.os}/{machine.arch}
            </dd>
          </>
        ) : null}
        {machine.daemonVersion ? (
          <>
            <dt>avend</dt>
            <dd>{machine.daemonVersion}</dd>
          </>
        ) : null}
      </dl>
      <div className="row panel-actions">
        {connected || connecting ? (
          <button type="button" className="btn" disabled={action.busy} onClick={() => action.run(() => hostStore.disconnectMachine(machine.id))}>
            Disconnect
          </button>
        ) : (
          <button type="button" className="btn primary" disabled={action.busy} onClick={() => action.run(() => hostStore.connectMachine(machine.id))}>
            Connect
          </button>
        )}
        {confirm ? (
          <>
            <span className="warn-text">Remove {machine.name}? Its remote daemon keeps running.</span>
            <button
              type="button"
              className="btn danger"
              disabled={action.busy}
              onClick={async () => {
                const ok = await action.run(async () => (await hostStore.removeMachine(machine.id), true));
                if (ok) onRemoved();
              }}
            >
              Remove machine
            </button>
            <button type="button" className="btn ghost" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" className="btn ghost" onClick={() => setConfirm(true)}>
            Remove…
          </button>
        )}
      </div>
      {action.error ? <p className="form-error" role="alert">{action.error}</p> : null}
    </section>
  );
}
