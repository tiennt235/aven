import { useEffect, useState } from "react";
import type { DaemonHost, DaemonNotice, UpdatesHost, UpdateView } from "./types.js";

/** The shell's update view, null until it answers (or with no updater). */
export function useUpdates(host: UpdatesHost | undefined): UpdateView | null {
  const [view, setView] = useState<UpdateView | null>(null);
  useEffect(() => {
    if (!host) return;
    const off = host.onView(setView);
    host.request();
    return off;
  }, [host]);
  return view;
}

export function useDaemonNotice(host: DaemonHost | undefined): DaemonNotice {
  const [notice, setNotice] = useState<DaemonNotice>({ state: "none" });
  useEffect(() => {
    if (!host) return;
    const off = host.onNotice(setNotice);
    host.request();
    return off;
  }, [host]);
  return notice;
}

/**
 * Settings → Updates: a newer release whose files are not attached yet.
 * Not an error; the shell checks again in 10 minutes (with automatic checks on).
 */
export function pendingText(v: UpdateView): string | null {
  const s = v.status;
  if (s.state !== "none" || !s.pending) return null;
  const name = `Aven ${s.pending.replace(/^v/, "")} is still being published`;
  return v.auto ? `${name}; checking again in 10 minutes.` : `${name}. Check again in a few minutes.`;
}

/**
 * A byte count in decimal units, as macOS Finder counts them: "840 KB",
 * "9.4 MB", "155 MB" (one decimal under 10 MB), "1.2 GB".
 */
export function formatBytes(n: number): string {
  const b = Number.isFinite(n) && n > 0 ? n : 0;
  if (b < 1e3) return `${Math.round(b)} B`;
  if (b < 1e6) return `${Math.round(b / 1e3)} KB`;
  if (b < 1e9) return b < 1e7 ? `${(Math.floor(b / 1e5) / 10).toFixed(1)} MB` : `${Math.floor(b / 1e6)} MB`;
  return `${(Math.floor(b / 1e8) / 10).toFixed(1)} GB`;
}

/**
 * How far a download got: "12 of 155 MB" (the unit once when both share
 * it), "840 KB of 155 MB", or "12 MB" with no total known. Rounds down, so
 * it never reads as done before it is.
 */
export function bytesProgress(transferred: number, total: number): string {
  if (!(total > 0)) return formatBytes(transferred);
  const a = formatBytes(Math.min(transferred, total));
  const b = formatBytes(total);
  const unit = (x: string) => x.split(" ")[1];
  return unit(a) === unit(b) ? `${a.split(" ")[0]} of ${b}` : `${a} of ${b}`;
}

/** One line for the status: Settings → Updates and the palette hint. */
export function updateStatusText(v: UpdateView, now = Date.now()): string {
  const s = v.status;
  switch (s.state) {
    case "idle":
      return v.auto ? "Aven checks for updates shortly after launch, then every 4 hours." : "Automatic checks are off.";
    case "checking":
      return "Checking for updates…";
    case "available":
      return s.manual ? `Aven ${s.version} is available. Install it from the release page.` : `Aven ${s.version} is available; downloading.`;
    case "downloading": {
      const name = s.version ? `Aven ${s.version}` : "the update";
      if (!s.transferred && !s.total) return `Downloading ${name} · ${s.percent}%`;
      // A differential download fetches only the changed blocks: its total is theirs, not the file's.
      return `Downloading ${name} · ${bytesProgress(s.transferred, s.total)}${s.partial ? " (changed parts only)" : ""}`;
    }
    case "stalled":
      return `The download of Aven ${s.version} stalled${s.transferred || s.total ? ` at ${bytesProgress(s.transferred, s.total)}` : ""}. ${s.message} Retry starts it again.`;
    case "ready":
      return `Aven ${s.version} is ready. Restart to update.`;
    case "none":
      return `Aven ${v.currentVersion} is up to date${v.lastChecked !== null ? ` (checked ${ago(v.lastChecked, now)})` : ""}.`;
    case "error":
      return s.version ? `Downloading Aven ${s.version} failed: ${s.message}` : `Update check failed: ${s.message}`;
    case "unsupported":
      return s.message;
  }
}

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Plural for what a restart stops: "1 terminal", "2 agents". */
export function count(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? "" : "s"}`;
}

/** The quiet toast after the background service was updated in place. */
export function upgradeToast(n: Extract<DaemonNotice, { state: "upgraded" }>): { text: string; bad?: boolean } {
  if (!n.kept) {
    return {
      text: `Background service updated to ${n.version}, but it restarted: terminals and agents that were running stopped. You can resume agents from Home.`,
      bad: true,
    };
  }
  const base = `Background service updated to ${n.version}; your terminals and agents kept running.`;
  return { text: n.lost.length ? `${base} Not kept: ${n.lost.join("; ")}.` : base };
}
