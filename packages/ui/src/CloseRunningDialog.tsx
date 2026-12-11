import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "./primitives/Dialog.js";
import { setSetting } from "./settings.js";

/**
 * The question for closing tabs whose shell or agent still runs (worktree tabs, instant sessions):
 * Stop it, Keep running in background, or Cancel, with "Don't ask again". Settings ›
 * Terminal (closeRunningTab) decides whether it shows at all. Cancel has focus first; Escape,
 * the backdrop and × cancel, and Cancel ignores the checkbox. `returnFocus` puts focus back on
 * the tab strip once the dialog is gone. Portaled to the body: the instant window and the drawer
 * would hold a fixed dialog inside them.
 */
export function CloseRunningDialog({
  labels,
  reopenFrom,
  onStop,
  onKeep,
  onCancel,
  returnFocus,
}: {
  /** The running tabs' labels; one dialog for all of them. */
  labels: readonly string[];
  /** Where a kept tab comes back from, after "reopen it from". */
  reopenFrom: string;
  onStop: () => void;
  onKeep: () => void;
  onCancel: () => void;
  returnFocus?: () => void;
}) {
  const [remember, setRemember] = useState(false);
  const bodyId = useId();
  const one = labels.length === 1;
  const title = one ? `${labels[0]} is still running` : `${labels.length} terminals are still running`;
  const choose = (choice: "stop" | "keep") => {
    if (remember) setSetting("closeRunningTab", choice);
    if (choice === "stop") onStop();
    else onKeep();
  };
  return createPortal(
    <Dialog title={title} onClose={onCancel} className="close-running" alert describedBy={bodyId} returnFocus={returnFocus}>
      <p id={bodyId} className="close-running-text">
        {one
          ? `Stop it ends the program. Keep running in background hides the tab while the session keeps running; reopen it from ${reopenFrom}.`
          : `Stop them ends the programs. Keep running in background hides the tabs while the sessions keep running; reopen them from ${reopenFrom}.`}
      </p>
      {one ? null : (
        <ul className="close-running-list">
          {labels.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
      <div className="close-running-remember">
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} aria-describedby={`${bodyId}-hint`} />
          Don't ask again
        </label>
        <p id={`${bodyId}-hint`} className="quiet">
          You can change this in Settings › Terminal.
        </p>
      </div>
      <div className="row close-running-actions">
        <button type="button" className="btn danger" onClick={() => choose("stop")}>
          {one ? "Stop it" : "Stop them"}
        </button>
        <button type="button" className="btn" onClick={() => choose("keep")}>
          Keep running in background
        </button>
        <button type="button" className="btn ghost" data-autofocus onClick={onCancel}>
          Cancel
        </button>
      </div>
    </Dialog>,
    document.body,
  );
}
