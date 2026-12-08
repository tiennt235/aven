import { X } from "lucide-react";
import { Icon } from "./icons.js";
import { TransferState, type Transfer } from "@aven/protocol";
import { baseName, formatSize } from "./files.js";
import type { Store, StoreState } from "./store.js";
import { useAction } from "./useAction.js";

const active = (t: Transfer) => t.state === TransferState.QUEUED || t.state === TransferState.RUNNING;

const stateText: Record<TransferState, string> = {
  [TransferState.UNSPECIFIED]: "",
  [TransferState.QUEUED]: "queued",
  [TransferState.RUNNING]: "copying",
  [TransferState.DONE]: "done",
  [TransferState.FAILED]: "failed",
  [TransferState.CANCELLED]: "cancelled",
};

/** Sidebar section: copies between machines, with progress, cancel and errors. */
export function TransfersPanel({ hostStore, hostState, label }: { hostStore: Store; hostState: StoreState; label: (machineId: string) => string }) {
  const transfers = [...hostState.transfers.values()].sort((a, b) => Number(b.startedAtUnixMs - a.startedAtUnixMs) || a.id.localeCompare(b.id));
  if (transfers.length === 0) return null;
  const finished = transfers.some((t) => !active(t));
  return (
    <section className="transfers" aria-label="Transfers">
      <div className="section-head">
        <h2>Transfers</h2>
        {finished ? (
          <button type="button" className="btn ghost small-btn" onClick={() => hostStore.clearFinishedTransfers((t) => !active(t))}>
            Clear
          </button>
        ) : null}
      </div>
      <ul className="transfer-list">
        {transfers.slice(0, 8).map((t) => (
          <TransferRow key={t.id} t={t} hostStore={hostStore} label={label} />
        ))}
      </ul>
    </section>
  );
}

function TransferRow({ t, hostStore, label }: { t: Transfer; hostStore: Store; label: (m: string) => string }) {
  const cancel = useAction();
  const total = Number(t.bytesTotal);
  const pct = total > 0 ? Math.min(100, (Number(t.bytesDone) / total) * 100) : t.state === TransferState.DONE ? 100 : 0;
  return (
    <li className={`transfer state-${stateText[t.state]}`} aria-label={`Transfer ${baseName(t.srcPath)}`}>
      <div className="row transfer-top">
        <span className="grow ellipsis transfer-name" title={`${label(t.srcMachine)}:${t.srcPath} → ${label(t.dstMachine)}:${t.dstPath}`}>
          {baseName(t.srcPath)}
        </span>
        {active(t) ? (
          <button type="button" className="icon-btn" aria-label={`Cancel transfer of ${baseName(t.srcPath)}`} title="Cancel" disabled={cancel.busy} onClick={() => cancel.run(() => hostStore.cancelTransfer(t.id))}>
            <Icon icon={X} />
          </button>
        ) : null}
      </div>
      <div className="transfer-route ellipsis">
        {label(t.srcMachine)} → {label(t.dstMachine)}
      </div>
      <progress className="transfer-bar" max={100} value={pct} aria-label={`${Math.round(pct)}%`} />
      <div className="transfer-meta">
        <span>{stateText[t.state]}</span>
        {t.filesTotal > 1 ? (
          <span>
            {t.filesDone}/{t.filesTotal} files
          </span>
        ) : null}
        {total > 0 ? (
          <span>
            {formatSize(t.bytesDone)} / {formatSize(t.bytesTotal)}
          </span>
        ) : null}
      </div>
      {t.error ? <p className="form-error transfer-error">{t.error}</p> : null}
      {cancel.error ? <p className="form-error transfer-error">{cancel.error}</p> : null}
    </li>
  );
}
