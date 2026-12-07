import { useEffect, useState } from "react";
import type { AvenClient, GetInfoResponse } from "@aven/protocol";
import type { Connection } from "./connection.js";
import { useConnection } from "./useConnection.js";

export function App({ connection }: { connection: Connection }) {
  const status = useConnection(connection);
  const client = status.state === "connected" ? status.client : null;
  const info = useDaemonInfo(client);
  const lastBeat = useHeartbeat(client);

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">Aven</div>
        <nav>
          <h2>Machines</h2>
          <button className="machine active" type="button">
            <span className={`dot ${status.state}`} aria-hidden />
            <span className="machine-name">{info?.hostname ?? "This computer"}</span>
            <span className="machine-kind">host</span>
          </button>
        </nav>
      </aside>

      <main className="main">
        <header className="main-header">
          <h1>{info?.hostname ?? "Host"}</h1>
          <StatusLabel status={status.state} reason={status.state === "disconnected" ? status.reason : undefined} />
        </header>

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
              <dt>Last heartbeat</dt>
              <dd>{lastBeat ? new Date(lastBeat).toLocaleTimeString() : "waiting"}</dd>
            </dl>
          ) : (
            <p className="muted">{status.state === "connected" ? "Loading…" : "No daemon connection yet."}</p>
          )}
        </section>

        <section className="panel">
          <h2>Projects</h2>
          <p className="muted">Projects, worktrees, terminals and agents arrive in milestone M1.</p>
        </section>
      </main>
    </div>
  );
}

function StatusLabel({ status, reason }: { status: string; reason?: string | undefined }) {
  const text = { connecting: "Connecting", connected: "Connected", disconnected: "Disconnected" }[status] ?? status;
  return (
    <span className={`status ${status}`} title={reason}>
      <span className={`dot ${status}`} aria-hidden />
      {text}
      {reason ? <span className="muted"> · {reason}</span> : null}
    </span>
  );
}

function useDaemonInfo(client: AvenClient | null): GetInfoResponse | null {
  const [info, setInfo] = useState<GetInfoResponse | null>(null);
  useEffect(() => {
    if (!client) return;
    let live = true;
    client.getInfo().then((i) => live && setInfo(i), () => {});
    return () => {
      live = false;
    };
  }, [client]);
  return info;
}

function useHeartbeat(client: AvenClient | null): number | null {
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    if (!client) return;
    const sub = client.watchHeartbeat(2000, (hb) => setAt(Number(hb.serverTimeUnixMs)));
    sub.done.catch(() => {});
    return () => sub.cancel();
  }, [client]);
  return at;
}
