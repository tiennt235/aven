import { SessionState, type Session } from "@aven/protocol";
import type { UpdateState } from "./types.js";

/**
 * The update card (UpdateCard.tsx): which step it shows for the updater's
 * state, the per-device "Later" memory, and where it sits in the window.
 */
export type CardStep =
  | { step: "available"; version: string; notes: string; manual: boolean }
  | { step: "downloading"; version: string; percent: number }
  | { step: "ready"; version: string }
  /** stalled: no bytes for 60 s, not a failure the server or the network reported. */
  | { step: "error"; version: string; message: string; stalled?: boolean };

export interface CardContext {
  /** The last version the updater named (available, downloading, ready); errors carry none of their own. */
  version: string;
  /** An update was under way (available, downloading or ready) or the card started one: an error belongs on the card. */
  inFlight: boolean;
  /** The user pressed Update or Retry on the card: its download shows progress instead of running unseen. */
  engaged: boolean;
}

/**
 * The step to show, or null. An in-place install downloads on its own
 * (electron-updater's autoDownload), so its card appears at ready; a .deb's
 * "available" asks, since that install cannot replace itself. A check that
 * fails before any update was found (offline) stays in Settings › Updates.
 */
export function cardStep(s: UpdateState, ctx: CardContext): CardStep | null {
  switch (s.state) {
    case "available":
      if (s.manual) return { step: "available", version: s.version, notes: s.notes, manual: true };
      return ctx.engaged ? { step: "downloading", version: s.version, percent: 0 } : null;
    case "downloading":
      return ctx.engaged ? { step: "downloading", version: s.version || ctx.version, percent: s.percent } : null;
    case "ready":
      return { step: "ready", version: s.version };
    case "stalled":
      return ctx.inFlight ? { step: "error", version: s.version || ctx.version, message: s.message, stalled: true } : null;
    case "error":
      return ctx.inFlight || s.version ? { step: "error", version: s.version || ctx.version, message: s.message } : null;
    default:
      return null;
  }
}

/** The first line of the release notes when it is short enough for the card, else null ("What's new" instead). */
export function noteLine(notes: string, max = 90): string | null {
  const first = notes
    .split("\n")
    .map((l) => l.replace(/^[•*\-#\s]+/, "").trim())
    .find(Boolean);
  return first && first.length <= max ? first : null;
}

export const LATER_KEY = "aven.update.later";

/** The version the user put off with Later on this device, or null. */
export function loadLater(): string | null {
  try {
    return localStorage.getItem(LATER_KEY);
  } catch {
    return null;
  }
}

export function saveLater(version: string): void {
  try {
    localStorage.setItem(LATER_KEY, version);
  } catch {
    // Private mode or no storage: hidden for this run only.
  }
}

/** Terminals and agents running on every connected machine: an app restart leaves them running. */
export function liveSessions(states: readonly { sessions: ReadonlyMap<string, Session> }[]): { terminals: number; agents: number } {
  let terminals = 0;
  let agents = 0;
  for (const st of states) {
    for (const s of st.sessions.values()) {
      if (s.state !== SessionState.RUNNING) continue;
      if (s.agentId) agents++;
      else terminals++;
    }
  }
  return { terminals, agents };
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const CARD_WIDTH = 320;
export const CARD_INSET = 16;
/** Space kept between the card and the instant-session button when they share a corner. */
export const CARD_GAP = 12;

/**
 * The card's offsets from the window's right and bottom edges: the
 * bottom-right corner above the status bar (floor: the bar's top, or the
 * window's bottom), 320px wide (the window's width on phones), raised above the instant-session button when the
 * button sits in that corner. The button can be in any corner; the card
 * only moves when the two would overlap.
 */
export function cardPlacement(
  win: { width: number; height: number },
  floor: number,
  card: { width: number; height: number },
  fab: Box | null,
): { right: number; bottom: number; width: number } {
  // Phones (the 720px breakpoint): the width of the window, like the status bar's popovers.
  const width = win.width <= 720 ? Math.max(0, win.width - 2 * CARD_INSET) : CARD_WIDTH;
  const right = CARD_INSET;
  let bottom = win.height - floor + CARD_INSET;
  if (fab && fab.right > fab.left && fab.bottom > fab.top) {
    const box = { left: win.width - right - width, right: win.width - right, top: win.height - bottom - card.height, bottom: win.height - bottom };
    const overlaps = fab.left < box.right + CARD_GAP && fab.right > box.left - CARD_GAP && fab.top < box.bottom + CARD_GAP && fab.bottom > box.top - CARD_GAP;
    if (overlaps) bottom = win.height - fab.top + CARD_GAP;
  }
  return { right, bottom, width };
}
