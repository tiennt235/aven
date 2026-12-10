import { FileOutput } from "lucide-react";
import { useState } from "react";
import { IconButton } from "../../primitives/IconButton.js";
import type { AvenClient, SaveNotesResult, Vault } from "@aven/protocol";
import { useAction } from "../../useAction.js";
import { ICON } from "../../icons.js";
import { BrandMark } from "../../kinds/kindIcons.js";
import "../obsidian.css";

/**
 * "Export to Canvas": writes the notes shown, at their layout positions,
 * to Aven/Graph <date>.canvas (JSON Canvas 1.0: file nodes, link edges)
 * and commits it. The daemon reads the links and scales the positions.
 */
export function ExportCanvas({
  client,
  vault,
  positions,
  onOpen,
}: {
  client: Pick<AvenClient, "exportGraphCanvas">;
  vault: Vault;
  positions: () => { path: string; x: number; y: number }[];
  /** Opens the canvas in Obsidian, where reachable. */
  onOpen?: ((path: string) => void) | undefined;
}) {
  const act = useAction();
  const [done, setDone] = useState<SaveNotesResult | null>(null);

  const run = async () => {
    setDone(null);
    const r = await act.run(() => client.exportGraphCanvas({ vaultId: vault.id, positions: positions(), push: vault.remoteUrl !== "" }));
    if (r) setDone(r);
  };

  const path = done?.paths[0] ?? "";
  return (
    <span className="kn-canvas-export">
      <IconButton icon={FileOutput} label="Export to Canvas" onClick={() => void run()} disabled={act.busy} aria-busy={act.busy || undefined} />
      {act.busy ? (
        <span className="kn-canvas-status muted" role="status">
          Exporting…
        </span>
      ) : null}
      {done ? (
        <span className="kn-canvas-status" role="status" title={path}>
          Saved <span className="mono">{path.split("/").pop()}</span> · <code className="mono">{done.commitSha.slice(0, 7)}</code>
          {done.error ? <span className="warn-text"> not pushed</span> : null}
          {onOpen ? (
            <>
              {" · "}
              <button type="button" className="kn-link kn-link-mark" onClick={() => onOpen(path)}>
                <BrandMark brand="obsidian" size={ICON.sm} />
                Open in Obsidian
              </button>
            </>
          ) : null}
        </span>
      ) : null}
      {act.error ? (
        <span className="form-error small" role="alert">
          {act.error}
        </span>
      ) : null}
    </span>
  );
}
