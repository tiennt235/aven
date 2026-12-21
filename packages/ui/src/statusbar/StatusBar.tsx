import { requestInstant } from "../instant/request.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Cpu, Gauge, MemoryStick, OctagonAlert, RotateCw, TriangleAlert } from "lucide-react";
import type { AvenClient, UsageWindow } from "@aven/protocol";
import { ICON, Icon } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { useOverlay } from "../overlay.js";
import { useTooltip } from "../primitives/Tooltip.js";
import { useSettings } from "../settings.js";
import { HOST, type Fleet, type MachineEntry } from "../fleet.js";
import {
  CLI_FULL_NAMES,
  CLI_NAMES,
  LIVE_VENDORS,
  ageText,
  aged,
  ago,
  gb,
  level,
  levelWord,
  limitStatusText,
  mainWindows,
  pct,
  percent,
  rate,
  ratePair,
  resets,
  sourceText,
  statsView,
  windowLabel,
  windowStale,
  type Level,
} from "./format.js";
import { latestPerCli, usageAccounts, useMachineAlerts, useMachineStats, useNow, useUsage, type MachineAlert, type StatsState, type UsageEntry } from "./hooks.js";
import "./statusbar.css";
import { KindIcon } from "../kinds/kindIcons.js";

/** Claude Code usage comes only from the avend statusline in sessions Aven started (no credentials, no API calls). */
export const USAGE_HINT = "Shows after a Claude Code reply in a session started from Aven. Sessions started in other apps or terminals don't report here.";
export const CODEX_USAGE_HINT = "Shows after a Codex session runs on this machine.";
/** The usage panel's hint while live usage is off for a CLI. */
export const liveOffHint = (cli: string) =>
  cli === "codex"
    ? "Only Codex sessions on machines Aven connects to count here. Live usage asks OpenAI for your current limits instead."
    : `Work outside Aven doesn't show here. Live usage asks ${LIVE_VENDORS[cli] ?? "the vendor"} for your current limits instead.`;

/**
 * The 24px bar at the bottom of the main window (DESIGN.md, Status bar):
 * Claude Code and Codex usage on the left, the selected machine's stats on
 * the right. Each side opens a popover with the details. Hidden when both
 * are turned off in Settings › Status bar.
 */
export function StatusBar({
  fleet,
  entries,
  machine,
  machineLabel,
  narrow,
  onOpenSettings,
}: {
  fleet: Fleet;
  entries: readonly MachineEntry[];
  /** The selected machine ("" is the host). */
  machine: string;
  machineLabel: (id: string) => string;
  /** Phone width: icons and the most important number only. */
  narrow: boolean;
  /** Opens Settings › Status bar, where live usage is turned on. */
  onOpenSettings?: () => void;
}) {
  const settings = useSettings();
  const now = useNow();
  // A machine that has not connected yet has no entry: no stats, not the host's under its name.
  const entry = entries.find((e) => e.id === machine) ?? (machine === HOST ? entries[0] : undefined);
  const client = entry?.state.client ?? null;
  const stats = useMachineStats(client, settings.statusBarStats);
  const { usage, refresh } = useUsage(fleet, entries, settings.statusBarUsage);
  const alerts = useMachineAlerts(entries, entry?.id ?? machine, settings.statusBarStats);
  if (!settings.statusBarStats && !settings.statusBarUsage) return null;

  const label = machine === HOST ? "" : machineLabel(machine);
  return (
    <footer className={`statusbar ${narrow ? "narrow" : ""}`} aria-label="Status bar" data-fab-avoid="">
      {settings.statusBarUsage ? (
        <UsageSection usage={usage} now={now} narrow={narrow} machine={machine} machineLabel={machineLabel} refresh={refresh} onOpenSettings={onOpenSettings} />
      ) : (
        <span />
      )}
      {settings.statusBarStats && client ? (
        <StatsSection state={stats} label={label} narrow={narrow} entries={entries} machine={machine} machineLabel={machineLabel} alerts={alerts} />
      ) : null}
    </footer>
  );
}

// --- one clickable section with a tooltip and a popover above it ---

function Section({
  label,
  tooltip,
  children,
  panel,
  align,
  className = "",
}: {
  /** The popover's accessible name. */
  label: string;
  tooltip: string;
  children: ReactNode;
  /** The popover's content; close() shuts it (a button that moves focus elsewhere). */
  panel: (close: () => void) => ReactNode;
  align: "start" | "end";
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const { anchorProps, tooltip: tip } = useTooltip<HTMLButtonElement>(open ? "" : tooltip);
  useOverlay(pop, open);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => root.current?.contains(e.target as Node) || setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      setOpen(false);
      anchorProps.ref.current?.focus();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open, anchorProps.ref]);
  return (
    <div className={`sb-section ${className}`.trim()} ref={root}>
      <button type="button" className="sb-button" aria-expanded={open} aria-haspopup="dialog" {...anchorProps} onClick={() => setOpen(!open)}>
        {children}
      </button>
      {tip}
      {open ? (
        <div ref={pop} className={`popover sb-popover ${align}`} role="dialog" aria-label={label}>
          {panel(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  );
}

/** A value with its threshold mark: a shape and a word, never color alone. */
function Value({ p, aged: old = false, children }: { p: number; aged?: boolean; children: ReactNode }) {
  const l = level(p);
  return (
    <span className={`sb-value${l === "ok" ? "" : ` ${l}`}${old ? " aged" : ""}`}>
      {l !== "ok" ? <ThresholdMark level={l} /> : null}
      {children}
    </span>
  );
}

function ThresholdMark({ level: l }: { level: Level }) {
  return (
    <>
      <Icon icon={l === "danger" ? OctagonAlert : TriangleAlert} size={12} />
      <span className="visually-hidden">{levelWord(l)} </span>
    </>
  );
}

function withLevel(text: string, p: number): string {
  const w = levelWord(level(p));
  return w ? `${text} (${w})` : text;
}

// --- machine stats ---

function StatsSection({
  state,
  label,
  narrow,
  entries,
  machine,
  machineLabel,
  alerts,
}: {
  state: StatsState;
  label: string;
  narrow: boolean;
  entries: readonly MachineEntry[];
  machine: string;
  machineLabel: (id: string) => string;
  /** Other connected machines that are high or critical. */
  alerts: readonly MachineAlert[];
}) {
  const panel = () => <StatsPanel entries={entries} current={machine} currentState={state} machineLabel={machineLabel} />;
  const alert = alerts[0];
  // Another machine high or critical: its mark and name after the values (the mark alone on phones), the rest in
  // the tooltip and the popover.
  const alertMark = alert ? (
    <span key="alert" className={`sb-value ${alert.level} sb-alert`}>
      <ThresholdMark level={alert.level} />
      {narrow ? <span className="visually-hidden">{machineLabel(alert.machine)}</span> : <span className="sb-alert-name">{machineLabel(alert.machine)}</span>}
      {alerts.length > 1 ? <span className="sb-muted">+{alerts.length - 1}</span> : null}
    </span>
  ) : null;
  const alertTip = alerts.map((a) => `${machineLabel(a.machine)}: ${a.what.join(", ")}.`).join(" ");
  if (state.kind !== "ok") {
    const text = state.kind === "unsupported" ? "Stats need a newer avend" : "Stats…";
    return (
      <Section
        label="Machine stats"
        tooltip={(state.kind === "unsupported" ? `${label || "This machine"}'s daemon is older than this app and does not report stats.` : `${label ? `${label}. ` : ""}Reading machine stats.`) + (alertTip ? ` ${alertTip}` : "")}
        panel={panel}
        align="end"
      >
        {label ? <span className="sb-machine">{label}</span> : null}
        {join([<span key="text" className="sb-muted">{text}</span>, ...(alertMark ? [alertMark] : [])])}
      </Section>
    );
  }
  const v = statsView(state.stats);
  const parts: ReactNode[] = [];
  const tips: string[] = [];
  if (v.cpu !== null) {
    parts.push(
      <Value key="cpu" p={v.cpu}>
        {narrow ? <Icon icon={Cpu} size={12} /> : "CPU "}
        <span className="sb-num">{pct(v.cpu)}</span>
      </Value>,
    );
    tips.push(withLevel(`CPU ${pct(v.cpu)} of ${state.stats.cpuCount} cores`, v.cpu) + (state.stats.loadAverage.length ? `, load ${state.stats.loadAverage.map((n) => n.toFixed(2)).join(" ")}` : ""));
  }
  if (v.mem) {
    parts.push(
      <Value key="mem" p={v.mem.percent}>
        {narrow ? (
          <>
            <Icon icon={MemoryStick} size={12} />
            <span className="sb-num">{pct(v.mem.percent)}</span>
          </>
        ) : (
          <>
            Mem <span className="sb-num">{gb(v.mem.used)}/{gb(v.mem.total)} GB</span>
          </>
        )}
      </Value>,
    );
    tips.push(withLevel(`Memory ${gb(v.mem.used)} of ${gb(v.mem.total)} GB (${pct(v.mem.percent)})`, v.mem.percent));
  }
  if (v.disk && !narrow) {
    parts.push(
      <Value key="disk" p={v.disk.percent}>
        Disk <span className="sb-num">{pct(v.disk.percent)}</span>
      </Value>,
    );
  }
  if (v.disk) tips.push(withLevel(`Disk ${pct(v.disk.percent)} used at ${v.disk.path}`, v.disk.percent));
  if (v.net && !narrow) {
    parts.push(
      <span key="net" className="sb-value sb-num">
        {ratePair(v.net.rx, v.net.tx)}
      </span>,
    );
  }
  if (v.net) tips.push(`Network ${rate(v.net.rx)} in, ${rate(v.net.tx)} out`);
  return (
    <Section label="Machine stats" tooltip={`${label ? `${label}. ` : ""}${tips.join(". ")}.${alertTip ? ` ${alertTip}` : ""}`} panel={panel} align="end">
      {label ? <span className="sb-machine">{label}</span> : null}
      {join(alertMark && !narrow ? [...parts, alertMark] : parts)}
      {narrow ? alertMark : null}
    </Section>
  );
}

/** Parts with a middle dot between them. */
function join(parts: ReactNode[]): ReactNode[] {
  return parts.flatMap((p, i) =>
    i === 0
      ? [p]
      : [
          <span key={`sep${i}`} className="sb-sep" aria-hidden="true">
            ·
          </span>,
          p,
        ],
  );
}

/** Every connected machine's stats; the others are watched only while this is open. */
function StatsPanel({
  entries,
  current,
  currentState,
  machineLabel,
}: {
  entries: readonly MachineEntry[];
  current: string;
  currentState: StatsState;
  machineLabel: (id: string) => string;
}) {
  // Disconnected machines keep a store without a client.
  const connected = entries.filter((e) => e.state.client);
  return (
    <div className="sb-panel">
      <h2 className="sb-panel-title">Machines</h2>
      {connected.map((e) => (
        <MachineStatsRow key={e.id} name={machineLabel(e.id)} client={e.state.client} state={e.id === current ? currentState : undefined} />
      ))}
    </div>
  );
}

function MachineStatsRow({ name, client, state: given }: { name: string; client: AvenClient | null; state: StatsState | undefined }) {
  const own = useMachineStats(given ? null : client);
  const state = given ?? own;
  return (
    <section className="sb-machine-stats" aria-label={name}>
      <h3>{name}</h3>
      {state.kind === "waiting" ? (
        <p className="quiet">Reading…</p>
      ) : state.kind === "unsupported" ? (
        <p className="quiet">This machine's daemon does not report stats; update it from Machines.</p>
      ) : (
        <StatsFacts state={state} />
      )}
    </section>
  );
}

function StatsFacts({ state }: { state: Extract<StatsState, { kind: "ok" }> }) {
  const s = state.stats;
  const v = statsView(s);
  const off = new Set(s.unavailable);
  return (
    <dl className="sb-facts">
      <dt>CPU</dt>
      <dd>
        {v.cpu === null ? "unavailable" : <Value p={v.cpu}>{withLevel(`${pct(v.cpu)} of ${s.cpuCount} cores`, v.cpu)}</Value>}
        {s.loadAverage.length ? <span className="sb-muted"> · load {s.loadAverage.map((n) => n.toFixed(2)).join(" ")}</span> : null}
      </dd>
      <dt>Memory</dt>
      <dd>{v.mem ? <Value p={v.mem.percent}>{withLevel(`${gb(v.mem.used)} of ${gb(v.mem.total)} GB (${pct(v.mem.percent)})`, v.mem.percent)}</Value> : "unavailable"}</dd>
      <dt>Swap</dt>
      <dd>{off.has("swap") ? "unavailable" : s.swapTotalBytes === 0n ? "none" : `${gb(s.swapUsedBytes)} of ${gb(s.swapTotalBytes)} GB`}</dd>
      {s.disks.map((d) => {
        const p = percent(d.usedBytes, d.totalBytes);
        return (
          <DiskFact key={d.path} path={d.path}>
            <Value p={p}>{withLevel(`${pct(p)} · ${gb(d.usedBytes)} of ${gb(d.totalBytes)} GB`, p)}</Value>
          </DiskFact>
        );
      })}
      <dt>Network</dt>
      <dd>{v.net ? `↓ ${rate(v.net.rx)} · ↑ ${rate(v.net.tx)}` : "unavailable"}</dd>
    </dl>
  );
}

function DiskFact({ path, children }: { path: string; children: ReactNode }) {
  return (
    <>
      <dt>Disk</dt>
      <dd>
        {children}
        <span className="sb-path mono" title={path}>
          {path}
        </span>
      </dd>
    </>
  );
}

// --- subscription usage ---

function UsageSection({
  usage,
  now,
  narrow,
  machine,
  machineLabel,
  refresh,
  onOpenSettings,
}: {
  usage: UsageEntry[];
  now: number;
  narrow: boolean;
  machine: string;
  machineLabel: (id: string) => string;
  refresh: () => Promise<void>;
  onOpenSettings?: () => void;
}) {
  // A CLI whose every window has reset since it was seen has no number that holds: it leaves the bar (Claude Code
  // goes back to its dash). The daemon also drops such windows, and usage of CLIs not installed on the machine.
  const latest = latestPerCli(usage).filter((e) => e.snapshot.windows.some((w) => !windowStale(w, Number(e.snapshot.observedAtUnixMs), now)));
  const panel = (close: () => void) => (
    <UsagePanel
      usage={usage}
      now={now}
      machineLabel={machineLabel}
      onClose={close}
      refresh={refresh}
      onOpenSettings={
        onOpenSettings &&
        (() => {
          close();
          onOpenSettings();
        })
      }
    />
  );
  const hasClaude = latest.some((e) => e.snapshot.cli === "claude-code");
  return (
    <div className="sb-usage-group">
      {/* Nothing from Claude Code yet: a quiet dash, not a blank, with where it comes from. */}
      {hasClaude ? null : (
        <Section label="Claude Code usage" tooltip={USAGE_HINT} panel={panel} align="start" className="sb-usage">
          <Icon icon={Gauge} size={12} />
          <span className="sb-label">{CLI_NAMES["claude-code"] ?? "Claude"}</span>
          <span className="sb-muted" aria-hidden>
            —
          </span>
          <span className="visually-hidden"> nothing reported yet</span>
        </Section>
      )}
      {latest.map((e) => (
        <Section
          key={e.snapshot.cli}
          label={`${CLI_FULL_NAMES[e.snapshot.cli] ?? e.snapshot.cli} usage`}
          tooltip={usageTooltip(e, now, machine, machineLabel)}
          panel={panel}
          align="start"
          className="sb-usage"
        >
          <CliUsage entry={e} now={now} narrow={narrow} />
        </Section>
      ))}
    </div>
  );
}

function CliUsage({ entry, now, narrow }: { entry: UsageEntry; now: number; narrow: boolean }) {
  const s = entry.snapshot;
  const observed = Number(s.observedAtUnixMs);
  const windows = mainWindows(s);
  const name = CLI_NAMES[s.cli] ?? s.cli;
  // Seen over 10 minutes ago: the numbers dim, and the age is in the name and the tooltip.
  const old = aged(observed, now);
  const age = old ? <span className="visually-hidden"> as of {ago(observed, now)}</span> : null;
  if (narrow) {
    // Phones: one window, the fullest that still holds, with its bar.
    const fresh = windows.filter((w) => !windowStale(w, observed, now));
    const top = (fresh.length ? fresh : windows).reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a));
    return (
      <>
        <KindIcon kind={s.cli} size={12} />
        <span className="sb-label">{name}</span>
        <WindowValue w={top} stale={fresh.length === 0} aged={old} bar />
        {age}
      </>
    );
  }
  // Wide: each window (5h, 7d) with its label, percentage and a small bar.
  return (
    <>
      <KindIcon kind={s.cli} size={12} />
      <span className="sb-label">{name}</span>
      {join(windows.map((w) => <WindowValue key={w.id} w={w} label bar stale={windowStale(w, observed, now)} aged={old} />))}
      {age}
      {s.limitStatus === "rejected" ? <span className="sb-value danger"><ThresholdMark level="danger" />limit reached</span> : null}
    </>
  );
}

/**
 * A usage window's percentage, with its threshold mark; bar adds a small meter after it (decorative: the
 * percentage is the value, the mark and the word say the level). aged (seen over 10 minutes ago) dims it; out of
 * date (stale) says so too.
 */
function WindowValue({
  w,
  label = false,
  stale,
  aged: old = false,
  bar = false,
  large = false,
}: {
  w: UsageWindow;
  label?: boolean;
  stale: boolean;
  aged?: boolean;
  bar?: boolean;
  large?: boolean;
}) {
  const inner = (
    <>
      {label ? `${windowLabel(w)} ` : null}
      <span className="sb-num">{pct(w.usedPercent)}</span>
      {bar ? <UsageBar p={w.usedPercent} large={large} /> : null}
    </>
  );
  if (stale) {
    return (
      <span className="sb-value stale">
        {inner}
        <span className="visually-hidden"> (out of date)</span>
      </span>
    );
  }
  return (
    <Value p={w.usedPercent} aged={old}>
      {inner}
    </Value>
  );
}

/** The meter: a track and a fill to the percentage, in the value's colour (warning and danger at the thresholds). */
function UsageBar({ p, large }: { p: number; large: boolean }) {
  return (
    <span className={`sb-bar ${large ? "large" : ""}`} aria-hidden>
      <span className="sb-bar-fill" style={{ width: `${Math.max(0, Math.min(100, p))}%` }} />
    </span>
  );
}

function windowText(w: UsageWindow, observed: number, now: number): string {
  const stale = windowStale(w, observed, now);
  const r = resets(w, now);
  return `${windowLabel(w)}: ${withLevel(`${pct(w.usedPercent)} used`, stale ? 0 : w.usedPercent)}${r ? `, ${r}` : ""}${stale ? " (out of date)" : ""}`;
}

function usageTooltip(e: UsageEntry, now: number, current: string, machineLabel: (id: string) => string): string {
  const s = e.snapshot;
  const observed = Number(s.observedAtUnixMs);
  const parts = [CLI_FULL_NAMES[s.cli] ?? s.cli, ...s.windows.map((w) => windowText(w, observed, now))];
  const old = aged(observed, now);
  // Live and current: where it is from. Otherwise its age, and the machine when it is old or not the selected one.
  if (s.source === "live" && !old) parts.push(`${sourceText(s)}, ${ageText(s, now)}`);
  else parts.push(`As of ${ago(observed, now)}${old || e.machine !== current ? `, from ${machineLabel(e.machine)}` : ""}`);
  if (s.liveError) parts.push(`Live usage unavailable: ${s.liveError}`);
  return `${parts.join(". ")}.`;
}

function UsagePanel({
  usage,
  now,
  machineLabel,
  onClose,
  refresh,
  onOpenSettings,
}: {
  usage: UsageEntry[];
  now: number;
  machineLabel: (id: string) => string;
  onClose: () => void;
  refresh: () => Promise<void>;
  onOpenSettings?: () => void;
}) {
  const clis = ["claude-code", "codex"];
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const onRefresh = () => {
    setBusy(true);
    void refresh().finally(() => mounted.current && setBusy(false));
  };
  return (
    <div className="sb-panel">
      <div className="sb-panel-head">
        <h2 className="sb-panel-title">Subscription usage</h2>
        <IconButton icon={RotateCw} iconSize={ICON.sm} label={busy ? "Refreshing…" : "Refresh usage"} busy={busy} onClick={onRefresh} />
      </div>
      {clis.map((cli) => {
        const accounts = usageAccounts(usage, cli).filter((a) => a.entry.snapshot.windows.length > 0 || a.entry.snapshot.liveError);
        const liveOn = usage.some((u) => u.snapshot.cli === cli && u.snapshot.liveEnabled);
        const hint = liveOn ? null : (
          <div className="sb-live-hint">
            <p className="quiet">{liveOffHint(cli)}</p>
            {onOpenSettings ? (
              <button type="button" className="btn small-btn" onClick={onOpenSettings}>
                Live usage settings
              </button>
            ) : null}
          </div>
        );
        return (
          <section key={cli} className="sb-cli" aria-label={CLI_FULL_NAMES[cli]}>
            <h3>{CLI_FULL_NAMES[cli]}</h3>
            {accounts.length === 0 ? (
              cli === "claude-code" ? (
                <>
                  <p className="quiet">{USAGE_HINT}</p>
                  <StartClaudeButton onStarted={onClose} />
                </>
              ) : (
                <p className="quiet">{CODEX_USAGE_HINT}</p>
              )
            ) : (
              accounts.map((a) => <CliFacts key={a.entry.machine} entry={a.entry} also={a.also.map((o) => machineLabel(o.machine))} now={now} machine={machineLabel(a.entry.machine)} />)
            )}
            {hint}
          </section>
        );
      })}
    </div>
  );
}

function CliFacts({ entry, also, now, machine }: { entry: UsageEntry; also: string[]; now: number; machine: string }) {
  const s = entry.snapshot;
  const observed = Number(s.observedAtUnixMs);
  const old = aged(observed, now);
  return (
    <div className="sb-account">
      {s.windows.length > 0 ? (
        <dl className="sb-facts">
          {s.windows.map((w) => {
            const stale = windowStale(w, observed, now);
            const r = resets(w, now);
            return (
              <WindowFact key={w.id} label={windowLabel(w)}>
                <WindowValue w={w} stale={stale} aged={old} bar large />
                {stale ? " out of date" : ` used${levelWord(level(w.usedPercent)) ? ` (${levelWord(level(w.usedPercent))})` : ""}`}
                {r ? <span className="sb-muted sb-reset">{r.charAt(0).toUpperCase() + r.slice(1)}</span> : null}
              </WindowFact>
            );
          })}
          <dt>Source</dt>
          <dd className="sb-source">
            {sourceText(s)}
            {observed ? <span className={old ? "sb-age aged" : "sb-age"}> · {ageText(s, now)}</span> : null}
          </dd>
          <dt>From</dt>
          <dd>
            {machine}
            {also.length ? <span className="sb-muted"> · also on {also.join(", ")}</span> : null}
          </dd>
          {s.model ? (
            <>
              <dt>Model</dt>
              <dd>{s.model}</dd>
            </>
          ) : null}
          {s.limitStatus ? (
            <>
              <dt>Last run</dt>
              <dd>
                {limitStatusText(s)}
                <span className="sb-muted"> · {ago(Number(s.limitObservedAtUnixMs), now)}</span>
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {s.liveError ? (
        <p className="sb-live-error">
          <Icon icon={TriangleAlert} size={12} />
          <span>
            Live usage unavailable: {s.liveError}
            {s.windows.length === 0 ? ` (${machine})` : ""}
          </span>
        </p>
      ) : null}
    </div>
  );
}

function WindowFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

/** Opens an instant Claude Code session, the way the instant window's Claude Code button does. */
export function StartClaudeButton({ onStarted }: { onStarted?: () => void }) {
  return (
    <button
      type="button"
      className="btn small-btn sb-start"
      onClick={() => {
        onStarted?.();
        requestInstant("claude-code");
      }}
    >
      <KindIcon kind="claude-code" size={14} />
      Start Claude Code
    </button>
  );
}
