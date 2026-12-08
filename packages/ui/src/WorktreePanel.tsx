import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { BookOpen, Maximize2, X } from "lucide-react";
import type { Worktree } from "@aven/protocol";
import type { FileEnv } from "./fileEnv.js";
import { FilePane } from "./FilePane.js";
import { Icon, ICON } from "./icons.js";
import { PANEL_MAX, PANEL_MIN, type PanelTab } from "./nav.js";
import { useOverlay } from "./overlay.js";
import { IconButton } from "./primitives/IconButton.js";
import { EmptyState } from "./primitives/States.js";
import { panelProps, Tabs } from "./primitives/Tabs.js";

const ID = "wt-context";

/**
 * The worktree context panel: Files, PR, Ports and Knowledge for the open
 * worktree, beside the terminals. Wide windows: a resizable column
 * (280 to 340px, width remembered). At 1024px and below: a sheet over the
 * terminals (from the right; from the bottom on phones) that Escape closes.
 */
export function WorktreePanel({
  tab,
  onTab,
  width,
  onWidth,
  sheet,
  onClose,
  portsCount,
  files,
  pr,
  ports,
  knowledge,
}: {
  tab: PanelTab;
  onTab: (t: PanelTab) => void;
  width: number;
  onWidth: (w: number) => void;
  /** Shown as a sheet over the terminals instead of a column. */
  sheet: boolean;
  onClose: () => void;
  portsCount: number;
  files: ReactNode;
  pr: ReactNode;
  ports: ReactNode;
  knowledge: ReactNode;
}) {
  const root = useRef<HTMLElement>(null);
  useOverlay(root, sheet);
  // A sheet takes focus when it opens, so Escape and Tab work from the keyboard.
  useEffect(() => {
    if (sheet) root.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }, [sheet]);

  const items: { id: PanelTab; label: ReactNode }[] = [
    { id: "files", label: "Files" },
    { id: "pr", label: "PR" },
    {
      id: "ports",
      label: (
        <>
          Ports{portsCount > 0 ? <span className="tab-count">{portsCount}</span> : null}
        </>
      ),
    },
    { id: "knowledge", label: "Knowledge" },
  ];
  const body = { files, pr, ports, knowledge }[tab];

  return (
    <aside
      ref={root}
      className={`ctx-panel ${sheet ? "sheet" : ""}`}
      aria-label="Worktree details"
      style={sheet ? undefined : { width }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && sheet && !e.defaultPrevented) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      {sheet ? null : <ResizeHandle width={width} onWidth={onWidth} />}
      <div className="ctx-head">
        <Tabs label="Worktree details" items={items} value={tab} onChange={onTab} idPrefix={ID} className="ctx-tabs" />
        <IconButton icon={X} label="Close panel" aria-keyshortcuts="Control+Alt+B Meta+Alt+B" onClick={onClose} />
      </div>
      <div className={`ctx-body ctx-${tab}`} {...panelProps(ID, tab)}>
        {body}
      </div>
    </aside>
  );
}

/** Drag the panel's left edge, or focus it and use the arrow keys. */
function ResizeHandle({ width, onWidth }: { width: number; onWidth: (w: number) => void }) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  const [live, setLive] = useState<number | null>(null);
  const down = (e: PointerEvent<HTMLDivElement>) => {
    drag.current = { x: e.clientX, w: width };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const w = Math.min(PANEL_MAX, Math.max(PANEL_MIN, drag.current.w + drag.current.x - e.clientX));
    setLive(w);
    onWidth(w);
  };
  const up = () => {
    drag.current = null;
    setLive(null);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 30 : 10;
    const next = { ArrowLeft: width + step, ArrowRight: width - step, Home: PANEL_MIN, End: PANEL_MAX }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    onWidth(next);
  };
  return (
    <div
      className={`ctx-resize ${live !== null ? "dragging" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize worktree details"
      aria-valuemin={PANEL_MIN}
      aria-valuemax={PANEL_MAX}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onKeyDown={key}
    />
  );
}

/** Files tab: the worktree's folder in a file pane; files and the full view open in Files. */
export function PanelFiles({
  env,
  machine,
  worktree,
  onOpenFile,
  onFullView,
}: {
  env: FileEnv;
  machine: string;
  worktree: Worktree;
  onOpenFile: (machine: string, path: string) => void;
  onFullView: (machine: string, path: string) => void;
}) {
  const [at, setAt] = useState({ machine, path: worktree.path });
  useEffect(() => setAt({ machine, path: worktree.path }), [machine, worktree.path]);
  if (!env.client(at.machine)) return <EmptyState>Not connected.</EmptyState>;
  return (
    <>
      <FilePane
        env={env}
        machine={at.machine}
        path={at.path}
        openPath={null}
        onNavigate={(path) => setAt((a) => ({ ...a, path }))}
        onMachine={(m) => setAt({ machine: m, path: "~" })}
        onOpen={(e) => onOpenFile(at.machine, e.path)}
      />
      <div className="ctx-foot">
        <button type="button" className="btn ghost small-btn" onClick={() => onFullView(at.machine, at.path)}>
          <Icon icon={Maximize2} size={ICON.sm} />
          Open full view
        </button>
      </div>
    </>
  );
}

/** Knowledge tab: until the local graph lands, the way into Knowledge for this worktree. */
export function PanelKnowledge({ label, onOpen }: { label: string; onOpen: () => void }) {
  return (
    <div className="ctx-knowledge">
      <p className="muted">Distill this worktree's agent transcripts into notes, or review what was distilled from it.</p>
      <button type="button" className="btn" onClick={onOpen}>
        <Icon icon={BookOpen} size={ICON.sm} />
        Open Knowledge for {label}
      </button>
    </div>
  );
}
