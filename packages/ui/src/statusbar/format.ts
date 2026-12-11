import type { MachineStats, UsageSnapshot, UsageWindow } from "@aven/protocol";

/** Thresholds (DESIGN.md, Status bar): warn at 85%, danger at 95%. */
export const WARN_AT = 85;
export const DANGER_AT = 95;

export type Level = "ok" | "warn" | "danger";

export function level(percent: number): Level {
  if (percent >= DANGER_AT) return "danger";
  if (percent >= WARN_AT) return "warn";
  return "ok";
}

/** The word a threshold adds to text and accessible names, so it never rests on color. */
export function levelWord(l: Level): string {
  return l === "danger" ? "critical" : l === "warn" ? "high" : "";
}

export function percent(used: bigint | number, total: bigint | number): number {
  const t = Number(total);
  return t > 0 ? (Number(used) / t) * 100 : 0;
}

/** Whole percent, as the bar shows it. */
export function pct(p: number): string {
  return `${Math.round(p)}%`;
}

const GB = 1024 ** 3;

/** "6.1" with one decimal under 100 GB, whole numbers above. */
export function gb(bytes: bigint | number): string {
  const v = Number(bytes) / GB;
  return v >= 100 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, "");
}

/** Bytes per second in MB/s with one decimal ("0.3"), KB/s under 0.1 MB/s ("40 KB/s"). */
export function rate(bytesPerSec: number): string {
  const mb = bytesPerSec / 1024 ** 2;
  if (mb >= 0.1) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB/s`;
  return `${Math.round(bytesPerSec / 1024)} KB/s`;
}

/** Bar form of two rates with one unit: "↓1.2 ↑0.3 MB/s", or "↓13 ↑7 KB/s" while both are under 0.1 MB/s. */
export function ratePair(rx: number, tx: number): string {
  const mb = (n: number) => n / 1024 ** 2;
  if (Math.max(mb(rx), mb(tx)) >= 0.1) {
    const f = (n: number) => (mb(n) >= 100 ? String(Math.round(mb(n))) : mb(n).toFixed(1));
    return `↓${f(rx)} ↑${f(tx)} MB/s`;
  }
  return `↓${Math.round(rx / 1024)} ↑${Math.round(tx / 1024)} KB/s`;
}

/** Stats the bar shows for one machine, with thresholds applied. */
export interface StatsView {
  cpu: number | null;
  mem: { used: bigint; total: bigint; percent: number } | null;
  /** The home filesystem (first disk). */
  disk: { percent: number; path: string } | null;
  net: { rx: number; tx: number } | null;
}

export function statsView(s: MachineStats): StatsView {
  const off = new Set(s.unavailable);
  const home = s.disks[0];
  return {
    cpu: off.has("cpu") ? null : s.cpuPercent,
    mem: off.has("memory") || s.memTotalBytes === 0n ? null : { used: s.memUsedBytes, total: s.memTotalBytes, percent: percent(s.memUsedBytes, s.memTotalBytes) },
    disk: home ? { percent: percent(home.usedBytes, home.totalBytes), path: home.path } : null,
    net: off.has("net") ? null : { rx: s.netRxBytesPerSec, tx: s.netTxBytesPerSec },
  };
}

/** "5h", "7d", "7d Opus" for a window. */
export function windowLabel(w: UsageWindow): string {
  const base = w.id.startsWith("five_hour")
    ? "5h"
    : w.id.startsWith("seven_day")
      ? "7d"
      : w.windowMinutes >= 1440 && w.windowMinutes % 1440 === 0
        ? `${w.windowMinutes / 1440}d`
        : w.windowMinutes >= 60 && w.windowMinutes % 60 === 0
          ? `${w.windowMinutes / 60}h`
          : w.windowMinutes > 0
            ? `${w.windowMinutes}m`
            : w.id;
  const rest = w.id.replace(/^(five_hour|seven_day)_?/, "");
  return rest && rest !== w.id ? `${base} ${rest.charAt(0).toUpperCase()}${rest.slice(1)}` : base;
}

/** The windows the bar shows: the 5-hour and the weekly one (others go to the popover). */
export function mainWindows(s: UsageSnapshot): UsageWindow[] {
  const five = s.windows.find((w) => w.id === "five_hour") ?? s.windows.find((w) => w.windowMinutes === 300);
  const week = s.windows.find((w) => w.id === "seven_day") ?? s.windows.find((w) => w.windowMinutes === 10080);
  const main = [five, week].filter((w): w is UsageWindow => Boolean(w));
  return main.length > 0 ? main : s.windows.slice(0, 2);
}

/**
 * A window's number no longer holds: its reset time passed, or it was
 * seen longer ago than the window lasts.
 */
export function windowStale(w: UsageWindow, observedAtMs: number, now: number): boolean {
  const resets = Number(w.resetsAtUnixMs);
  if (resets > 0 && now >= resets) return true;
  return w.windowMinutes > 0 && now - observedAtMs > w.windowMinutes * 60_000;
}

/** Numbers older than this are dimmed in the bar ("stale"), with their age in the tooltip. */
export const STALE_AFTER_MS = 10 * 60_000;

/** The snapshot's numbers were seen more than STALE_AFTER_MS ago (live numbers are refreshed every minute). */
export function aged(observedAtMs: number, now: number): boolean {
  return observedAtMs > 0 && now - observedAtMs > STALE_AFTER_MS;
}

/** Whom live usage asks, per CLI. */
export const LIVE_VENDORS: Record<string, string> = { "claude-code": "Anthropic", codex: "OpenAI" };

/** Where a snapshot's numbers come from, in words: "Live from Anthropic", "Reported by Claude Code in sessions Aven started". */
export function sourceText(s: UsageSnapshot): string {
  if (s.source === "live") return `Live from ${LIVE_VENDORS[s.cli] ?? "the vendor"}`;
  if (s.source === "codex-session") return "Read from Codex session files";
  if (s.source === "statusline") return "Reported by Claude Code in sessions Aven started";
  return "Reported by the CLI";
}

/** "updated just now" for live numbers, "as of 37 min ago" for reported ones. */
export function ageText(s: UsageSnapshot, now: number): string {
  const at = Number(s.observedAtUnixMs);
  return `${s.source === "live" ? "updated" : "as of"} ${ago(at, now)}`;
}

export const CLI_NAMES: Record<string, string> = { "claude-code": "Claude", codex: "Codex" };
export const CLI_FULL_NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

/** "3 min ago", "2 h ago", "just now". */
export function ago(ms: number, now: number): string {
  return `${span(now - ms)} ago`.replace(/^now ago$/, "just now");
}

/** "in 2 h 10 min", "in 3 d 4 h". */
export function inTime(ms: number, now: number): string {
  const d = ms - now;
  return d <= 0 ? "now" : `in ${span(d)}`;
}

function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return "now";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const days = Math.floor(h / 24);
  return h % 24 ? `${days} d ${h % 24} h` : `${days} d`;
}

/** Local clock time; with the weekday when it is not today. */
export function localTime(ms: number, now: number): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return new Date(now).toDateString() === d.toDateString() ? time : `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
}

/** "resets in 2 h (14:00)", or "" when unknown. */
export function resets(w: UsageWindow, now: number): string {
  const r = Number(w.resetsAtUnixMs);
  if (!r) return "";
  return r <= now ? `reset ${localTime(r, now)}` : `resets ${inTime(r, now)} (${localTime(r, now)})`;
}

/** The limit status of `claude -p` runs in words. */
export function limitStatusText(s: UsageSnapshot): string {
  if (!s.limitStatus) return "";
  const what = s.limitType ? ` (${s.limitType.replace(/_/g, " ")})` : "";
  const word = s.limitStatus === "allowed" ? "within limits" : s.limitStatus === "allowed_warning" ? "near the limit" : s.limitStatus === "rejected" ? "limit reached" : s.limitStatus;
  return `${word}${what}`;
}
