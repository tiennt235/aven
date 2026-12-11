import { useEffect, useState } from "react";
import type { AvenClient, UsageSettings } from "@aven/protocol";
import { describeError, isUnimplemented } from "../errors.js";

/** What turning live usage on does, word for word in Settings. */
export const LIVE_USAGE_HELP =
  "Reads the login your CLI saved and asks Anthropic for your current limits, about once a minute while Aven is open. The login is not stored or used for anything else.";

/** Each machine's toggles: "Live Claude Code usage on <machine>". */
export const liveUsageLabel = (cli: "claude" | "codex", machine: string) => `Live ${cli === "claude" ? "Claude Code" : "Codex"} usage on ${machine}`;

/**
 * Settings › Status bar › Live usage from Anthropic / OpenAI: explained once, then one checkbox per CLI per connected
 * machine. Each machine's daemon keeps its own setting and reads its own CLI logins; off by default.
 */
export function LiveUsageSettings({ machines }: { machines: { id: string; label: string; client: AvenClient | null }[] }) {
  const live = machines.filter((m) => m.client);
  return (
    <section className="sb-settings-usage sb-settings-live" aria-labelledby="sb-live-h">
      <h3 id="sb-live-h">Live usage from Anthropic / OpenAI</h3>
      <p className="quiet">{LIVE_USAGE_HELP}</p>
      <p className="quiet">
Codex asks OpenAI the same way, with its ChatGPT login. Each machine asks only for its own logins.
      </p>
      {live.length === 0 ? <p className="quiet">Connect a machine to turn on live usage there.</p> : live.map((m) => <LiveRows key={m.id || "host"} label={m.label} client={m.client!} />)}
    </section>
  );
}

function LiveRows({ label, client }: { label: string; client: AvenClient }) {
  const [st, setSt] = useState<Pick<UsageSettings, "liveClaude" | "liveCodex"> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [old, setOld] = useState(false);
  useEffect(() => {
    let on = true;
    client.getUsageSettings().then(
      (s) => on && setSt({ liveClaude: s.liveClaude, liveCodex: s.liveCodex }),
      (e) => on && (isUnimplemented(e) ? setOld(true) : setError(describeError(e))),
    );
    return () => {
      on = false;
    };
  }, [client]);
  const change = async (field: "liveClaude" | "liveCodex", next: boolean) => {
    if (!st) return;
    setError(null);
    const prev = st;
    setSt({ ...st, [field]: next });
    try {
      const s = await client.setUsageSettings({ [field]: next });
      setSt({ liveClaude: s.liveClaude, liveCodex: s.liveCodex });
    } catch (e) {
      setSt(prev);
      setError(describeError(e));
    }
  };
  if (old) return <p className="quiet">{label}: this machine's avend is older and has no live usage; update it to choose.</p>;
  return (
    <div>
      <label className="setting setting-check">
        <input type="checkbox" checked={st?.liveClaude ?? false} disabled={st === null} onChange={(e) => void change("liveClaude", e.target.checked)} />
        <span>{liveUsageLabel("claude", label)}</span>
      </label>
      <label className="setting setting-check">
        <input type="checkbox" checked={st?.liveCodex ?? false} disabled={st === null} onChange={(e) => void change("liveCodex", e.target.checked)} />
        <span>{liveUsageLabel("codex", label)}</span>
      </label>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
