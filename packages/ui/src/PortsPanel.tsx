import type { ReactNode } from "react";
import { EmptyState, ErrorState, LoadingState } from "./primitives/States.js";
import { PortForwardState, type ListeningPort, type PortForward, type Worktree } from "@aven/protocol";
import { HOST } from "./fleet.js";
import { worktreeBranch, worktreeLabel } from "./model.js";
import type { Store, StoreState } from "./store.js";
import { useAction } from "./useAction.js";

/** Opens a URL the host can reach; worktreeId picks the browser pane when it opens in Aven. */
export type OpenUrl = (url: string, worktreeId?: string) => void;

const forwardStateText: Record<PortForwardState, string> = {
  [PortForwardState.UNSPECIFIED]: "unknown",
  [PortForwardState.ACTIVE]: "active",
  [PortForwardState.WAITING]: "waiting",
  [PortForwardState.ERROR]: "error",
};

export function portProcess(p: ListeningPort): string {
  return p.processName || (p.pid ? `pid ${p.pid}` : "");
}

/** Listening ports of one machine, with forward/open, and the host's forwards to it. */
export function PortsPanel({
  hostStore,
  hostState,
  state,
  machine,
  label,
  onOpenUrl,
  onWorktree,
}: {
  hostStore: Store;
  hostState: StoreState;
  /** The machine's store state. */
  state: StoreState;
  machine: string;
  label: (machineId: string) => string;
  onOpenUrl: OpenUrl;
  onWorktree: (worktreeId: string) => void;
}) {
  const action = useAction();
  const ports = [...(state.ports ?? [])].sort((a, b) => a.port - b.port || a.address.localeCompare(b.address));
  const forwards = [...hostState.forwards.values()]
    .filter((f) => machine === HOST || f.machineId === machine)
    .sort((a, b) => a.machineId.localeCompare(b.machineId) || a.remotePort - b.remotePort);
  const remote = machine !== HOST;
  const auto = hostState.autoForward.has(machine);
  const connected = state.client !== null;

  const open = (p: ListeningPort) => {
    if (!remote) return onOpenUrl(`http://127.0.0.1:${p.port}/`, p.worktreeId || undefined);
    const fw = hostStore.forwardOf(machine, p.port);
    if (fw) return onOpenUrl(fw.localUrl, p.worktreeId || undefined);
  };

  return (
    <section className="panel ports-panel" aria-label="Ports">
      <div className="panel-head">
        <h2>Ports</h2>
        {remote ? (
          <label className="check small" title="Forward ports that start listening on this machine to the host">
            <input
              type="checkbox"
              checked={auto}
              disabled={!connected || action.busy}
              onChange={(e) => void action.run(() => hostStore.setAutoForward(machine, e.target.checked))}
            />
            Auto-forward new ports
          </label>
        ) : null}
      </div>
      {state.errors.ports ? <ErrorState message={state.errors.ports} /> : null}
      {!state.ports && !state.errors.ports && connected ? <LoadingState label="Listing ports…" /> : null}
      {state.ports && ports.length === 0 ? <EmptyState>Nothing is listening on {label(machine)}.</EmptyState> : null}
      {ports.length > 0 ? (
        <div className="table-scroll">
        <table className="table ports-table">
          <thead>
            <tr>
              <th>Port</th>
              <th>Address</th>
              <th>Process</th>
              <th>Worktree</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {ports.map((p) => {
              const fw = remote ? hostStore.forwardOf(machine, p.port) : undefined;
              const wt = p.worktreeId ? state.worktrees.get(p.worktreeId) : undefined;
              return (
                <tr key={`${p.address}:${p.port}`} aria-label={`Port ${p.port}`}>
                  <td className="mono port-num">{p.port}</td>
                  <td className="mono muted port-addr">{p.address}</td>
                  <td className="ellipsis port-proc" title={p.command || undefined}>
                    {portProcess(p)}
                    {p.pid && p.processName ? <span className="muted"> · {p.pid}</span> : null}
                  </td>
                  <td className="ellipsis port-wt">
                    {wt ? (
                      <button type="button" className="link-btn mono" title={`${worktreeBranch(wt) || "no branch"} · ${wt.path}`} onClick={() => onWorktree(wt.id)}>
                        {worktreeLabel(wt, state.projects.get(wt.projectId)?.name)}
                      </button>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td className="port-act">
                    <div className="port-actions">
                      {remote && !fw ? (
                        <button
                          type="button"
                          className="btn small-btn"
                          disabled={!connected || action.busy}
                          onClick={() => void action.run(() => hostStore.startPortForward(machine, p.port))}
                        >
                          Forward
                        </button>
                      ) : null}
                      {fw ? <span className={`tag ${fw.state === PortForwardState.ERROR ? "warn" : ""}`}>→ {fw.localPort}</span> : null}
                      {!remote || fw ? (
                        <button type="button" className="btn small-btn" onClick={() => open(p)}>
                          Open
                        </button>
                      ) : null}
                      {fw ? (
                        <button
                          type="button"
                          className="btn ghost small-btn"
                          disabled={action.busy}
                          onClick={() => void action.run(() => hostStore.stopPortForward(fw.id))}
                        >
                          Stop forward
                        </button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      ) : null}
      {action.error ? (
        <p className="form-error" role="alert">
          {action.error}
        </p>
      ) : null}

      {forwards.length > 0 || hostState.errors.forwards ? <h3 className="sub-head">Forwards{remote ? ` from ${label(machine)}` : ""}</h3> : null}
      {hostState.errors.forwards ? <ErrorState message={hostState.errors.forwards} /> : null}
      {forwards.length > 0 ? (
        <div className="table-scroll">
        <table className="table forwards-table" aria-label="Forwards">
          <tbody>
            {forwards.map((f) => (
              <ForwardRow key={f.id} f={f} hostStore={hostStore} label={label} showMachine={!remote} onOpenUrl={onOpenUrl} />
            ))}
          </tbody>
        </table>
        </div>
      ) : null}
    </section>
  );
}

function ForwardRow({
  f,
  hostStore,
  label,
  showMachine,
  onOpenUrl,
}: {
  f: PortForward;
  hostStore: Store;
  label: (id: string) => string;
  showMachine: boolean;
  onOpenUrl: OpenUrl;
}) {
  const action = useAction();
  const target = `${showMachine ? `${label(f.machineId)}:` : ""}${f.remoteHost && f.remoteHost !== "127.0.0.1" ? `${f.remoteHost}:` : ""}${f.remotePort}`;
  return (
    <tr aria-label={`Forward ${target}`}>
      <td className="mono ellipsis fw-target" title={target}>
        {target}
      </td>
      <td className="mono ellipsis fw-url">
        <button type="button" className="link-btn mono" onClick={() => onOpenUrl(f.localUrl)}>
          {f.localUrl.replace(/^https?:\/\//, "")}
        </button>
      </td>
      <td className="ellipsis fw-status">
        <span className={`fw-state ${forwardStateText[f.state]}`}>{forwardStateText[f.state]}</span>
        {f.error ? <span className="bad-text"> · {f.error}</span> : null}
      </td>
      <td className="num muted fw-conns">
        {f.activeConnections} conn{f.activeConnections === 1 ? "" : "s"}
        {f.auto ? <span className="tag">auto</span> : null}
      </td>
      <td className="fw-act">
        <div className="port-actions">
          <button
            type="button"
            className="btn ghost small-btn"
            disabled={action.busy}
            onClick={() => void action.run(() => hostStore.stopPortForward(f.id))}
          >
            Stop
          </button>
          {action.error ? <span className="bad-text">{action.error}</span> : null}
        </div>
      </td>
    </tr>
  );
}

/** A worktree's listening ports as chips (the context panel's Ports tab). */
export function PortsStrip({
  hostStore,
  hostState,
  state,
  machine,
  worktree,
  onOpenUrl,
  fallback = null,
}: {
  hostStore: Store;
  hostState: StoreState;
  state: StoreState;
  machine: string;
  worktree: Worktree;
  onOpenUrl: OpenUrl;
  /** Shown when the worktree has no listening ports. */
  fallback?: ReactNode;
}) {
  const action = useAction();
  void hostState; // re-render on forward changes
  const ports = (state.ports ?? []).filter((p) => p.worktreeId === worktree.id).sort((a, b) => a.port - b.port);
  const seen = new Set<number>();
  const unique = ports.filter((p) => !seen.has(p.port) && seen.add(p.port));
  if (unique.length === 0) return fallback;
  const open = async (p: ListeningPort) => {
    if (!machine) return onOpenUrl(`http://127.0.0.1:${p.port}/`, worktree.id);
    const fw = hostStore.forwardOf(machine, p.port) ?? (await action.run(() => hostStore.startPortForward(machine, p.port)));
    if (fw) onOpenUrl(fw.localUrl, worktree.id);
  };
  return (
    <div className="ports-strip" role="group" aria-label="Ports">
      <span className="muted">Ports</span>
      {unique.map((p) => {
        const fw = machine ? hostStore.forwardOf(machine, p.port) : undefined;
        return (
          <button
            key={p.port}
            type="button"
            className="chip port-chip"
            title={`${p.address}:${p.port} · ${p.command || portProcess(p)}${fw ? ` · forwarded to ${fw.localUrl}` : ""}`}
            onClick={() => void open(p)}
          >
            <span className="mono">{p.port}</span>
            <span className="muted">{portProcess(p)}</span>
            {fw ? <span className="fwd mono">→ {fw.localPort}</span> : null}
          </button>
        );
      })}
      {action.error ? <span className="bad-text">{action.error}</span> : null}
    </div>
  );
}
