import { Ellipsis, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { startSkipsPrompts } from "../agents/SkipsPrompts.js";
import { Icon, ICON } from "../icons.js";
import { useOverlay } from "../overlay.js";
import { moveFocus } from "../primitives/focus.js";
import type { StoreState } from "../store.js";
import { KindIcon } from "./kindIcons.js";
import { kindLabel, notInstalledDetail, notInstalledLabel } from "./kindLabel.js";
import "./kindRow.css";

/** What a new tab can be: "terminal", "browser" (a tab in the browser pane) or a daemon AgentKind id. */
export type KindChoice = string;
/** icon: a Lucide icon for "…"; every kind draws KindIcon (the products' own marks). */
type ChoiceDef = { id: KindChoice; label: string; icon?: LucideIcon };
const MORE: ChoiceDef = { id: "more", label: "Start with a prompt or profile…", icon: Ellipsis };

/**
 * Terminal, then every agent CLI the machine's daemon knows (not "shell", which needs a command); Claude Code and
 * Codex while the kinds load, so the row does not jump.
 */
export function detectedChoices(state: StoreState): KindChoice[] {
  const kinds = state.agentKinds?.filter((k) => k.id !== "shell").map((k) => k.id) ?? ["claude-code", "codex"];
  return ["terminal", ...kinds];
}

/**
 * The new-tab menu's list, the same in the worktree tab strip and the instant window: detectedChoices, then
 * Browser tab where the shell has an embedded browser.
 */
export function newTabChoices(state: StoreState, browser: boolean): KindChoice[] {
  return [...detectedChoices(state), ...(browser ? ["browser"] : [])];
}

function choiceDef(id: KindChoice, state: StoreState): ChoiceDef {
  return { id, label: kindLabel(id, state.agentKinds) };
}

const KIND = ".kind-btn";

/**
 * What a new tab can be, as a row of icon buttons (a horizontal menu): Terminal, agent CLIs and, where
 * offered, Browser tab and a last "…". The first enabled item has focus. An agent whose CLI is missing stays
 * focusable but aria-disabled, the caption saying why; one that will skip its permission prompts (the
 * machine's agent setting) says so in the caption. Arrow keys, Home and End move along the row as Tab
 * does; Enter starts; Escape, a click outside or Tab past either end closes it, and focus goes back to
 * the opener. A one-line caption under the icons names the one focused or under the pointer ("Claude Code").
 */
export function KindRow({
  state,
  choices,
  label,
  className,
  style,
  opener,
  onPick,
  onMore,
  onClose,
  children,
}: {
  state: StoreState;
  choices: readonly KindChoice[];
  /** The menu's accessible name, e.g. "New tab". */
  label: string;
  /** Placement classes. */
  className?: string;
  style?: CSSProperties;
  /** CSS selector of the button(s) that open the row: clicks on them are not "outside", and focus returns there. */
  opener: string;
  onPick: (choice: KindChoice) => void;
  /** A last "…" icon: start with a first prompt or a profile (a dialog). */
  onMore?: () => void;
  onClose: () => void;
  /** Extra items or notes under the icons. */
  children?: ReactNode;
}) {
  const el = useRef<HTMLDivElement>(null);
  // Focus goes back to the button that opened the row (Safari does not focus a clicked button), else to where it was.
  const [back] = useState(() => document.querySelector<HTMLElement>(opener) ?? (document.activeElement as HTMLElement | null));
  useOverlay(el);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  /** The item the caption names: the last one focused or pointed at. */
  const [caption, setCaption] = useState<KindChoice | null>(null);

  useEffect(() => {
    const row = el.current!;
    (row.querySelector<HTMLElement>(`${KIND}:not([aria-disabled="true"])`) ?? row.querySelector<HTMLElement>(KIND) ?? row).focus();
    const down = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (t && !row.contains(t) && !t.closest(opener)) closeRef.current();
    };
    document.addEventListener("mousedown", down);
    return () => {
      document.removeEventListener("mousedown", down);
      const now = document.activeElement;
      if ((!now || now === document.body || row.contains(now)) && back?.isConnected && back !== document.body) back.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return closeRef.current();
    }
    const kinds = [...e.currentTarget.querySelectorAll<HTMLElement>(KIND)];
    // Tab moves along the row; past either end of the whole menu it closes it.
    if (e.key === "Tab") {
      const all = [...e.currentTarget.querySelectorAll<HTMLElement>("button")];
      if (e.target === (e.shiftKey ? all[0] : all.at(-1))) closeRef.current();
      return;
    }
    if (!kinds.includes(e.target as HTMLElement)) return;
    const key = e.key === "ArrowDown" ? "ArrowRight" : e.key === "ArrowUp" ? "ArrowLeft" : e.key;
    if (moveFocus(kinds, key, false)) e.preventDefault();
  };

  const kinds = state.agentKinds;
  const tips = new Map<KindChoice, string>();
  /** The longer story of a disabled icon (its description and tooltip), where the caption says it short. */
  const details = new Map<KindChoice, string>();
  for (const id of choices) {
    const c = choiceDef(id, state);
    if (id === "terminal" || id === "browser") {
      tips.set(id, c.label);
      continue;
    }
    const k = kinds?.find((x) => x.id === id);
    tips.set(
      id,
      !kinds
        ? (state.errors.agentKinds ?? "Checking…")
        : !k
          ? `${c.label}: not known to the daemon`
          : !k.installed
            ? (details.set(id, notInstalledDetail(k.command, state.info?.hostname)), notInstalledLabel(c.label))
            : startSkipsPrompts(k, state.agentSettings)
              ? `${c.label} (skips permission prompts)`
              : c.label,
    );
  }
  if (onMore) tips.set(MORE.id, MORE.label);
  // The caption under the icons names the one focused or under the pointer, so a first open is not a guess.
  const shownCaption = tips.get(caption ?? "") ?? tips.get(choices[0] ?? "") ?? "";
  // A long state ("Claude Code (skips permission prompts)") wraps: then two lines are kept for every item, so the
  // row does not change height as focus moves.
  const twoLines = [...tips.values()].some((t) => t.length > 26);
  const track = (e: { target: EventTarget }) => {
    const id = (e.target as Element).closest<HTMLElement>(KIND)?.dataset.kind;
    if (id) setCaption(id);
  };
  return (
    <div
      ref={el}
      className={`menu kind-row ${className ?? ""}`}
      style={style}
      role="menu"
      aria-label={label}
      aria-orientation="horizontal"
      tabIndex={-1}
      onKeyDown={onKey}
    >
      <div className="kind-row-items" onFocus={track} onMouseOver={track}>
        {choices.map((id) => {
          const c = choiceDef(id, state);
          const tip = tips.get(id)!;
          if (id === "terminal" || id === "browser") return <KindButton key={id} choice={c} tip={tip} onPick={onPick} />;
          const k = kinds?.find((x) => x.id === id);
          return <KindButton key={id} choice={c} tip={tip} detail={details.get(id)} disabled={!k?.installed} onPick={onPick} />;
        })}
        {onMore ? <KindButton choice={MORE} tip={MORE.label} onPick={onMore} /> : null}
      </div>
      {/* The row's visible label; decorative for screen readers: each icon's name and description say it. */}
      <p className={`kind-row-caption ${twoLines ? "two-lines" : ""}`} aria-hidden>
        {shownCaption}
      </p>
      {children}
    </div>
  );
}

/**
 * One icon of the row: its name is the label; the row's caption shows the name with the state (missing CLI,
 * skipped prompts), which screen readers get as its description. No tooltip, which would cover the caption with
 * the same words, except the detail of a missing CLI ("codex is not on PATH on devbox"), which the short caption
 * ("Codex: not installed") leaves out.
 */
function KindButton({ choice, tip, detail, disabled = false, onPick }: { choice: ChoiceDef; tip: string; detail?: string; disabled?: boolean; onPick: (c: KindChoice) => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      className="icon-btn kind-btn"
      aria-label={choice.label}
      aria-description={detail ? `${tip}. ${detail}` : tip !== choice.label ? tip : undefined}
      title={detail}
      aria-disabled={disabled || undefined}
      data-kind={choice.id}
      onClick={() => !disabled && onPick(choice.id)}
    >
      {choice.icon ? <Icon icon={choice.icon} size={ICON.md} /> : <KindIcon kind={choice.id} size={ICON.md} />}
    </button>
  );
}
