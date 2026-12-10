import { Plus } from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../icons.js";
import type { StoreState } from "../store.js";
import { KindRow, newTabChoices, type KindChoice } from "./KindRow.js";

/**
 * The worktree tab strip's +: opens the KindRow under it, Terminal focused: Terminal, every agent CLI the machine
 * detects, Browser tab (a new tab in the worktree's browser pane, which also holds its headless browsers), then "…" (onMore: a first prompt or a
 * profile). The instant window's + shows the same list (newTabChoices).
 */
export function NewTabButton({
  state,
  browser = false,
  disabled,
  onPick,
  onMore,
}: {
  state: StoreState;
  /** Offer Browser tab (the shell has an embedded browser). */
  browser?: boolean;
  disabled: boolean;
  onPick: (choice: KindChoice) => void;
  onMore?: () => void;
}) {
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const choices = newTabChoices(state, browser);
  return (
    <>
      <button
        type="button"
        className="tab-new"
        title="New tab"
        aria-label="New tab"
        aria-haspopup="menu"
        aria-expanded={Boolean(at)}
        disabled={disabled}
        onClick={(e) => {
          if (at) return setAt(null);
          const r = e.currentTarget.getBoundingClientRect();
          // Under the +, kept inside the viewport (34px per icon).
          setAt({ left: Math.max(4, Math.min(r.left, window.innerWidth - 8 - 34 * (choices.length + (onMore ? 1 : 0)))), top: r.bottom + 2 });
        }}
      >
        <Icon icon={Plus} />
      </button>
      {at
        ? createPortal(
            <KindRow
              state={state}
              choices={choices}
              label="New tab"
              className="tab-new-menu"
              style={{ position: "fixed", left: at.left, top: at.top, zIndex: 30 }}
              opener=".tab-new"
              onPick={(c) => {
                setAt(null);
                onPick(c);
              }}
              onMore={
                onMore &&
                (() => {
                  setAt(null);
                  onMore();
                })
              }
              onClose={() => setAt(null)}
            />,
            document.body,
          )
        : null}
    </>
  );
}
