import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CornerDownLeft } from "lucide-react";
import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import type { BarKey } from "./terminalKeys.js";

/**
 * The keys a phone keyboard lacks, in one row above it while a terminal has focus on a touch screen.
 * The buttons never take focus (pointerdown is cancelled), so the keyboard stays open. Ctrl is a
 * one-shot modifier: on, it applies to the next key from the bar or the keyboard, then turns off.
 */
export function TerminalKeyBar({ ctrl, onCtrl, onKey }: { ctrl: boolean; onCtrl: (on: boolean) => void; onKey: (k: BarKey) => void }) {
  const key = (k: BarKey, label: string, body: ReactNode, cls = "") => (
    <button key={k} type="button" className={`term-key ${cls}`} aria-label={label} tabIndex={-1} onPointerDown={keep} onClick={() => onKey(k)}>
      {body}
    </button>
  );
  return (
    <div className="term-keybar" role="toolbar" aria-label="Terminal keys" onPointerDown={keep}>
      {key("esc", "Escape", "esc")}
      {key("tab", "Tab", "tab")}
      <button type="button" className="term-key" aria-label="Control" aria-pressed={ctrl} tabIndex={-1} onPointerDown={keep} onClick={() => onCtrl(!ctrl)}>
        ctrl
      </button>
      {key("ctrl-c", "Control C", "^C")}
      {key("left", "Left arrow", <ArrowLeft className="icon" aria-hidden />, "arrow group")}
      {key("up", "Up arrow", <ArrowUp className="icon" aria-hidden />, "arrow")}
      {key("down", "Down arrow", <ArrowDown className="icon" aria-hidden />, "arrow")}
      {key("right", "Right arrow", <ArrowRight className="icon" aria-hidden />, "arrow")}
      {key("/", "Slash", "/", "group")}
      {key("~", "Tilde", "~")}
      {key("enter", "Enter", <CornerDownLeft className="icon" aria-hidden />, "enter")}
    </div>
  );
}

/** Keeps focus (and the on-screen keyboard) on the terminal. */
const keep = (e: React.PointerEvent) => e.preventDefault();

/** A touch screen as the main pointer (phones, tablets): the key bar's devices. */
export function useCoarsePointer(): boolean {
  const q = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(pointer: coarse)") : null;
  const [on, setOn] = useState(() => !!q?.matches);
  useEffect(() => {
    if (!q) return;
    const f = () => setOn(q.matches);
    q.addEventListener("change", f);
    return () => q.removeEventListener("change", f);
  }, [q]);
  return on;
}

/**
 * While active, the app fits the visual viewport: iOS Safari leaves the layout viewport full height under
 * the on-screen keyboard and pans the visual one, so without this the terminal's last rows and the key
 * bar sit behind the keyboard. #root follows the visible part (fixed to it), the terminal refits to it
 * and the bar lands just above the keyboard. Off once the keyboard closes or the terminal loses focus.
 */
export function useKeyboardViewport(active: boolean): void {
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    if (!active || !vv) return;
    const sync = () => {
      const open = window.innerHeight - vv.height > 80;
      root.toggleAttribute("data-term-keyboard", open);
      root.style.setProperty("--kb-top", `${vv.offsetTop}px`);
      root.style.setProperty("--kb-h", `${vv.height}px`);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      root.removeAttribute("data-term-keyboard");
      root.style.removeProperty("--kb-top");
      root.style.removeProperty("--kb-h");
    };
  }, [active]);
}
