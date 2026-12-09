import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { MachineState, PortForwardState, type PortForward } from "@aven/protocol";
import type { MachineEntry } from "./fleet.js";
import { HOST } from "./fleet.js";
import { worktreeLabel } from "./model.js";
import { Dialog } from "./primitives/Dialog.js";
import { Icon, ICON } from "./icons.js";
import { ContextMenu, MenuItem } from "./primitives/Menu.js";
import { isLoopback, type Store, type StoreState } from "./store.js";
import { useAction } from "./useAction.js";
import "./forwards.css";

/** Puts a forward's URL on the clipboard and says so (App: the shell's clipboard and a toast). */
export type CopyUrl = (url: string) => void;

/** The URL a forward serves on the host: http://127.0.0.1:<local>/. */
export function forwardUrl(f: PortForward): string {
  return `http://127.0.0.1:${f.localPort}/`;
}

export const forwardStateText: Record<PortForwardState, string> = {
  [PortForwardState.UNSPECIFIED]: "unknown",
  [PortForwardState.ACTIVE]: "active",
  [PortForwardState.WAITING]: "waiting",
  [PortForwardState.ERROR]: "error",
};

/** "db.internal:5432" or "5432" when the remote host is loopback. */
export function remoteTarget(f: PortForward): string {
  return `${f.remoteHost && f.remoteHost !== "127.0.0.1" ? `${f.remoteHost.includes(":") ? `[${f.remoteHost}]` : f.remoteHost}:` : ""}${f.remotePort}`;
}

/** A port typed in a field: the number, or why it is not one. Empty is 0 when optional. */
export function parsePort(text: string, optional = false): number | string {
  const t = text.trim();
  if (!t) return optional ? 0 : "Enter a port";
  if (!/^\d+$/.test(t)) return "A port is a number from 1 to 65535";
  const n = Number(t);
  return n >= 1 && n <= 65535 ? n : "A port is a number from 1 to 65535";
}

/** Why a remote host is not a hostname or IP address, or null when it is one (avend checks the same). */
export function checkRemoteHost(text: string): string | null {
  const h = text.trim();
  if (!h) return null; // 127.0.0.1
  if (h.includes("://")) return "Leave out the scheme: a hostname or IP address, such as db.internal";
  if (/\s/.test(h)) return "A hostname has no spaces";
  if (/[/?#@]/.test(h)) return "A hostname or IP address only, such as 10.0.3.7";
  if (!h.startsWith("[") && (h.match(/:/g)?.length ?? 0) === 1) return "Put the port in Remote port";
  return null;
}

/**
 * Forward as today, plus a menu with "Forward to port…" that asks for the
 * local port first.
 */
export function ForwardButton({
  hostStore,
  machine,
  machineName,
  port,
  disabled,
  onForwarded,
}: {
  hostStore: Store;
  machine: string;
  machineName: string;
  port: number;
  disabled?: boolean;
  onForwarded?: (f: PortForward) => void;
}) {
  const action = useAction();
  const [asking, setAsking] = useState(false);
  const forward = async () => {
    const f = await action.run(() => hostStore.startPortForward(machine, port));
    if (f) onForwarded?.(f);
  };
  return (
    <>
      <div className="split-btn" role="group" aria-label={`Forward port ${port}`}>
        <button type="button" className="btn small-btn" disabled={disabled || action.busy} onClick={() => void forward()}>
          Forward
        </button>
        <DropMenu label={`More ways to forward port ${port}`} menuLabel={`Forward port ${port}`} disabled={disabled || action.busy}>
          {(close) => <MenuItem onClick={() => (close(), setAsking(true))}>Forward to port…</MenuItem>}
        </DropMenu>
      </div>
      {action.error ? <span className="bad-text">{action.error}</span> : null}
      {asking ? (
        <LocalPortDialog
          title={`Forward port ${port}`}
          detail={`Port ${port} on ${machineName} becomes 127.0.0.1:<local port> on this computer.`}
          initial={String(port)}
          submitLabel="Forward"
          onSubmit={async (local) => {
            const f = await hostStore.startPortForward(machine, port, "", local);
            onForwarded?.(f);
          }}
          onClose={() => setAsking(false)}
        />
      ) : null}
    </>
  );
}

/**
 * A chevron button whose menu is fixed to the viewport (in a portal), so a
 * table's scroll box or a chip row does not clip it.
 */
export function DropMenu({
  label,
  menuLabel,
  disabled,
  className = "btn small-btn",
  children,
}: {
  label: string;
  menuLabel: string;
  disabled?: boolean | undefined;
  className?: string;
  children: (close: () => void) => ReactNode;
}) {
  const btn = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const toggle = () => {
    if (at) return setAt(null);
    const r = btn.current!.getBoundingClientRect();
    setAt({ x: Math.max(4, r.right - 220), y: r.bottom + 4 });
  };
  return (
    <>
      <button ref={btn} type="button" className={`${className} drop-btn`} aria-label={label} aria-haspopup="menu" aria-expanded={at !== null} disabled={disabled} onMouseDown={(e) => at && e.nativeEvent.stopPropagation()} onClick={toggle}>
        <Icon icon={ChevronDown} size={ICON.sm} />
      </button>
      {at ? (
        <ContextMenu x={at.x} y={at.y} label={menuLabel} onClose={() => setAt(null)}>
          {children(() => setAt(null))}
        </ContextMenu>
      ) : null}
    </>
  );
}

/** One field: the local port. onSubmit's error shows under it; success closes. */
export function LocalPortDialog({
  title,
  detail,
  initial = "",
  submitLabel,
  onSubmit,
  onClose,
}: {
  title: string;
  detail: string;
  initial?: string;
  submitLabel: string;
  onSubmit: (localPort: number) => Promise<unknown>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [invalid, setInvalid] = useState<string | null>(null);
  const action = useAction();
  const uid = useId();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = parsePort(value);
    if (typeof p === "string") return setInvalid(p);
    setInvalid(null);
    const ok = await action.run(async () => (await onSubmit(p), true));
    if (ok) onClose();
  };
  const error = invalid ?? action.error;
  return (
    <Dialog title={title} onClose={onClose}>
      <form className="inline-form fwd-form" onSubmit={(e) => void submit(e)} aria-label={title} noValidate>
        <p className="muted small fwd-detail">{detail}</p>
        <label className="field">
          <span>Local port</span>
          <input
            className="input mono port"
            inputMode="numeric"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${uid}-error` : undefined}
            data-autofocus
          />
        </label>
        {error ? (
          <p className="form-error" role="alert" id={`${uid}-error`}>
            {error}
          </p>
        ) : null}
        <div className="row">
          <button type="submit" className="btn primary" disabled={action.busy}>
            {submitLabel}
          </button>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * Forward any host:port the remote machine reaches (a database, a container
 * IP), not only the ports Aven lists. The host is not a choice that works:
 * its ports are already on this computer.
 */
export function ForwardPortDialog({
  hostStore,
  hostState,
  machine,
  label,
  initialPort,
  onClose,
  onForwarded,
}: {
  hostStore: Store;
  hostState: StoreState;
  /** The machine to start with: the current one, or the first remote when that is the host. */
  machine: string;
  label: (machineId: string) => string;
  initialPort?: number;
  onClose: () => void;
  onForwarded?: (f: PortForward) => void;
}) {
  const remotes = [...hostState.machines.values()].sort((a, b) => a.name.localeCompare(b.name));
  const [m, setM] = useState(machine !== HOST || remotes.length === 0 ? machine : remotes[0]!.id);
  const [host, setHost] = useState("127.0.0.1");
  const [rport, setRport] = useState(initialPort ? String(initialPort) : "");
  const [lport, setLport] = useState("");
  const [invalid, setInvalid] = useState<{ host?: string; rport?: string; lport?: string }>({});
  const action = useAction();
  const uid = useId();
  const isHost = m === HOST;
  const picked = hostState.machines.get(m);
  const offline = picked && picked.state !== MachineState.CONNECTED;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (isHost) return;
    const r = parsePort(rport);
    const l = parsePort(lport, true);
    const h = checkRemoteHost(host);
    const bad = { host: h ?? undefined, rport: typeof r === "string" ? r : undefined, lport: typeof l === "string" ? l : undefined };
    setInvalid(bad);
    if (bad.host || bad.rport || bad.lport) return;
    const f = await action.run(() => hostStore.startPortForward(m, r as number, host.trim(), l as number));
    if (f) {
      onForwarded?.(f);
      onClose();
    }
  };

  const err = (id: string, text: string | undefined) =>
    text ? (
      <span className="form-error" id={id} role="alert">
        {text}
      </span>
    ) : null;

  return (
    <Dialog title="Forward port" onClose={onClose}>
      <form className="inline-form fwd-form" onSubmit={(e) => void submit(e)} aria-label="Forward port" noValidate>
        <label className="field">
          <span>Machine</span>
          <select className="input" value={m} onChange={(e) => (setM(e.target.value), action.clear())} data-autofocus>
            <option value={HOST}>{label(HOST)} (this computer)</option>
            {remotes.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
                {r.state !== MachineState.CONNECTED ? " (not connected)" : ""}
              </option>
            ))}
          </select>
        </label>
        {isHost ? (
          <p className="warn-text small" role="status">
            {remotes.length
              ? "Ports on this computer need no forward: open them at 127.0.0.1. Pick a remote machine."
              : "Ports on this computer need no forward: open them at 127.0.0.1. Add a remote machine to forward its ports here."}
          </p>
        ) : offline ? (
          <p className="muted small">{picked.name} is not connected: the forward waits and starts when it connects.</p>
        ) : null}
        <div className="fwd-fields">
          <div className="field grow">
            <label htmlFor={`${uid}-host`}>Remote host</label>
            <input
              id={`${uid}-host`}
              className="input mono"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="127.0.0.1"
              disabled={isHost}
              aria-invalid={invalid.host ? true : undefined}
              aria-describedby={invalid.host ? `${uid}-host-error` : `${uid}-host-hint`}
            />
            {err(`${uid}-host-error`, invalid.host) ?? (
              <span className="muted small" id={`${uid}-host-hint`}>
                As the machine sees it: a database, a container IP.
              </span>
            )}
          </div>
          <div className="field">
            <label htmlFor={`${uid}-rport`}>Remote port</label>
            <input
              id={`${uid}-rport`}
              className="input mono port"
              inputMode="numeric"
              value={rport}
              onChange={(e) => setRport(e.target.value)}
              placeholder="5432"
              disabled={isHost}
              aria-invalid={invalid.rport ? true : undefined}
              aria-describedby={invalid.rport ? `${uid}-rport-error` : undefined}
            />
            {err(`${uid}-rport-error`, invalid.rport)}
          </div>
          <div className="field">
            <label htmlFor={`${uid}-lport`}>Local port</label>
            <input
              id={`${uid}-lport`}
              className="input mono port"
              inputMode="numeric"
              value={lport}
              onChange={(e) => setLport(e.target.value)}
              placeholder="auto"
              disabled={isHost}
              aria-invalid={invalid.lport ? true : undefined}
              aria-describedby={invalid.lport ? `${uid}-lport-error` : `${uid}-lport-hint`}
            />
            {err(`${uid}-lport-error`, invalid.lport) ?? (
              <span className="muted small" id={`${uid}-lport-hint`}>
                Optional
              </span>
            )}
          </div>
        </div>
        {action.error ? (
          <p className="form-error" role="alert">
            {action.error}
          </p>
        ) : null}
        <div className="row">
          <button type="submit" className="btn primary" disabled={isHost || action.busy}>
            Forward
          </button>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Open, Copy URL, Change port… and Stop for one forward. */
export function ForwardActions({
  f,
  hostStore,
  name,
  onOpen,
  onCopyUrl,
  stopLabel = "Stop",
  change = true,
}: {
  f: PortForward;
  hostStore: Store;
  /** What the forward is, for the dialog: "build-01:3000". */
  name: string;
  onOpen: (url: string) => void;
  onCopyUrl: CopyUrl;
  stopLabel?: string;
  /** Offer Change port… (Home leaves it to the Machines page). */
  change?: boolean;
}) {
  const action = useAction();
  const [changing, setChanging] = useState(false);
  return (
    <div className="port-actions">
      <button type="button" className="btn small-btn" onClick={() => onOpen(f.localUrl)}>
        Open
      </button>
      <button type="button" className="btn small-btn" onClick={() => onCopyUrl(forwardUrl(f))}>
        Copy URL
      </button>
      {change ? (
        <button type="button" className="btn ghost small-btn" disabled={action.busy} onClick={() => setChanging(true)}>
          Change port…
        </button>
      ) : null}
      <button type="button" className="btn ghost small-btn" disabled={action.busy} onClick={() => void action.run(() => hostStore.stopPortForward(f.id))}>
        {stopLabel}
      </button>
      {action.error ? <span className="bad-text">{action.error}</span> : null}
      {changing ? (
        <LocalPortDialog
          title={`Change local port for ${name}`}
          detail={`Now on 127.0.0.1:${f.localPort}. The forward moves to the new port; open connections close.`}
          initial={String(f.localPort)}
          submitLabel="Change port"
          onSubmit={(local) => (local === f.localPort ? Promise.resolve() : hostStore.startPortForward(f.machineId, f.remotePort, f.remoteHost, local))}
          onClose={() => setChanging(false)}
        />
      ) : null}
    </div>
  );
}

/** The process and worktree behind a forward, when the machine lists its port. */
export function forwardOwner(f: PortForward, entries: MachineEntry[]): string {
  const st = entries.find((e) => e.id === f.machineId)?.state;
  if (!st || !(f.remoteHost === "" || isLoopback(f.remoteHost))) return "";
  const p = st.ports?.find((x) => x.port === f.remotePort);
  if (!p) return "";
  const wt = p.worktreeId ? st.worktrees.get(p.worktreeId) : undefined;
  const proc = p.processName || (p.pid ? `pid ${p.pid}` : "");
  return [proc, wt ? worktreeLabel(wt, st.projects.get(wt.projectId)?.name) : ""].filter(Boolean).join(" · ");
}

/** Home: every forward on every machine; nothing when there are none. */
export function ForwardsCard({
  entries,
  hostState,
  hostStore,
  machineLabel,
  onOpenUrl,
  onCopyUrl,
  onManage,
}: {
  entries: MachineEntry[];
  hostState: StoreState;
  hostStore: Store;
  machineLabel: (id: string) => string;
  onOpenUrl: (machineId: string, url: string) => void;
  onCopyUrl: CopyUrl;
  onManage: () => void;
}) {
  const forwards = [...hostState.forwards.values()].sort((a, b) => machineLabel(a.machineId).localeCompare(machineLabel(b.machineId)) || a.remotePort - b.remotePort);
  if (forwards.length === 0) return null;
  return (
    <section className="panel forwards-card" aria-labelledby="home-forwards-h">
      <div className="panel-head">
        <h2 id="home-forwards-h">Forwarded ports</h2>
        <button type="button" className="link" onClick={onManage}>
          Manage
        </button>
      </div>
      <ul className="fwd-list">
        {forwards.map((f) => {
          const where = `${machineLabel(f.machineId)}:${remoteTarget(f)}`;
          const owner = forwardOwner(f, entries);
          const st = forwardStateText[f.state];
          return (
            <li key={f.id} className="fwd-item" aria-label={`Forward ${where}`}>
              <div className="fwd-line">
                <span className="ellipsis grow muted">{machineLabel(f.machineId)}</span>
                <span className={`fw-state ${st}`}>
                  <span className={`fw-mark ${st}`} aria-hidden />
                  {st}
                </span>
              </div>
              <div className="mono ellipsis fwd-target" title={`${where} → 127.0.0.1:${f.localPort}`}>
                {remoteTarget(f)} → {f.localPort}
              </div>
              {f.error || owner ? (
                <div className="fwd-sub small">
                  {owner ? <span className="muted ellipsis">{owner}</span> : null}
                  {f.error ? <span className="bad-text ellipsis" title={f.error}>{f.error}</span> : null}
                </div>
              ) : null}
              <ForwardActions f={f} hostStore={hostStore} name={where} onOpen={(url) => onOpenUrl(f.machineId, url)} onCopyUrl={onCopyUrl} change={false} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
