import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { AvenClient, Device, MisroutedPeer, NetworkInterface, Pairing, RemoteAccess } from "@aven/protocol";
import { RotateCw, X } from "lucide-react";
import { ICON } from "../icons.js";
import { BrandMark } from "../kinds/kindIcons.js";
import { IconButton } from "../primitives/IconButton.js";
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
  tailscale: boolean;
}

/** The interface's Tailscale addresses. An older daemon marks whole interfaces only. */
function tailscaleAddresses(i: NetworkInterface): string[] {
  return i.tailscaleAddresses.length > 0 || !i.isTailscale ? i.tailscaleAddresses : i.addresses;
}

/**
 * Bind choices: Tailscale addresses only, unless the user allowed others;
 * then those follow, each marked unencrypted (the listener is plain HTTP).
 * IPv4 before IPv6 in each group: phones and typed URLs handle it better,
 * and the first choice is the default.
 */
export function bindChoices(ifs: NetworkInterface[], allowNonTailscale = false): Choice[] {
  const all = ifs.flatMap((i) => {
    const ts = new Set(tailscaleAddresses(i));
    return i.addresses.map((address) => ({
      address,
      label: `${address} — ${i.name} (${ts.has(address) ? "Tailscale" : "unencrypted"})`,
      tailscale: ts.has(address),
    }));
  });
  const rank = (c: Choice) => (c.tailscale ? 0 : 2) + (c.address.includes(":") ? 1 : 0);
  return all.filter((c) => allowNonTailscale || c.tailscale).sort((a, b) => rank(a) - rank(b));
}

/** Whether addr is one of the addresses the daemon marks as Tailscale's. */
export function isTailscaleAddress(ifs: NetworkInterface[], addr: string): boolean {
  return ifs.some((i) => tailscaleAddresses(i).includes(addr));
}

/** "100.96–100.111" (unbreakable) for 100.96.0.0/12: the addresses an IPv4 range covers, as a person reads them. */
export function rangeSpan(prefix: string): string {
  const m = /^(\d+)\.(\d+)\.\d+\.\d+\/(\d+)$/.exec(prefix);
  if (!m) return prefix;
  const [a, b, bits] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (bits <= 8 || bits > 16) return prefix;
  // Word joiners keep the span on one line in a narrow column.
  return `${a}.${b}\u2060–\u2060${a}.${b + 2 ** (16 - bits) - 1}`;
}

const MAX_ROUTE_LINES = 3;

/**
 * The route warning's lines: one per tailnet peer whose replies this
 * computer sends through another interface (at most three, then "and N
 * more"), then what to do once. Empty when every route is Tailscale's.
 */
export function routeWarning(peers: MisroutedPeer[]): string[] {
  if (peers.length === 0) return [];
  const lines = peers
    .slice(0, MAX_ROUTE_LINES)
    .map((p) => `Replies to ${p.name} (${p.address}) go through ${p.interface}${p.vpn ? ` (${p.vpn})` : ""}, not Tailscale, so it can’t connect.`);
  if (peers.length > MAX_ROUTE_LINES) lines.push(`And ${peers.length - MAX_ROUTE_LINES} more.`);
  const who = peers.length === 1 ? peers[0]!.name : "those devices";
  const addr = peers.length === 1 ? "a Tailscale address" : "Tailscale addresses";
  const where = "(Tailscale admin console › Machines › Edit machine IPv4)";
  const known = peers.find((p) => p.vpn && p.vpnRange);
  lines.push(
    known
      ? `Give ${who} ${addr} outside ${rangeSpan(known.vpnRange)} ${where}, or exclude 100.64.0.0/10 from ${known.vpn}.`
      : `Another VPN or route on this computer claims ${peers.length === 1 ? "that address" : "those addresses"}. Give ${who} ${addr} it does not cover ${where}, or exclude 100.64.0.0/10 from that VPN.`,
  );
  return lines;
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
  const warnId = useId();
  const routeId = useId();

  const apply = useCallback((next: RemoteAccess) => {
    setRa(next);
    const choices = bindChoices(next.interfaces, next.allowNonTailscale);
    // A stored address the picker no longer offers (a non-Tailscale one
    // after the opt-in went off) is kept only while it is in use.
    const keep = next.bindAddress && (next.enabled || choices.some((c) => c.address === next.bindAddress));
    setBind(keep ? next.bindAddress : (choices[0]?.address ?? ""));
    setPort(String(next.port || DEFAULT_PORT));
  }, []);

  const loadDevices = useCallback(() => {
    client.listDevices().then(setDevices, (e) => setError(message(e)));
  }, [client]);

  useEffect(() => {
    client.getRemoteAccess({ recheckRoutes: true }).then(apply, (e) => setError(message(e)));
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

  const allowNonTs = !!ra?.allowNonTailscale;
  const choices = useMemo(() => bindChoices(ra?.interfaces ?? [], allowNonTs), [ra, allowNonTs]);
  const portNum = Number(port);
  const portOk = Number.isInteger(portNum) && portNum > 0 && portNum < 65536;
  const dirty = !!ra && (bind !== ra.bindAddress || portNum !== (ra.port || DEFAULT_PORT));

  const save = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      apply(await client.setRemoteAccess({ enabled, bindAddress: bind, port: portNum, allowNonTailscale: allowNonTs }));
      if (!enabled) setPairing(null);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  // The opt-in saves at once, with the stored address and port (not edits
  // waiting for Apply). The daemon refuses turning it off while listening
  // on a non-Tailscale address; its error says what to do.
  const saveAllow = async (allow: boolean) => {
    if (!ra) return;
    setBusy(true);
    setError(null);
    try {
      apply(await client.setRemoteAccess({ enabled: ra.enabled, bindAddress: ra.bindAddress, port: ra.port || DEFAULT_PORT, allowNonTailscale: allow }));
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
  const hasTailscale = ra.interfaces.some((i) => tailscaleAddresses(i).length > 0);
  // Listening off Tailscale: the pairing view repeats the warning.
  const unencrypted = listening && !isTailscaleAddress(ra.interfaces, ra.bindAddress);
  // Only while the device is still listed: revoked elsewhere, it goes too.
  const pairedNote = paired && devices.some((d) => d.id === paired.id) ? paired : null;
  // Listening on Tailscale, but replies to some peers leave through another VPN.
  const routeLines = listening && !unencrypted ? routeWarning(ra.misroutedPeers ?? []) : [];
  const describedBy = [allowNonTs ? warnId : "", routeLines.length > 0 ? routeId : ""].filter(Boolean).join(" ") || undefined;
  const left = pairing ? Math.max(0, Math.ceil((Number(pairing.expiresAtUnixMs) - clock) / 1000)) : 0;

  return (
    <section className="remote-access" aria-label="Remote access">
      <div>
        <h3>Remote access</h3>
        <p className="quiet">
          Use Aven from your phone or another computer over Tailscale. Only paired devices can connect.
        </p>
      </div>

      <label className="setting setting-check">
        <input type="checkbox" checked={ra.enabled} disabled={busy || (!ra.enabled && (!bind || !portOk))} onChange={(e) => void save(e.target.checked)} />
        <span>Allow paired devices to connect</span>
      </label>

      <div className="ra-fields">
        <label className="setting">
          <span className="ra-label">
            Interface
            {bind && isTailscaleAddress(ra.interfaces, bind) ? (
              <span className="ra-ts">
                <BrandMark brand="tailscale" size={ICON.sm} />
                Tailscale
              </span>
            ) : null}
          </span>
          <select className="input" aria-label="Interface" aria-describedby={describedBy} value={bind} onChange={(e) => setBind(e.target.value)} disabled={busy}>
            {choices.length === 0 ? <option value="">{allowNonTs ? "No network interfaces found" : "No Tailscale address found"}</option> : null}
            {bind && !choices.some((c) => c.address === bind) ? <option value={bind}>{bind} (not available now)</option> : null}
            {choices.map((c) => (
              <option key={c.address} value={c.address}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        {routeLines.length > 0 ? (
          <div className="warn-text ra-route" id={routeId}>
            {routeLines.map((l) => (
              <p key={l}>{l}</p>
            ))}
          </div>
        ) : null}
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
      {!hasTailscale ? (
        <p className="quiet">
          This computer has no Tailscale address. Install Tailscale from tailscale.com and sign in on this computer and on your phone; its address then shows up here.
        </p>
      ) : null}

      <div>
        <label className="setting setting-check">
          <input type="checkbox" checked={allowNonTs} disabled={busy} onChange={(e) => void saveAllow(e.target.checked)} />
          <span>Allow a non-Tailscale address</span>
        </label>
        {allowNonTs ? (
          <p className="warn-text ra-warning" id={warnId}>
            Other addresses carry plain, unencrypted HTTP: anyone on that network can read the pairing code and take over this computer. Use one only over a VPN you trust (WireGuard, ZeroTier, a company VPN), never on shared Wi-Fi.
          </p>
        ) : null}
      </div>

      {ra.error ? <p className="warn-text" role="status">{ra.error}</p> : null}
      {listening ? (
        ra.urls.length === 1 ? (
          <p className="quiet">
            Open on a paired device: <span className="mono">{ra.urls[0]}</span>
          </p>
        ) : (
          <div>
            <span className="quiet">Open on a paired device:</span>
            <ul className="urls">
              {ra.urls.map((u) => (
                <li key={u}>{u}</li>
              ))}
            </ul>
          </div>
        )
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
              {unencrypted ? <p className="warn-text">Not a Tailscale address: this code travels unencrypted. Pair only over a VPN you trust.</p> : null}
              {/* Not a live region: it would be read out every second.
                  Screen readers hear the expiry only. */}
              {left > 0 ? (
                <p className="quiet">
                  Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
                </p>
              ) : (
                <p className="warn-text" role="status">
                  This code expired.
                </p>
              )}
              <div className="row">
                {left === 0 ? (
                  <IconButton icon={RotateCw} label="New code" onClick={() => void pair()} />
                ) : null}
                <IconButton icon={X} label="Close" onClick={() => setPairing(null)} />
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
