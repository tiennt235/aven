import { RefreshCw } from "lucide-react";
import { IconButton } from "../primitives/IconButton.js";
import { pendingText, updateStatusText } from "./useUpdates.js";
import type { UpdateChannel, UpdatesHost, UpdateView } from "./types.js";

/** Settings → Updates: version, channel, automatic checks, Check now, status. */
export function UpdatesSettings({ host, view }: { host: UpdatesHost; view: UpdateView | null }) {
  if (!view) return <p className="muted">Reading the updater…</p>;
  const s = view.status;
  const off = s.state === "unsupported";
  const pending = pendingText(view);
  const busy = s.state === "checking" || s.state === "downloading" || (s.state === "available" && !s.manual);
  return (
    <>
      <dl className="facts">
        <dt>Version</dt>
        <dd>{view.currentVersion}</dd>
        <dt>Last checked</dt>
        <dd>{view.lastChecked ? new Date(view.lastChecked).toLocaleString() : "not yet"}</dd>
      </dl>
      <label className="setting">
        <span>Update channel</span>
        <select
          className="machine-select"
          value={view.channel}
          disabled={off}
          onChange={(e) => host.send({ op: "setChannel", channel: e.target.value as UpdateChannel })}
        >
          <option value="prerelease">Pre-releases</option>
          <option value="stable">Stable</option>
        </select>
      </label>
      <label className="setting setting-check">
        <input type="checkbox" checked={view.auto} disabled={off} onChange={(e) => host.send({ op: "setAuto", auto: e.target.checked })} />
        <span>Check automatically</span>
      </label>
      <p className={s.state === "error" ? "form-error" : "quiet"} role="status">
        {updateStatusText(view)}
      </p>
      {pending ? <p className="quiet">{pending}</p> : null}
      {s.state === "available" && s.manual && s.notes ? <pre className="update-notes">{s.notes}</pre> : null}
      <div className="update-actions">
        <IconButton icon={RefreshCw} label="Check now" disabled={off || busy || s.state === "ready"} onClick={() => host.send({ op: "check" })} />
        {s.state === "ready" ? (
          <button type="button" className="btn primary" onClick={() => host.send({ op: "install" })}>
            Restart to update to {s.version}
          </button>
        ) : s.state === "available" && s.manual ? (
          <button type="button" className="btn primary" onClick={() => host.send({ op: "install" })}>
            Open the {s.version} release page
          </button>
        ) : null}
      </div>
      <p className="quiet">
        Pre-releases follows every release on GitHub; Stable only those not marked pre-release. Saved on this computer.
      </p>
    </>
  );
}
