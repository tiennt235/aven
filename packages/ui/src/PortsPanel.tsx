import { useId, useState } from "react";
import { FastForward, Square } from "lucide-react";
import { Icon, ICON } from "./icons.js";
import { KindIcon } from "./kinds/kindIcons.js";
import { IconButton } from "./primitives/IconButton.js";
import { EmptyState, ErrorState, LoadingState } from "./primitives/States.js";
import { PortForwardState, type ListeningPort, type PortForward, type Worktree } from "@aven/protocol";
import { HOST } from "./fleet.js";
import { CopyUrlButton, DropMenu, ForwardActions, ForwardButton, OpenUrlButton, ForwardPortDialog, LocalPortDialog, forwardStateText, forwardUrl, remoteTarget, type CopyUrl } from "./forwards.js";
import { MenuItem } from "./primitives/Menu.js";
import { worktreeBranch, worktreeLabel } from "./model.js";
import type { Store, StoreState } from "./store.js";
import { useAction } from "./useAction.js";

/** Opens a URL the host can reach; worktreeId picks the browser pane when it opens in Aven. */
export type OpenUrl = (url: string, worktreeId?: string) => void;

/** Process names of the agent CLIs, to show their product mark beside the name (Brand marks). */
const CLI_PROCESS: Record<string, string> = { claude: "claude-code", codex: "codex", gemini: "gemini" };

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
  onCopyUrl,
  onWorktree,
}: {
  hostStore: Store;
  hostState: StoreState;
  /** The machine's store state. */
  state: StoreState;
  machine: string;
  label: (machineId: string) => string;
  onOpenUrl: OpenUrl;
  onCopyUrl: CopyUrl;
  onWorktree: (worktreeId: string) => void;
}) {
  const action = useAction();
  const [adding, setAdding] = useState(false);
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
        <IconButton icon={FastForward} label="Forward port…" disabled={!hostState.client} onClick={() => setAdding(true)} />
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
      {adding ? <ForwardPortDialog hostStore={hostStore} hostState={hostState} machine={machine} label={label} onClose={() => setAdding(false)} /> : null}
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
                      {remote && !fw ? <ForwardButton hostStore={hostStore} machine={machine} machineName={label(machine)} port={p.port} disabled={!connected} /> : null}
                      {fw ? <span className={`tag ${fw.state === PortForwardState.ERROR ? "warn" : ""}`}>→ {fw.localPort}</span> : null}
                      {!remote || fw ? (
                        <OpenUrlButton onClick={() => open(p)} />
                      ) : null}
                      {fw ? (
                        <CopyUrlButton url={forwardUrl(fw)} onCopyUrl={onCopyUrl} />
                      ) : null}
                      {fw ? (
                        <IconButton icon={Square} iconSize={ICON.sm} label="Stop forward" disabled={action.busy} onClick={() => void action.run(() => hostStore.stopPortForward(fw.id))} />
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
              <ForwardRow key={f.id} f={f} hostStore={hostStore} label={label} showMachine={!remote} onOpenUrl={onOpenUrl} onCopyUrl={onCopyUrl} />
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
  onCopyUrl,
}: {
  f: PortForward;
  hostStore: Store;
  label: (id: string) => string;
  showMachine: boolean;
  onOpenUrl: OpenUrl;
  onCopyUrl: CopyUrl;
}) {
  const target = `${showMachine ? `${label(f.machineId)}:` : ""}${remoteTarget(f)}`;
  const url = f.localUrl.replace(/^https?:\/\//, "");
  const errorId = `${useId()}-error`;
  // Each row is a grid (forwards.css): the state is one word in its own column and the error
  // reason wraps on a line of its own under the row, so a narrow panel never cuts either off.
  return (
    <tr aria-label={`Forward ${target}`} aria-describedby={f.error ? errorId : undefined} className={f.error ? "has-error" : undefined}>
      <td className="mono ellipsis fw-target" title={target}>
        {target}
      </td>
      <td className="mono ellipsis fw-url" title={url}>
        <button type="button" className="link-btn mono" onClick={() => onOpenUrl(f.localUrl)}>
          {url}
        </button>
      </td>
      <td className="fw-status">
        <span className={`fw-state ${forwardStateText[f.state]}`}>{forwardStateText[f.state]}</span>
      </td>
      <td className="num muted fw-conns">
        {f.activeConnections} conn{f.activeConnections === 1 ? "" : "s"}
        {f.auto ? <span className="tag">auto</span> : null}
      </td>
      <td className="fw-act">
        <ForwardActions f={f} hostStore={hostStore} name={`${label(f.machineId)}:${remoteTarget(f)}`} onOpen={(url) => onOpenUrl(url)} onCopyUrl={onCopyUrl} />
      </td>
      {f.error ? (
        <td className="bad-text fw-error" id={errorId}>
          {f.error}
        </td>
      ) : null}
    </tr>
  );
}

/**
 * A worktree's listening ports as a list (the context panel's Ports tab), by
 * port: number, process (with the CLI's mark), forward, then Open, Copy URL,
 * Forward / Stop forward and an options menu that forwards to a chosen local
 * port or moves the forward. "Forward port…" forwards
 * anything the machine reaches.
 */
export function PortsStrip({
  hostStore,
  hostState,
  state,
  machine,
  machineName,
  worktree,
  onOpenUrl,
  onCopyUrl,
}: {
  hostStore: Store;
  hostState: StoreState;
  state: StoreState;
  machine: string;
  machineName: string;
  worktree: Worktree;
  onOpenUrl: OpenUrl;
  onCopyUrl: CopyUrl;
}) {
  const action = useAction();
  const [adding, setAdding] = useState(false);
  /** The port whose local port is being chosen, and the forward when it moves one. */
  const [asking, setAsking] = useState<{ port: number; fw?: PortForward } | null>(null);
  const ports = (state.ports ?? []).filter((p) => p.worktreeId === worktree.id).sort((a, b) => a.port - b.port);
  const seen = new Set<number>();
  const unique = ports.filter((p) => !seen.has(p.port) && seen.add(p.port));
  const remote = machine !== HOST;
  const open = async (p: ListeningPort) => {
    if (!remote) return onOpenUrl(`http://127.0.0.1:${p.port}/`, worktree.id);
    const fw = hostStore.forwardOf(machine, p.port) ?? (await action.run(() => hostStore.startPortForward(machine, p.port)));
    if (fw) onOpenUrl(fw.localUrl, worktree.id);
  };
  const addButton = remote ? (
    <IconButton icon={FastForward} label="Forward port…" disabled={!hostState.client} onClick={() => setAdding(true)} />
  ) : null;
  const dialogs = (
    <>
      {adding ? <ForwardPortDialog hostStore={hostStore} hostState={hostState} machine={machine} label={() => machineName} onClose={() => setAdding(false)} /> : null}
      {asking ? (
        <LocalPortDialog
          title={asking.fw ? `Change local port for ${asking.port}` : `Forward port ${asking.port}`}
          detail={
            asking.fw
              ? `Now on 127.0.0.1:${asking.fw.localPort}. The forward moves to the new port; open connections close.`
              : `Port ${asking.port} on ${machineName} becomes 127.0.0.1:<local port> on this computer.`
          }
          initial={String(asking.fw?.localPort ?? asking.port)}
          submitLabel={asking.fw ? "Change port" : "Forward"}
          onSubmit={(local) => hostStore.startPortForward(machine, asking.port, asking.fw?.remoteHost ?? "", local)}
          onClose={() => setAsking(null)}
        />
      ) : null}
    </>
  );
  const head = (
    <div className="ports-list-head">
      <span className="ports-list-title">{unique.length === 1 ? "1 port" : `${unique.length} ports`} listening</span>
      {addButton}
    </div>
  );
  if (unique.length === 0) {
    // A narrow column: the icon button of the head would sit alone here, so the empty state carries it labelled.
    return (
      <>
        <EmptyState
          title="No ports"
          action={
            remote ? (
              <button type="button" className="btn small-btn ports-empty-forward" disabled={!hostState.client} onClick={() => setAdding(true)}>
                <Icon icon={FastForward} size={ICON.sm} />
                Forward port…
              </button>
            ) : undefined
          }
        >
          <p>Nothing in this worktree is listening. Start a dev server and its port shows here.</p>
        </EmptyState>
        {dialogs}
      </>
    );
  }
  return (
    <div className="ports-list-wrap">
      {head}
      <ul className="ports-list" aria-label="Ports">
        {unique.map((p) => {
          const fw = remote ? hostStore.forwardOf(machine, p.port) : undefined;
          const kind = CLI_PROCESS[p.processName];
          return (
            <li key={p.port} className="port-row" aria-label={`Port ${p.port}`}>
              <span className="port-row-num mono">{p.port}</span>
              <span className="port-row-proc ellipsis" title={`${p.address}:${p.port} · ${p.command || portProcess(p)}`}>
                {kind ? <KindIcon kind={kind} size={ICON.sm} /> : null}
                {portProcess(p) || <span className="muted">unknown</span>}
              </span>
              <span className={`port-row-fwd mono ${fw ? `fw-${forwardStateText[fw.state]}` : ""}`} title={fw ? `Forwarded to ${fw.localUrl} (${forwardStateText[fw.state]})` : undefined}>
                {fw ? `→ ${fw.localPort}` : null}
              </span>
              <span className="port-row-actions">
                <OpenUrlButton onClick={() => void open(p)} />
                {!remote || fw ? <CopyUrlButton url={fw ? forwardUrl(fw) : `http://127.0.0.1:${p.port}/`} onCopyUrl={onCopyUrl} /> : null}
                {remote && fw ? (
                  <IconButton icon={Square} iconSize={ICON.sm} label="Stop forward" disabled={action.busy} onClick={() => void action.run(() => hostStore.stopPortForward(fw.id))} />
                ) : remote ? (
                  <IconButton icon={FastForward} iconSize={ICON.sm} label="Forward" disabled={action.busy || !hostState.client} onClick={() => void action.run(() => hostStore.startPortForward(machine, p.port))} />
                ) : null}
                {remote ? (
                  <DropMenu label={`Port ${p.port} options`} menuLabel={`Port ${p.port}`} className="icon-btn port-drop">
                    {(close) =>
                      fw ? (
                        <>
                          <MenuItem onClick={() => (close(), onOpenUrl(fw.localUrl, worktree.id))}>Open</MenuItem>
                          <MenuItem onClick={() => (close(), onCopyUrl(forwardUrl(fw)))}>Copy URL</MenuItem>
                          <MenuItem onClick={() => (close(), setAsking({ port: p.port, fw }))}>Change local port…</MenuItem>
                          <MenuItem onClick={() => (close(), void action.run(() => hostStore.stopPortForward(fw.id)))}>Stop forward</MenuItem>
                        </>
                      ) : (
                        <>
                          <MenuItem onClick={() => (close(), void open(p))}>Forward and open</MenuItem>
                          <MenuItem onClick={() => (close(), setAsking({ port: p.port }))}>Forward to port…</MenuItem>
                        </>
                      )
                    }
                  </DropMenu>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
      {action.error ? <p className="bad-text ports-list-error">{action.error}</p> : null}
      {dialogs}
    </div>
  );
}
