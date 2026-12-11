import { CircleArrowUp, TriangleAlert } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Icon, ICON } from "../icons.js";
import { useOverlay } from "../overlay.js";
import { count } from "./useUpdates.js";
import { cardPlacement, cardStep, loadLater, noteLine, saveLater, type Box, type CardStep } from "./cardState.js";
import type { UpdatesHost, UpdateView } from "./types.js";
import "./updateCard.css";

/** What the card measures to keep clear of: the instant-session button and the status bar. */
const FAB_SELECTOR = ".instant-fab-root:not([hidden])";
const BAR_SELECTOR = ".statusbar";

/**
 * The bottom-right card for an update: a .deb's new version (Download),
 * a download the user started (progress), a downloaded one (Restart to
 * update), or a failure on the way (Retry). Later, or Escape on the card,
 * hides it for that version on this device; the sidebar pill, the palette
 * and Settings › Updates stay as the quiet way back. Desktop only: it
 * renders nothing without an updater.
 */
export function UpdateCard({
  host,
  view,
  live,
  onOpenSettings,
}: {
  host: UpdatesHost;
  view: UpdateView | null;
  /** Terminals and agents running now; the ready step says they outlive the restart. */
  live: { terminals: number; agents: number };
  /** Opens Settings › Updates (release notes, channel, the full status). */
  onOpenSettings: () => void;
}) {
  const [later, setLater] = useState(loadLater);
  /** Download on a .deb opened the release page: out of the way for this run, not remembered. */
  const [opened, setOpened] = useState<string | null>(null);
  const [engaged, setEngaged] = useState(false);
  const [track, setTrack] = useState({ version: "", inFlight: false });
  const s = view?.status;

  useEffect(() => {
    if (!s) return;
    if (s.state === "available" || s.state === "downloading" || s.state === "ready" || s.state === "stalled") {
      const version = s.version || track.version;
      if (!track.inFlight || version !== track.version) setTrack({ version, inFlight: true });
    } else if (s.state === "none" || s.state === "idle" || s.state === "unsupported") {
      if (track.inFlight) setTrack((t) => ({ ...t, inFlight: false }));
      if (engaged) setEngaged(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s]);

  const step = s ? cardStep(s, { version: track.version, inFlight: track.inFlight || engaged, engaged }) : null;
  const hidden = !step || later === step.version || opened === step.version;
  const ref = useRef<HTMLElement>(null);
  useOverlay(ref, !hidden);
  const place = useCardPlacement(ref, !hidden);
  if (hidden || !step) return null;

  const putOff = () => {
    saveLater(step.version);
    setLater(step.version);
    setEngaged(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    putOff();
  };

  return (
    <section
      ref={ref}
      className={`update-card ${step.step}`}
      aria-label="Aven update"
      style={{ right: place.right, bottom: place.bottom, width: place.width }}
      onKeyDown={onKeyDown}
    >
      <span className="update-card-icon" aria-hidden>
        <Icon icon={step.step === "error" ? TriangleAlert : CircleArrowUp} size={ICON.md} />
      </span>
      <div className="update-card-text" role="status" aria-live="polite">
        <Body step={step} live={live} onOpenSettings={onOpenSettings} />
      </div>
      <div className="update-card-actions">
        <button type="button" className="btn ghost" onClick={putOff}>
          Later
        </button>
        <Primary
          step={step}
          onRun={() => {
            if (step.step === "error") {
              setEngaged(true);
              host.send({ op: "check" });
            } else if (step.step === "ready") {
              host.send({ op: "install" });
            } else if (step.step === "available") {
              host.send({ op: "install" });
              if (step.manual) setOpened(step.version);
              else setEngaged(true);
            }
          }}
        />
      </div>
    </section>
  );
}

function Body({ step, live, onOpenSettings }: { step: CardStep; live: { terminals: number; agents: number }; onOpenSettings: () => void }) {
  switch (step.step) {
    case "available": {
      const line = noteLine(step.notes);
      return (
        <>
          <p className="update-card-title">Aven {step.version} is available</p>
          {line ? (
            <p className="update-card-line">{line}</p>
          ) : (
            <p className="update-card-line">
              <button type="button" className="link-btn" onClick={onOpenSettings}>
                What’s new
              </button>
            </p>
          )}
        </>
      );
    }
    case "downloading":
      return (
        <>
          <p className="update-card-title">Downloading Aven {step.version}</p>
          <div className="update-card-progress">
            <div
              className="update-card-bar"
              role="progressbar"
              aria-label={`Downloading Aven ${step.version}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={step.percent}
            >
              <span style={{ width: `${step.percent}%` }} />
            </div>
            <span className="update-card-percent">{step.percent}%</span>
          </div>
        </>
      );
    case "ready": {
      const running = [live.terminals ? count(live.terminals, "terminal") : "", live.agents ? count(live.agents, "agent") : ""].filter(Boolean).join(" and ");
      return (
        <>
          <p className="update-card-title">Aven {step.version} is ready</p>
          {running ? (
            <p className="update-card-line">
              {running} keep running; Aven reconnects to them after the restart.
            </p>
          ) : null}
        </>
      );
    }
    case "error":
      return (
        <>
          <p className="update-card-title">
            {step.stalled
              ? `Download of Aven ${step.version} stalled`
              : step.version
                ? `Update to Aven ${step.version} failed`
                : "The update failed"}
          </p>
          <p className="update-card-line update-card-error" title={step.message}>
            {step.message}
          </p>
          <p className="update-card-line">
            <button type="button" className="link-btn" onClick={onOpenSettings}>
              Settings › Updates
            </button>
          </p>
        </>
      );
  }
}

function Primary({ step, onRun }: { step: CardStep; onRun: () => void }) {
  if (step.step === "downloading") return null;
  const label = step.step === "ready" ? "Restart to update" : step.step === "error" ? "Retry" : step.manual ? "Download" : "Update";
  return (
    <button type="button" className="btn primary" onClick={onRun}>
      {label}
    </button>
  );
}

const boxOf = (r: DOMRect): Box => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });

/**
 * Keeps the card clear of the status bar and the instant-session button as
 * they move (window resize, the button dragged to another corner, the bar
 * turned off): a measure on resize and a cheap poll while the card shows.
 */
function useCardPlacement(ref: React.RefObject<HTMLElement | null>, active: boolean) {
  const measure = () => {
    const win = { width: window.innerWidth || 1280, height: window.innerHeight || 800 };
    const bar = document.querySelector<HTMLElement>(BAR_SELECTOR)?.getBoundingClientRect();
    const floor = bar && bar.height > 0 ? bar.top : win.height;
    const fab = document.querySelector<HTMLElement>(FAB_SELECTOR)?.getBoundingClientRect();
    const own = ref.current?.getBoundingClientRect();
    return cardPlacement(win, floor, { width: own?.width ?? 320, height: own?.height ?? 120 }, fab && fab.width > 0 ? boxOf(fab) : null);
  };
  const [place, setPlace] = useState(measure);
  useLayoutEffect(() => {
    if (!active) return;
    const check = () => {
      const next = measure();
      setPlace((p) => (p.right === next.right && p.bottom === next.bottom && p.width === next.width ? p : next));
    };
    check();
    const timer = setInterval(check, 700);
    window.addEventListener("resize", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("resize", check);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  return place;
}
