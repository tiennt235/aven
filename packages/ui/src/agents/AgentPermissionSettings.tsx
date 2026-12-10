import { ShieldOff } from "lucide-react";
import { useEffect, useState } from "react";
import type { AvenClient } from "@aven/protocol";
import { describeError, isUnimplemented } from "../errors.js";
import { ICON, Icon } from "../icons.js";

/** Each machine's toggle: "Skip permission prompts on <machine>". */
export const skipPermissionsLabel = (machine: string) => `Skip permission prompts on ${machine}`;

/**
 * Settings › Agents: "skip permission prompts", explained once, then one toggle per connected machine (its daemon
 * keeps it and applies it to every agent started there, from any client or the assistant). A toggle that is on
 * carries the warning tint and the skips-prompts mark (DESIGN.md › Settings forms).
 */
export function AgentPermissionSettings({ machines }: { machines: { id: string; label: string; client: AvenClient | null }[] }) {
  const live = machines.filter((m) => m.client);
  return (
    <div className="agent-permissions">
      <h3>Permission prompts</h3>
      <p className="quiet">
        When on, agents started on that machine run commands and edit files there without asking you first. Claude Code starts with{" "}
        <code>--dangerously-skip-permissions</code>, Codex with <code>--dangerously-bypass-approvals-and-sandbox</code>.
      </p>
      {live.length === 0 ? (
        <p className="quiet">Connect a machine to choose whether its agents ask before acting.</p>
      ) : (
        live.map((m) => <SkipRow key={m.id || "host"} label={m.label} client={m.client!} />)
      )}
    </div>
  );
}

function SkipRow({ label, client }: { label: string; client: AvenClient }) {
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
      <label className={`setting setting-check skip-row${on ? " on" : ""}`}>
        <input type="checkbox" checked={on ?? false} disabled={on === null} onChange={(e) => void change(e.target.checked)} />
        <span>{skipPermissionsLabel(label)}</span>
        {on ? (
          <span className="skip-row-mark" aria-hidden="true">
            <Icon icon={ShieldOff} size={ICON.sm} />
          </span>
        ) : null}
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
