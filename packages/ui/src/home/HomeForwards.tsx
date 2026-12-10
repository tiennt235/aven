import { useState } from "react";
import { Ellipsis } from "lucide-react";
import type { PortForward } from "@aven/protocol";
import type { MachineEntry } from "../fleet.js";
import { forwardOwner, forwardStateText, forwardUrl, remoteTarget, type CopyUrl } from "../forwards.js";
import { ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { ContextMenu, MenuItem } from "../primitives/Menu.js";
import { useRovingRows } from "../primitives/rovingRows.js";
import type { Store, StoreState } from "../store.js";
import { useAction } from "../useAction.js";

const OFFLINE = "Not connected to the Aven daemon, which serves the forwards";

/**
 * Home: every forward on every machine, one compact row each (the state mark and remote → local port, then
 * the state word with the machine, process and worktree, or the error); nothing when there are none. The line opens the
 * forward; its … menu has Open, Copy URL and Stop. One roving list: a single Tab stop (the current line,
 * then its menu), arrows between forwards. While the daemon is not connected the lines are the last known
 * state and do nothing.
 */
export function ForwardsCard({
  entries,
  hostState,
  hostStore,
  live,
  machineLabel,
  onOpenUrl,
  onCopyUrl,
  onManage,
}: {
  entries: MachineEntry[];
  hostState: StoreState;
  hostStore: Store;
  /** The host daemon is connected: it serves the forwards. */
  live: boolean;
  machineLabel: (id: string) => string;
  onOpenUrl: (machineId: string, url: string) => void;
  onCopyUrl: CopyUrl;
  onManage: () => void;
}) {
  const roving = useRovingRows<HTMLUListElement>();
  const action = useAction();
  const [menu, setMenu] = useState<{ f: PortForward; x: number; y: number } | null>(null);
  const forwards = [...hostState.forwards.values()].sort((a, b) => machineLabel(a.machineId).localeCompare(machineLabel(b.machineId)) || a.remotePort - b.remotePort);
  if (forwards.length === 0) return null;
  const open = (f: PortForward) => onOpenUrl(f.machineId, f.localUrl);
  return (
    <section className="panel forwards-card" aria-labelledby="home-forwards-h">
      <div className="panel-head">
        <h2 id="home-forwards-h">Forwarded ports</h2>
        <button type="button" className="link" aria-label="Manage forwards" onClick={onManage}>
          Manage
        </button>
      </div>
      {live ? null : <p className="fwd-offline muted small">Last known state. {OFFLINE}.</p>}
      {action.error ? <p className="bad-text small">{action.error}</p> : null}
      <ul className="fwd-rows" {...roving}>
        {forwards.map((f) => {
          const where = `${machineLabel(f.machineId)}:${remoteTarget(f)}`;
          const owner = forwardOwner(f, entries);
          const st = live ? forwardStateText[f.state] : "unknown";
          return (
            <li key={f.id} className="fwd-row" data-row={f.id} aria-label={`Forward ${where}`}>
              <button
                type="button"
                className="fwd-open"
                data-row-focus=""
                tabIndex={-1}
                aria-disabled={!live || undefined}
                aria-description={live ? `Opens ${forwardUrl(f)}` : OFFLINE}
                title={`${where} → 127.0.0.1:${f.localPort}${live ? "" : `\n${OFFLINE}`}`}
                onClick={() => live && open(f)}
              >
                <span className="fwd-line">
                  <span className={`fw-mark ${st}`} aria-hidden />
                  <span className="mono ellipsis">
                    {remoteTarget(f)} → {f.localPort}
                  </span>
                </span>
                <span className="fwd-sub ellipsis">
                  <span className={`fw-state ${st}`}>{st}</span>
                  {" · "}
                  {f.error && live ? <span className="bad-text">{f.error}</span> : <span className="muted">{[machineLabel(f.machineId), owner].filter(Boolean).join(" · ")}</span>}
                </span>
              </button>
              <IconButton
                icon={Ellipsis}
                iconSize={ICON.sm}
                label={`Actions for ${where}`}
                className="fwd-more"
                aria-haspopup="menu"
                aria-expanded={menu?.f.id === f.id}
                disabled={!live || action.busy}
                tabIndex={-1}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenu(menu?.f.id === f.id ? null : { f, x: r.right - 220, y: r.bottom + 4 });
                }}
              />
            </li>
          );
        })}
      </ul>
      {menu ? (
        <ContextMenu x={Math.max(4, menu.x)} y={menu.y} label={`Forward ${machineLabel(menu.f.machineId)}:${remoteTarget(menu.f)}`} onClose={() => setMenu(null)}>
          <MenuItem onClick={() => (setMenu(null), open(menu.f))}>Open</MenuItem>
          <MenuItem onClick={() => (setMenu(null), onCopyUrl(forwardUrl(menu.f)))}>Copy URL</MenuItem>
          <MenuItem onClick={() => (setMenu(null), void action.run(() => hostStore.stopPortForward(menu.f.id)))}>Stop</MenuItem>
        </ContextMenu>
      ) : null}
    </section>
  );
}
