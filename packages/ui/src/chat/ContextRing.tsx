import { useEffect, useRef, useState } from "react";
import type { AgentChatState, AvenClient, UsageSnapshot } from "@aven/protocol";
import { describeError } from "../errors.js";
import { level as usageLevel, mainWindows, pct, resets, windowLabel } from "../statusbar/format.js";
import { contextUse, tokens, type ContextUse } from "./composer.js";
import { modelLabel } from "./model.js";
import "./commands.css";

/** Hover this long before the popover opens; leaving closes it after the second delay (time to reach it). */
const HOVER_OPEN_MS = 250;
const HOVER_CLOSE_MS = 200;

const R = 8;
const C = 2 * Math.PI * R;

/**
 * The context ring beside Send (docs/chat.md "Context ring"): how full the agent's context is, as an arc that turns
 * warning at 70% and danger near the auto-compact point. Hover (desktop) or a tap opens the popover: tokens used of
 * the window, free, the auto-compact buffer, the model, the plan's 5-hour and weekly usage (get_usage on the agent's
 * machine), Compact now (asks first, then types /compact) and Open /usage in the terminal. `openKey` changing opens it
 * (the composer's /usage and /cost).
 */
export function ContextRing({
  client,
  state: st,
  openKey,
  canCompact,
  onCompact,
  onUsageInTerminal,
}: {
  client: AvenClient | null;
  state: AgentChatState | null;
  openKey: number;
  /** Why Compact now (and Open /usage) cannot run now ("Wait until the agent stops working."); "" when they can. */
  canCompact: string;
  onCompact: () => void;
  onUsageInTerminal: (() => void) | null;
}) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const use = contextUse(st);

  useEffect(() => {
    if (openKey) {
      setOpen(true);
      setPinned(true);
    }
  }, [openKey]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (root.current?.contains(e.target as Node)) return;
      setOpen(false);
      setPinned(false);
    };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      const inside = root.current?.contains(document.activeElement);
      setOpen(false);
      setPinned(false);
      if (inside) button.current?.focus();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);

  if (!st) return <span className="chat-ring-slot" />;
  const hover = (on: boolean) => {
    clearTimeout(timer.current);
    if (pinned) return;
    timer.current = setTimeout(() => setOpen(on), on ? HOVER_OPEN_MS : HOVER_CLOSE_MS);
  };
  const label = use ? `Context ${Math.round(use.percent)}% used${use.level === "high" ? ", near auto-compact" : ""}` : "Context usage";
  return (
    <div className="chat-ring" ref={root} onPointerEnter={(e) => e.pointerType === "mouse" && hover(true)} onPointerLeave={(e) => e.pointerType === "mouse" && hover(false)}>
      <button
        ref={button}
        type="button"
        className={`chat-ring-btn lv-${use?.level ?? "none"}`}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          clearTimeout(timer.current);
          // A click pins it open (and a second one closes it); hover alone closes on leave.
          if (open && pinned) {
            setOpen(false);
            setPinned(false);
          } else {
            setOpen(true);
            setPinned(true);
          }
        }}
      >
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden className="chat-ring-svg">
          <circle className="chat-ring-track" cx="10" cy="10" r={R} />
          {use ? <circle className="chat-ring-arc" cx="10" cy="10" r={R} strokeDasharray={`${(C * Math.max(use.percent, 2)) / 100} ${C}`} transform="rotate(-90 10 10)" /> : null}
        </svg>
      </button>
      {open ? <ContextPop client={client} state={st} use={use} canCompact={canCompact} onCompact={onCompact} onUsageInTerminal={onUsageInTerminal} onDone={() => setOpen(false)} /> : null}
    </div>
  );
}

function ContextPop({
  client,
  state: st,
  use,
  canCompact,
  onCompact,
  onUsageInTerminal,
  onDone,
}: {
  client: AvenClient | null;
  state: AgentChatState;
  use: ContextUse | null;
  canCompact: string;
  onCompact: () => void;
  onUsageInTerminal: (() => void) | null;
  onDone: () => void;
}) {
  const [usage, setUsage] = useState<UsageSnapshot | null | undefined>(undefined);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!client) return;
    let live = true;
    client.getUsage().then(
      (list) => live && setUsage(list.find((s) => s.cli === st.kind && s.windows.length > 0) ?? null),
      (e: unknown) => {
        if (!live) return;
        setUsageError(describeError(e));
        setUsage(null);
      },
    );
    return () => {
      live = false;
    };
  }, [client, st.kind]);
  const now = Date.now();
  const windows = usage ? mainWindows(usage) : [];
  return (
    <div className="chat-ring-pop" role="dialog" aria-label="Context and usage">
      <div className="chat-ring-sec">
        <div className="chat-ring-head">
          <span className="chat-mode-h">Context</span>
          {use ? <span className={`chat-ring-pct lv-${use.level}`}>{Math.round(use.percent)}% used</span> : null}
        </div>
        {use ? (
          <>
            <div className={`chat-ring-meter lv-${use.level}`} aria-hidden>
              <span style={{ width: `${use.percent}%` }} />
            </div>
            <dl className="chat-ring-dl">
              <dt>Used</dt>
              <dd>
                {tokens(use.used)} of {tokens(use.window)} tokens
              </dd>
              <dt>Free</dt>
              <dd>{tokens(use.free)}</dd>
              {use.buffer ? (
                <>
                  <dt>Auto-compact</dt>
                  <dd>
                    near {tokens(use.compactAt)} ({tokens(use.buffer)} buffer)
                  </dd>
                </>
              ) : null}
              {st.model ? (
                <>
                  <dt>Model</dt>
                  <dd>{modelLabel(st.model)}</dd>
                </>
              ) : null}
            </dl>
          </>
        ) : (
          <p className="chat-mode-foot">Context use shows after the agent's next reply.</p>
        )}
      </div>
      <div className="chat-ring-sec">
        <span className="chat-mode-h">Plan usage</span>
        {usage === undefined ? (
          <p className="chat-mode-foot">Loading…</p>
        ) : windows.length ? (
          <dl className="chat-ring-dl">
            {windows.map((w) => (
              <WindowRow key={w.id} label={windowLabel(w)} percent={w.usedPercent} reset={resets(w, now)} />
            ))}
          </dl>
        ) : (
          <p className="chat-mode-foot">{usageError ? `Could not read usage: ${usageError}` : "Shows once the CLI reports it (after a reply in a session Aven started)."}</p>
        )}
      </div>
      <div className="chat-ring-sec chat-ring-actions">
        {confirm ? (
          <>
            <p className="chat-mode-foot">Summarize the conversation now to free context? The agent keeps a summary, not the full history.</p>
            <div className="row chat-ring-confirm">
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  setConfirm(false);
                  onDone();
                  onCompact();
                }}
              >
                Compact
              </button>
              <button type="button" className="btn ghost" autoFocus onClick={() => setConfirm(false)}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <button type="button" className="btn" disabled={Boolean(canCompact)} title={canCompact || undefined} onClick={() => setConfirm(true)}>
              Compact now
            </button>
            {onUsageInTerminal ? (
              <button
                type="button"
                className="link-btn"
                disabled={Boolean(canCompact)}
                onClick={() => {
                  onDone();
                  onUsageInTerminal();
                }}
              >
                Open /usage in the terminal
              </button>
            ) : null}
          </>
        )}
        {canCompact && !confirm ? <p className="chat-mode-foot">{canCompact}</p> : null}
      </div>
    </div>
  );
}

function WindowRow({ label, percent, reset }: { label: string; percent: number; reset: string }) {
  const lv = usageLevel(percent);
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <span className={`chat-ring-usage lv-${lv}`}>{pct(percent)}</span>
        {reset ? <span className="chat-ring-reset"> · {reset}</span> : null}
      </dd>
    </>
  );
}
