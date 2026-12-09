import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { AvenClient, Device, NetworkInterface, Pairing, RemoteAccess } from "@aven/protocol";
import { QrCode } from "./qr.js";
import "./access.css";

/** The client calls this component uses (AvenClient has them all). */
export type RemoteAccessClient = Pick<
  AvenClient,
  "getRemoteAccess" | "setRemoteAccess" | "createPairing" | "listDevices" | "revokeDevice" | "watchEvents"
>;

export interface RemoteAccessSettingsProps {
  /** The host daemon's client; these calls work on the local socket only. */
  client: RemoteAccessClient;
  /** Clock, for tests. */
  now?: () => number;
}

const DEFAULT_PORT = 7420;

interface Choice {
  address: string;
  label: string;
}

/** Bind choices, Tailscale interfaces first. */
export function bindChoices(ifs: NetworkInterface[]): Choice[] {
  const sorted = [...ifs].sort((a, b) => Number(b.isTailscale) - Number(a.isTailscale));
  return sorted.flatMap((i) =>
    i.addresses.map((address) => ({ address, label: `${address} — ${i.name}${i.isTailscale ? " (Tailscale)" : ""}` })),
  );
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** "ABCD-EFGH" for an 8-character code. */
export function formatCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", or "never". */
export function ago(ms: bigint | number, now: number): string {
  const t = Number(ms);
  if (!t) return "never";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/**
 * Settings for reaching this computer from a phone or browser over a VPN:
 * turn the listener on for one interface, pair devices with a QR code or
 * a short code, and revoke them.
 */
export function RemoteAccessSettings({ client, now = Date.now }: RemoteAccessSettingsProps) {
  const [ra, setRa] = useState<RemoteAccess | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [bind, setBind] = useState("");
  const [port, setPort] = useState(String(DEFAULT_PORT));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  // The device that paired while this view was open, for the note under Devices.
  const [paired, setPaired] = useState<Device | null>(null);
  const [clock, setClock] = useState(now);
  // The device whose Revoke asks for a confirm, inline under its row.
  const [revoking, setRevoking] = useState<string | null>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const devicesHeading = useRef<HTMLHeadingElement>(null);
  const portId = useId();

  const apply = useCallback((next: RemoteAccess) => {
    setRa(next);
    const choices = bindChoices(next.interfaces);
    setBind(next.bindAddress || choices[0]?.address || "");
    setPort(String(next.port || DEFAULT_PORT));
  }, []);

  const loadDevices = useCallback(() => {
    client.listDevices().then(setDevices, (e) => setError(message(e)));
  }, [client]);

  useEffect(() => {
    client.getRemoteAccess().then(apply, (e) => setError(message(e)));
    loadDevices();
    const sub = client.watchEvents((e) => {
      if (e.kind.case !== "devicePaired") return;
      setPaired(e.kind.value);
      setPairing(null);
      loadDevices();
    });
    sub.done.catch(() => {});
    return () => sub.cancel();
  }, [client, apply, loadDevices]);

  // Tick once a second while a pairing offer is shown.
  useEffect(() => {
    if (!pairing) return;
    setClock(now());
    const t = setInterval(() => setClock(now()), 1000);
    return () => clearInterval(t);
  }, [pairing, now]);

  const choices = useMemo(() => bindChoices(ra?.interfaces ?? []), [ra]);
  const portNum = Number(port);
  const portOk = Number.isInteger(portNum) && portNum > 0 && portNum < 65536;
  const dirty = !!ra && (bind !== ra.bindAddress || portNum !== (ra.port || DEFAULT_PORT));

  const save = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      apply(await client.setRemoteAccess({ enabled, bindAddress: bind, port: portNum }));
      if (!enabled) setPairing(null);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const pair = async () => {
    setError(null);
    setPaired(null);
    try {
      setPairing(await client.createPairing(""));
    } catch (e) {
      setError(message(e));
    }
  };

  const revoke = async (d: Device) => {
    setError(null);
    try {
      await client.revokeDevice(d.id);
      // Focus was on the confirm, which goes with the row: hand it to the
      // next device's Revoke, else the previous one's, else the heading.
      const at = devices.findIndex((x) => x.id === d.id);
      const neighbour = devices[at + 1] ?? devices[at - 1];
      setRevoking(null);
      setDevices((ds) => ds.filter((x) => x.id !== d.id));
      setPaired((p) => (p?.id === d.id ? null : p));
      requestAnimationFrame(() => (neighbour ? triggers.current.get(neighbour.id) : devicesHeading.current)?.focus());
    } catch (e) {
      setError(message(e));
    }
  };

  const cancelRevoke = (id: string) => {
    setRevoking(null);
    triggers.current.get(id)?.focus();
  };

  if (!ra) {
    return <section className="remote-access">{error ? <p className="form-error" role="alert">{error}</p> : <p className="quiet">Loading…</p>}</section>;
  }

  const listening = ra.urls.length > 0;
  // Only while the device is still listed: revoked elsewhere, it goes too.
  const pairedNote = paired && devices.some((d) => d.id === paired.id) ? paired : null;
  const left = pairing ? Math.max(0, Math.ceil((Number(pairing.expiresAtUnixMs) - clock) / 1000)) : 0;

  return (
    <section className="remote-access" aria-label="Remote access">
      <div>
        <h3>Remote access</h3>
        <p className="quiet">
          Use Aven from your phone or another computer over your VPN (Tailscale or any other). Only paired devices can connect.
        </p>
      </div>

      <label className="setting setting-check">
        <input type="checkbox" checked={ra.enabled} disabled={busy || (!ra.enabled && (!bind || !portOk))} onChange={(e) => void save(e.target.checked)} />
        <span>Allow paired devices to connect</span>
      </label>

      <div className="ra-fields">
        <label className="setting">
          <span>Interface</span>
          <select className="input" aria-label="Interface" value={bind} onChange={(e) => setBind(e.target.value)} disabled={busy}>
            {choices.length === 0 ? <option value="">No network interfaces found</option> : null}
            {bind && !choices.some((c) => c.address === bind) ? <option value={bind}>{bind} (not available now)</option> : null}
            {choices.map((c) => (
              <option key={c.address} value={c.address}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <div className="setting">
          <label htmlFor={portId}>Port</label>
          <input id={portId} className="input narrow" aria-label="Port" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.trim())} disabled={busy} />
          {ra.enabled && dirty ? (
            <button type="button" className="btn primary" disabled={busy || !portOk || !bind} onClick={() => void save(true)}>
              Apply
            </button>
          ) : null}
        </div>
      </div>
      {!choices.some((c) => c.label.includes("(Tailscale)")) ? (
        <p className="quiet">No Tailscale interface found. Any VPN interface works; avoid addresses on networks you do not trust.</p>
      ) : null}

      {ra.error ? <p className="warn-text" role="status">{ra.error}</p> : null}
      {listening ? (
        <div>
          <span className="quiet">Open on a paired device:</span>
          <ul className="urls">
            {ra.urls.map((u) => (
              <li key={u}>{u}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div>
        <h3 ref={devicesHeading} tabIndex={-1}>
          Devices
        </h3>
        {pairing ? (
          <div className="pairing" aria-label="Pairing">
            <QrCode value={pairing.url} label="Pairing QR code" />
            <div>
              <p className="quiet">Scan with the phone's camera, or open {ra.urls[0] ?? "the URL above"}pair and enter:</p>
              <p className="code" aria-label="Pairing code">
                {formatCode(pairing.code)}
              </p>
              {left > 0 ? (
                <p className="quiet" aria-live="polite">
                  Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
                </p>
              ) : (
                <p className="warn-text">This code expired.</p>
              )}
              <div className="row">
                {left === 0 ? (
                  <button type="button" className="btn primary" onClick={() => void pair()}>
                    New code
                  </button>
                ) : null}
                <button type="button" className="btn ghost" onClick={() => setPairing(null)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="row">
            <button type="button" className="btn" disabled={!listening} onClick={() => void pair()}>
              Pair a device
            </button>
            {pairedNote ? <span className="quiet">Paired “{pairedNote.name}”.</span> : null}
          </div>
        )}

        {devices.length === 0 ? (
          <p className="quiet">No paired devices.</p>
        ) : (
          <table className="devices">
            <thead>
              <tr>
                <th>Name</th>
                <th>Last seen</th>
                <th>Address</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {devices.map((d) => (
                <Fragment key={d.id}>
                  <tr>
                    <td className="name">{d.name}</td>
                    <td className="seen" data-label="Last seen">
                      {ago(d.lastSeenUnixMs, clock)}
                    </td>
                    <td className="addr" data-label="Address">
                      {d.lastAddress || "—"}
                    </td>
                    <td className="actions">
                      <button
                        type="button"
                        className="btn ghost"
                        aria-label={`Revoke ${d.name}`}
                        aria-expanded={revoking === d.id}
                        ref={(el) => {
                          if (el) triggers.current.set(d.id, el);
                          else triggers.current.delete(d.id);
                        }}
                        onClick={() => (revoking === d.id ? cancelRevoke(d.id) : setRevoking(d.id))}
                      >
                        Revoke
                      </button>
                    </td>
                  </tr>
                  {revoking === d.id ? (
                    <tr className="revoke-confirm">
                      <td colSpan={4}>
                        <div
                          className="row"
                          role="group"
                          aria-label={`Revoke ${d.name}`}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.stopPropagation();
                              cancelRevoke(d.id);
                            }
                          }}
                        >
                          <span className="warn-text">Revoke {d.name}? It must pair again.</span>
                          <button type="button" className="btn danger" onClick={() => void revoke(d)}>
                            Revoke device
                          </button>
                          <button type="button" className="btn ghost" autoFocus onClick={() => cancelRevoke(d.id)}>
                            Cancel
                          </button>
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </section>
  );
}
