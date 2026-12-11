import { Play, Plus, RotateCw, Square, Trash2 } from "lucide-react";
import { ICON } from "./icons.js";
import { BrandMark } from "./kinds/kindIcons.js";
import { EmptyState, ErrorState, LoadingState } from "./primitives/States.js";
import { IconButton } from "./primitives/IconButton.js";
import { tablistKeys } from "./primitives/Tabs.js";
import { useEffect, useState, type DragEvent, type FormEvent } from "react";
import { CoderWorkspaceStatus, MachineState, RemoteDaemonUpdateState, type CoderStatus, type CoderWorkspace, type Machine, type SshConfigHost } from "@aven/protocol";
import type { ConnectionStatus } from "./connection.js";
import { DRAG_TYPE, getDragPayload, type DragPayload } from "./fileEnv.js";
import type { Store, StoreState } from "./store.js";
import { useAction } from "./useAction.js";
import { stopsText } from "./updates/DaemonBanner.js";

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
  if (m.target.case === "coder") return `coder:${m.target.value.workspace}${m.target.value.agent ? `.${m.target.value.agent}` : ""}`;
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
  onAdded = onSelect,
}: {
  hostStore: Store;
  hostState: StoreState;
  status: ConnectionStatus;
  /** Selected machine id, or null when the view is not about one machine. */
  selected: string | null;
  onSelect: (machineId: string) => void;
  /** Something from a Files view dropped on a machine row: copy it there. */
  onDropPath?: (machineId: string, p: DragPayload) => void;
  /** A machine was just added (default: select it). */
  onAdded?: (machineId: string) => void;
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
  const linked = status.state === "connected";
  const hostLabel = hostState.info?.hostname ?? "This computer";
  return (
    <>
      <div className="section-head first">
        <h2>All machines</h2>
        <IconButton icon={Plus} label="Add machine" disabled={status.state !== "connected"} onClick={() => setAdding((v) => !v)} />
      </div>
      <button
        className={`nav-row machine ${selected === "" ? "active" : ""} ${dropOn === "" ? "drop" : ""}`}
        type="button"
        onClick={() => onSelect("")}
        {...dropProps("", status.state === "connected")}
      >
        <span className={`dot ${status.state}`} aria-hidden />
        <span className="grow machine-name-text">{hostState.info?.hostname ?? "This computer"}</span>
        <span className="machine-kind">host</span>
      </button>
      {machines.map((m) => (
        <button
          key={m.id}
          className={`nav-row machine ${selected === m.id ? "active" : ""} ${dropOn === m.id ? "drop" : ""}`}
          type="button"
          {...dropProps(m.id, linked && m.state === MachineState.CONNECTED)}
          title={`${sshTarget(m)} · ${linked ? machineStateText(m) : `unknown: ${hostLabel} is not connected`}${linked && m.stateDetail ? ` · ${m.stateDetail}` : ""}`}
          onClick={() => onSelect(m.id)}
        >
          {/* Remote states come through the host; with the host link down they are stale. */}
          <span className={`dot ${linked ? machineDot(m) : "idle"}`} aria-hidden />
          <span className="grow machine-text">
            <span className="machine-name-text">{m.name}</span>
            {linked && (m.state === MachineState.CONNECTING || m.state === MachineState.ERROR) ? (
              <span className={`machine-progress ellipsis ${m.state === MachineState.ERROR ? "bad" : ""}`}>
                {m.stateDetail || machineStateText(m)}
              </span>
            ) : null}
          </span>
          <span className="machine-kind">{m.target.case === "coder" ? "coder" : "ssh"}</span>
        </button>
      ))}
      {hostState.errors.machines ? <ErrorState message={`Remote machines: ${hostState.errors.machines}`} /> : null}
      {adding ? (
        <AddMachine
          store={hostStore}
          machines={hostState.machines}
          onCancel={() => setAdding(false)}
          onDone={(m) => {
            setAdding(false);
            onAdded(m.id);
          }}
        />
      ) : null}
    </>
  );
}

/** Add machine: an SSH host, or a Coder workspace. */
export function AddMachine({
  store,
  machines,
  onDone,
  onCancel,
}: {
  store: Store;
  machines: ReadonlyMap<string, Machine>;
  onDone: (m: Machine) => void;
  onCancel: () => void;
}) {
  const [tab, setTab] = useState<"ssh" | "coder">("ssh");
  return (
    <div className="add-machine">
      <div className="seg" role="tablist" aria-label="Machine type" onKeyDown={tablistKeys}>
        <button type="button" role="tab" aria-selected={tab === "ssh"} className={tab === "ssh" ? "active" : ""} onClick={() => setTab("ssh")}>
          SSH
        </button>
        <button type="button" role="tab" aria-selected={tab === "coder"} className={tab === "coder" ? "active" : ""} onClick={() => setTab("coder")}>
          Coder
        </button>
      </div>
      {tab === "ssh" ? (
        <AddMachineForm store={store} onDone={onDone} onCancel={onCancel} />
      ) : (
        <CoderWorkspaces store={store} machines={machines} onDone={onDone} onCancel={onCancel} />
      )}
    </div>
  );
}

const coderStatusText: Record<CoderWorkspaceStatus, string> = {
  [CoderWorkspaceStatus.UNSPECIFIED]: "unknown",
  [CoderWorkspaceStatus.STARTING]: "starting",
  [CoderWorkspaceStatus.RUNNING]: "running",
  [CoderWorkspaceStatus.STOPPING]: "stopping",
  [CoderWorkspaceStatus.STOPPED]: "stopped",
  [CoderWorkspaceStatus.FAILED]: "failed",
  [CoderWorkspaceStatus.OTHER]: "other",
};

const coderDot: Partial<Record<CoderWorkspaceStatus, string>> = {
  [CoderWorkspaceStatus.RUNNING]: "connected",
  [CoderWorkspaceStatus.STARTING]: "connecting",
  [CoderWorkspaceStatus.STOPPING]: "connecting",
  [CoderWorkspaceStatus.FAILED]: "disconnected",
};

/** Coder workspaces from the coder CLI's login: start/stop, add as a machine. */
export function CoderWorkspaces({
  store,
  machines,
  onDone,
  onCancel,
}: {
  store: Store;
  machines: ReadonlyMap<string, Machine>;
  onDone: (m: Machine) => void;
  onCancel: () => void;
}) {
  const [status, setStatus] = useState<CoderStatus | null>(null);
  const [workspaces, setWorkspaces] = useState<CoderWorkspace[] | null>(null);
  const load = useAction();
  const act = useAction();
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = async () => {
    const st = await load.run(() => store.getCoderStatus());
    if (!st) return;
    setStatus(st);
    if (!st.authenticated) return setWorkspaces(null);
    const ws = await load.run(() => store.listCoderWorkspaces());
    if (ws) setWorkspaces(ws);
  };
  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store]);

  // Starting and stopping take a while; there are no events for it.
  const changing = workspaces?.some((w) => w.status === CoderWorkspaceStatus.STARTING || w.status === CoderWorkspaceStatus.STOPPING);
  useEffect(() => {
    if (!changing) return;
    const t = setInterval(() => void store.listCoderWorkspaces().then(setWorkspaces, () => {}), 3000);
    return () => clearInterval(t);
  }, [changing, store]);

  const ref = (w: CoderWorkspace) => `${w.owner}/${w.name}`;
  const run = async (w: CoderWorkspace, fn: () => Promise<unknown>) => {
    setBusy(w.id);
    await act.run(async () => {
      await fn();
      setWorkspaces(await store.listCoderWorkspaces());
    });
    setBusy(null);
  };
  const add = async (w: CoderWorkspace) => {
    setBusy(w.id);
    const m = await act.run(() => store.addCoderMachine(w.name, ref(w)));
    setBusy(null);
    if (m) onDone(m);
  };

  return (
    <div className="inline-form coder" aria-label="Coder workspaces">
      {status && !status.authenticated ? (
        <EmptyState title="Not logged in to Coder" className="coder-login">
          <p>
            Run <code className="mono">coder login &lt;deployment URL&gt;</code> in a terminal on this computer, then refresh.
          </p>
          {status.error ? <p className="muted">{status.error}</p> : null}
        </EmptyState>
      ) : null}
      {status?.authenticated ? (
        <p className="muted small">
          {status.username || "Signed in"} · {status.deploymentUrl}
        </p>
      ) : null}
      {load.error ? <ErrorState message={load.error} onRetry={() => void refresh()} /> : null}
      {!workspaces && !load.error && status?.authenticated !== false ? <LoadingState label="Listing Coder workspaces…" /> : null}
      {workspaces && workspaces.length === 0 ? <EmptyState>No workspaces. Create one in Coder first.</EmptyState> : null}
      {workspaces && workspaces.length > 0 ? (
        <ul className="coder-list">
          {workspaces.map((w) => {
            const m = w.machineId ? machines.get(w.machineId) : undefined;
            const mine = !status?.username || w.owner === status.username;
            return (
              <li key={w.id} aria-label={`Workspace ${w.name}`}>
                <div className="coder-ws">
                  <span className={`dot small ${coderDot[w.status] ?? "idle"}`} aria-hidden />
                  <span className="grow ellipsis" title={ref(w)}>
                    {mine ? w.name : ref(w)}
                    <span className="muted"> · {w.template}</span>
                  </span>
                  <span className="muted small">{coderStatusText[w.status]}</span>
                </div>
                <div className="row">
                  {w.status === CoderWorkspaceStatus.STOPPED || w.status === CoderWorkspaceStatus.FAILED ? (
                    <IconButton icon={Play} iconSize={ICON.sm} label="Start" disabled={busy !== null} onClick={() => void run(w, () => store.startCoderWorkspace(ref(w)))} />
                  ) : null}
                  {w.status === CoderWorkspaceStatus.RUNNING ? (
                    <IconButton icon={Square} iconSize={ICON.sm} label="Stop" disabled={busy !== null} onClick={() => void run(w, () => store.stopCoderWorkspace(ref(w)))} />
                  ) : null}
                  {m ? (
                    <button type="button" className="btn ghost small-btn" onClick={() => onDone(m)}>
                      Machine: {m.name}
                    </button>
                  ) : w.machineId ? (
                    <span className="muted small">added</span>
                  ) : (
                    <button type="button" className="btn primary small-btn" disabled={busy !== null} onClick={() => void add(w)}>
                      <BrandMark brand="coder" size={ICON.sm} />
                      Add as machine
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {act.error ? <p className="form-error" role="alert">{act.error}</p> : null}
      <div className="row">
        <IconButton icon={RotateCw} label={load.busy ? "Loading…" : "Refresh"} busy={load.busy} onClick={() => void refresh()} />
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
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
      {hostsError ? <ErrorState message={`~/.ssh/config: ${hostsError}`} /> : null}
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
        <dt>{machine.target.case === "coder" ? "Coder" : "SSH"}</dt>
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
          <IconButton icon={Trash2} label="Remove" onClick={() => setConfirm(true)} />
        )}
      </div>
      {action.error ? <p className="form-error" role="alert">{action.error}</p> : null}
      <MachineUpdate hostStore={hostStore} machine={machine} />
    </section>
  );
}

/**
 * What is said after an in-place update of a machine's avend: in its toast
 * (naming the machine), or on its own panel (inPanel).
 */
export function machineUpgradedText(m: Machine, inPanel = false): { text: string; bad?: boolean } | null {
  const u = m.daemonUpdate;
  if (u?.state !== RemoteDaemonUpdateState.UPGRADED) return null;
  const avend = inPanel ? "avend" : `avend on ${m.name}`;
  if (!u.kept) {
    return { text: `${avend} updated to ${u.toVersion}, but it restarted: terminals and agents that were running there stopped.`, bad: true };
  }
  const base = `${avend} updated in place from ${u.fromVersion} to ${u.toVersion}; its terminals and agents kept running.`;
  return { text: u.lost.length ? `${base} Not kept: ${u.lost.join("; ")}.` : base };
}

/**
 * The end of a machine's panel while its avend is not the host's version:
 * like Settings › Updates for the host (DaemonWaiting), one quiet line and
 * Restart now while the old daemon waits for its last terminal and agent;
 * the reason when a restart came back old; a quiet note after an in-place
 * update. Nothing otherwise.
 */
export function MachineUpdate({ hostStore, machine }: { hostStore: Store; machine: Machine }) {
  const action = useAction();
  const u = machine.daemonUpdate;
  if (!u || machine.state !== MachineState.CONNECTED) return null;
  const restart = (label: string) => (
    <div className="update-actions">
      <button type="button" className="btn" disabled={action.busy} onClick={() => action.run(() => hostStore.restartMachineDaemon(machine.id))}>
        {label}
      </button>
    </div>
  );
  let body;
  switch (u.state) {
    case RemoteDaemonUpdateState.WAITING: {
      const stops = stopsText(u);
      body = (
        <>
          <p className="quiet">
            avend {u.fromVersion} runs here; it updates to {u.toVersion} when its last terminal and agent end.
            {u.error ? ` Updating it in place failed: ${u.error}.` : ""}
          </p>
          {restart(stops ? `Restart now (stops ${stops})` : "Restart now")}
        </>
      );
      break;
    }
    case RemoteDaemonUpdateState.FAILED:
      body = (
        <>
          <p className="form-error" role="alert">
            Updating avend to {u.toVersion} failed: {u.error}.
          </p>
          {restart("Try again")}
        </>
      );
      break;
    case RemoteDaemonUpdateState.UPGRADED: {
      const t = machineUpgradedText(machine, true)!;
      body = <p className={t.bad ? "form-error" : "quiet"}>{t.text}</p>;
      break;
    }
    default:
      return null;
  }
  return (
    <div className="daemon-waiting">
      {body}
      {action.error ? <p className="form-error" role="alert">{action.error}</p> : null}
    </div>
  );
}
