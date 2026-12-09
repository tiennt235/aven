import { useEffect, useState } from "react";
import type { AvenClient } from "@aven/protocol";
import { describeError, isUnimplemented } from "../errors.js";

/** The toggle's label; the flags are what each daemon adds (AgentKind.skip_permissions_flag). */
export const SKIP_PERMISSIONS_LABEL =
  "Skip permission prompts when starting agents (Claude Code: --dangerously-skip-permissions; Codex: --dangerously-bypass-approvals-and-sandbox)";

/**
 * Settings › Agents: "skip permission prompts", one toggle per connected machine (its daemon keeps it and applies it
 * to every agent started there, from any client or the assistant).
 */
export function AgentPermissionSettings({ machines }: { machines: { id: string; label: string; client: AvenClient | null }[] }) {
  const live = machines.filter((m) => m.client);
  if (live.length === 0) return <p className="quiet">Connect a machine to choose whether its agents ask before acting.</p>;
  return (
    <div className="agent-permission-rows">
      {live.map((m) => (
        <SkipRow key={m.id || "host"} label={m.label} client={m.client!} multi={live.length > 1} />
      ))}
      <p className="quiet">When on, agents started on that machine run commands and edit files there without asking you first.</p>
    </div>
  );
}

function SkipRow({ label, client, multi }: { label: string; client: AvenClient; multi: boolean }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [old, setOld] = useState(false);
  useEffect(() => {
    let live = true;
    client.getAgentSettings().then(
      (s) => live && setOn(s.skipPermissions),
      (e) => live && (isUnimplemented(e) ? setOld(true) : setError(describeError(e))),
    );
    return () => {
      live = false;
    };
  }, [client]);
  const change = async (next: boolean) => {
    setError(null);
    setOn(next);
    try {
      setOn((await client.setAgentSettings({ skipPermissions: next })).skipPermissions);
    } catch (e) {
      setOn(!next);
      setError(describeError(e));
    }
  };
  return (
    <div>
      <label className="setting setting-check">
        <input type="checkbox" checked={on ?? false} disabled={on === null} onChange={(e) => void change(e.target.checked)} />
        <span>
          {SKIP_PERMISSIONS_LABEL}
          {multi ? <span className="muted"> · {label}</span> : null}
        </span>
      </label>
      {old ? <p className="quiet">{label}: this machine's avend is older and has no such setting; update it to choose.</p> : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
