import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { MachineStatsSchema, UsageSnapshotSchema, UsageWindowSchema } from "@aven/protocol";
import { App } from "../App.js";
import { Fleet } from "../fleet.js";
import { getSettings, resetSettings } from "../settings.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { openFromSidebar, switchMachine } from "../test/nav.js";
import { gb, level, levelWord, rate, ratePair, resets, windowLabel, windowStale } from "./format.js";
import { USAGE_HINT, liveOffHint } from "./StatusBar.js";
import { sameAccount, statsAlert, usageAccounts } from "./hooks.js";
import { LIVE_USAGE_HELP, liveUsageLabel } from "./LiveUsageSettings.js";
import { StatusBar } from "./index.js";

afterEach(() => resetSettings());

const H = 3_600_000;
const bar = () => screen.getByRole("contentinfo", { name: "Status bar" });

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

function claude(now = Date.now(), observedAgo = 3 * 60_000) {
  return {
    cli: "claude-code",
    source: "statusline",
    model: "Opus 5.5",
    observedAtUnixMs: BigInt(now - observedAgo),
    windows: [
      { id: "five_hour", windowMinutes: 300, usedPercent: 4, resetsAtUnixMs: BigInt(now + 2 * H) },
      { id: "seven_day", windowMinutes: 10080, usedPercent: 27, resetsAtUnixMs: BigInt(now + 50 * H) },
    ],
  };
}

describe("status bar formatting", () => {
  it("applies the warn and danger thresholds", () => {
    expect([level(84.9), level(85), level(94.9), level(95), level(100)]).toEqual(["ok", "warn", "warn", "danger", "danger"]);
    expect([levelWord("ok"), levelWord("warn"), levelWord("danger")]).toEqual(["", "high", "critical"]);
  });

  it("formats sizes, rates and windows", () => {
    expect(gb(6.1 * 1024 ** 3)).toBe("6.1");
    expect(gb(16 * 1024 ** 3)).toBe("16");
    expect(gb(512 * 1024 ** 3)).toBe("512");
    expect(rate(1.2 * 1024 ** 2)).toBe("1.2 MB/s");
    expect(rate(40 * 1024)).toBe("40 KB/s");
    expect(ratePair(13 * 1024, 7 * 1024)).toBe("↓13 ↑7 KB/s");
    expect(ratePair(1.2 * 1024 ** 2, 0.3 * 1024 ** 2)).toBe("↓1.2 ↑0.3 MB/s");
    const w = (id: string, windowMinutes: number) => create(UsageWindowSchema, { id, windowMinutes });
    expect([w("five_hour", 300), w("seven_day", 10080), w("seven_day_opus", 10080), w("1440m", 1440), w("90m", 90)].map(windowLabel)).toEqual([
      "5h",
      "7d",
      "7d Opus",
      "1d",
      "90m",
    ]);
  });

  it("calls a window out of date once it reset or outlived its length", () => {
    const now = Date.UTC(2026, 11, 9, 12);
    const five = create(UsageWindowSchema, { id: "five_hour", windowMinutes: 300, resetsAtUnixMs: BigInt(now + H) });
    expect(windowStale(five, now - 10 * 60_000, now)).toBe(false);
    expect(windowStale(five, now - 6 * H, now)).toBe(true); // seen longer ago than 5 h
    expect(windowStale(create(UsageWindowSchema, { ...five, resetsAtUnixMs: BigInt(now - 1) }), now - 60_000, now)).toBe(true);
    expect(resets(five, now)).toMatch(/^resets in 1 h \(.+\)$/);
  });
});

describe("status bar", () => {
  it("shows the host's stats on every page", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    start(d);
    await waitFor(() => expect(bar().textContent).toContain("CPU 23%"));
    const text = bar().textContent!;
    expect(text).toContain("Mem 6.1/16 GB");
    expect(text).toContain("Disk 78%");
    expect(text).toContain("↓1.2 ↑0.3 MB/s");
    // Nothing is over a threshold: no mark, no word.
    expect(bar().querySelector(".sb-value.warn, .sb-value.danger")).toBeNull();
    expect(d.callsOf("watchMachineStats")[0]).toMatchObject({ intervalMs: 2000 });

    await openFromSidebar("Settings");
    expect(bar().textContent).toContain("CPU 23%");
  });

  it("marks values over the thresholds with a shape and a word", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    d.stats!.cpuPercent = 88;
    d.stats!.memUsedBytes = (d.stats!.memTotalBytes * 96n) / 100n;
    start(d);
    await waitFor(() => expect(bar().textContent).toContain("high CPU 88%"));
    expect(bar().querySelector(".sb-value.warn svg")).not.toBeNull();
    expect(bar().querySelector(".sb-value.danger")?.textContent).toContain("critical");
    // The tooltip says it in words too.
    const button = within(bar()).getAllByRole("button").at(-1)!;
    act(() => button.focus());
    expect(screen.getByRole("tooltip").textContent).toMatch(/CPU 88% of 8 cores \(high\).*Memory .* \(96%\) \(critical\)/);
  });

  it("shows a quiet Claude dash until Claude Code reports, with where it comes from and a way to start it", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    start(d);
    const usage = await within(bar()).findByRole("button", { name: /^Claude\s*nothing reported yet$/ });
    expect(usage.querySelector(".sb-muted")!.textContent).toBe("—");
    act(() => usage.focus());
    expect(screen.getByRole("tooltip").textContent).toBe(USAGE_HINT);
    act(() => usage.blur());
    fireEvent.click(usage);
    const panel = screen.getByRole("dialog", { name: "Claude Code usage" });
    expect(within(panel).getByRole("region", { name: "Codex" }).textContent).toContain("Shows after a Codex session runs on this machine.");
    fireEvent.click(within(panel).getByRole("button", { name: "Start Claude Code" }));
    expect(screen.queryByRole("dialog", { name: "Claude Code usage" })).toBeNull();
    // The instant window's own path: an instant Claude Code agent on the host.
    await waitFor(() => expect(d.callsOf("startAgent")).toMatchObject([{ kind: "claude-code", instant: true }]));

    act(() => void d.setUsage(claude()));
    await waitFor(() => expect(within(bar()).queryByRole("button", { name: /nothing reported yet/ })).toBeNull());
    const claudeBtn = within(bar()).getByRole("button", { name: /Claude/ });
    expect(claudeBtn.textContent).toBe("Claude5h 4%·7d 27%");
    // Each window has a small bar to its percentage, decorative (the text is the value), and the Claude mark.
    const bars = [...claudeBtn.querySelectorAll<HTMLElement>(".sb-bar")];
    expect(bars.map((b) => [b.getAttribute("aria-hidden"), (b.firstElementChild as HTMLElement).style.width])).toEqual([
      ["true", "4%"],
      ["true", "27%"],
    ]);
    expect(claudeBtn.querySelector('svg[data-brand="claude"]')).toBeTruthy();
    expect(within(bar()).queryByRole("button", { name: /nothing reported yet/ })).toBeNull();
    act(() => claudeBtn.focus());
    const tip = screen.getByRole("tooltip").textContent!;
    expect(tip).toMatch(/^Claude Code\. 5h: 4% used, resets in 2 h \(.+\)\. 7d: 27% used, resets in 2 d 2 h \(.+\)\. As of 3 min ago\.$/);
    // Codex is hidden until known.
    expect(within(bar()).queryByRole("button", { name: /Codex/ })).toBeNull();
  });

  it("leaves out a CLI whose every window has reset since it was seen", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const now = Date.now();
    d.usage.set("codex", create(UsageSnapshotSchema, {
      cli: "codex",
      source: "codex-session",
      observedAtUnixMs: BigInt(now - 9 * 24 * H),
      windows: [
        { id: "five_hour", windowMinutes: 300, usedPercent: 91, resetsAtUnixMs: BigInt(now - 9 * 24 * H + H) },
        { id: "seven_day", windowMinutes: 10080, usedPercent: 2, resetsAtUnixMs: BigInt(now - 2 * 24 * H) },
      ],
    }));
    start(d);
    await within(bar()).findByRole("button", { name: /nothing reported yet/ });
    expect(within(bar()).queryByRole("button", { name: /Codex/ })).toBeNull();
  });

  it("shows usage that is out of date muted, and names the machine it came from", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const remote = new FakeDaemon({ hostname: "build-01" });
    const now = Date.now();
    remote.usage.set("codex", create(UsageSnapshotSchema, {
      cli: "codex",
      source: "codex-session",
      observedAtUnixMs: BigInt(now - 6 * H),
      windows: [
        { id: "five_hour", windowMinutes: 300, usedPercent: 91, resetsAtUnixMs: BigInt(now - H) },
        { id: "seven_day", windowMinutes: 10080, usedPercent: 40 },
      ],
    }));
    const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
    d.connectMachine(m.id);
    start(d);
    const codex = await within(bar()).findByRole("button", { name: /Codex/ });
    // 5h reset an hour ago: muted, not a warning, and says so.
    const five = codex.querySelector(".sb-value.stale")!;
    expect(five.textContent).toBe("5h 91% (out of date)");
    expect(five.querySelector(".sb-bar")).toBeTruthy();
    expect(codex.querySelector(".sb-value.warn")).toBeNull();
    act(() => codex.focus());
    expect(screen.getByRole("tooltip").textContent).toMatch(/5h: 91% used, reset .* \(out of date\)\. 7d: 40% used\. As of 6 h ago, from build-01\./);

    // The popover lists both windows per CLI and the machine.
    act(() => codex.blur());
    fireEvent.click(codex);
    const panel = screen.getByRole("dialog", { name: "Codex usage" });
    expect(panel.textContent).toContain("build-01");
    // The same bars, bigger, beside each window.
    expect(within(panel).getByRole("region", { name: "Codex" }).querySelectorAll(".sb-bar.large")).toHaveLength(2);
    // The reset time is its own line, not a "· resets…" tail that wraps to start a line with "·".
    const reset = within(panel).getByRole("region", { name: "Codex" }).querySelector(".sb-reset")!;
    expect(reset.textContent).toMatch(/^Reset /);
    expect(within(panel).getByRole("region", { name: "Codex" }).textContent).not.toContain("· reset");
    expect(within(panel).getByRole("region", { name: "Claude Code" }).textContent).toContain(USAGE_HINT);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Codex usage" })).toBeNull();
  });

  it("follows the selected machine and lists every machine in its popover", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const remote = new FakeDaemon({ hostname: "build-01" });
    remote.stats!.cpuPercent = 61;
    const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
    d.connectMachine(m.id);
    start(d);
    await waitFor(() => expect(bar().textContent).toContain("CPU 23%"));
    await switchMachine("build-01");
    await waitFor(() => expect(bar().textContent).toContain("build-01CPU 61%"));

    fireEvent.click(within(bar()).getAllByRole("button").at(-1)!);
    const panel = screen.getByRole("dialog", { name: "Machine stats" });
    await waitFor(() => expect(within(panel).getByRole("region", { name: "laptop" }).textContent).toContain("23% of 8 cores"));
    expect(within(panel).getByRole("region", { name: "build-01" }).textContent).toContain("61% of 8 cores");
    expect(panel.textContent).toContain("/home/dev");
  });

  it("marks another machine that is high or critical in the bar, with its name and what is over", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const remote = new FakeDaemon({ hostname: "build-01" });
    const disk = remote.stats!.disks[0]!;
    disk.usedBytes = (disk.totalBytes * 95n) / 100n;
    remote.stats!.cpuPercent = 90;
    const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
    d.connectMachine(m.id);
    start(d);
    // The host is selected and fine; build-01's mark follows its values.
    await waitFor(() => expect(bar().querySelector(".sb-alert")?.textContent).toBe("critical build-01"));
    expect(bar().querySelector(".sb-alert.danger svg")).not.toBeNull();
    expect(bar().textContent).toContain("CPU 23%");
    const button = within(bar()).getAllByRole("button").at(-1)!;
    act(() => button.focus());
    expect(screen.getByRole("tooltip").textContent).toContain("build-01: disk 95% (critical), CPU 90% (high).");
    act(() => button.blur());
    // Selected, build-01's own values carry the marks; the host is fine, so no other mark.
    await switchMachine("build-01");
    await waitFor(() => expect(bar().textContent).toContain("build-01"));
    await waitFor(() => expect(bar().querySelector(".sb-alert")).toBeNull());
    // Back to fine: the mark goes away.
    await switchMachine("laptop");
    await waitFor(() => expect(bar().querySelector(".sb-alert")).not.toBeNull());
    act(() => remote.setStats({ ...remote.stats!, cpuPercent: 10, disks: [{ ...disk, usedBytes: disk.totalBytes / 2n }] }));
    await waitFor(() => expect(bar().querySelector(".sb-alert")).toBeNull());
  });

  it("counts every disk of another machine, naming the one that is full", () => {
    const disk = (path: string, used: number) => ({ path, usedBytes: BigInt(used), totalBytes: 100n });
    const base = { cpuPercent: 10, memUsedBytes: 1n, memTotalBytes: 10n, unavailable: [] as string[] };
    expect(statsAlert(create(MachineStatsSchema, { ...base, disks: [disk("/home/ci", 70), disk("/srv", 95)] }))).toEqual({ level: "danger", what: ["disk /srv 95% (critical)"] });
    expect(statsAlert(create(MachineStatsSchema, { ...base, disks: [disk("/home/ci", 86)] }))).toEqual({ level: "warn", what: ["disk 86% (high)"] });
    expect(statsAlert(create(MachineStatsSchema, { ...base, disks: [disk("/home/ci", 10)] })).level).toBe("ok");
  });

  it("shows no stats for a machine that has not connected, rather than the host's under its name", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, new FakeDaemon({ hostname: "build-01" }));
    start(d);
    await waitFor(() => expect(bar().textContent).toContain("CPU 23%"));
    await switchMachine("build-01");
    await waitFor(() => expect(bar().textContent).not.toContain("CPU 23%"));
    expect(within(bar()).queryByRole("button", { name: /^build-01/ })).toBeNull();
  });

  it("keeps a long machine name whole in the tooltip and the button's name", async () => {
    const long = "gpu-build-runner-eu-west-3-long-hostname-for-testing";
    const d = new FakeDaemon({ hostname: "laptop" });
    const remote = new FakeDaemon({ hostname: long });
    const m = d.addMachine({ name: long, target: { case: "ssh", value: { host: long } } }, remote);
    d.connectMachine(m.id);
    start(d);
    await waitFor(() => expect(bar().textContent).toContain("CPU 23%"));
    await switchMachine(long);
    const stats = await within(bar()).findByRole("button", { name: new RegExp(`^${long}CPU`) });
    // The name is the part that gives way (CSS ellipsis); its text stays whole.
    expect(stats.querySelector(".sb-machine")!.textContent).toBe(long);
    act(() => stats.focus());
    expect(screen.getByRole("tooltip").textContent!.startsWith(`${long}. CPU`)).toBe(true);
  });

  it("says when a machine's daemon cannot report stats", async () => {
    const d = new FakeDaemon({ hostname: "laptop", unimplemented: ["watchMachineStats", "getUsage"] });
    start(d);
    await waitFor(() => expect(bar().textContent).toContain("Stats need a newer avend"));
  });

  it("hides each half from Settings, and stops watching stats", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    start(d);
    await waitFor(() => expect(bar().textContent).toContain("CPU 23%"));
    await openFromSidebar("Settings");
    const section = screen.getByRole("region", { name: "Status bar" });
    const statsBox = within(section).getByRole("checkbox", { name: /Machine stats/ });
    fireEvent.click(statsBox);
    expect(getSettings().statusBarStats).toBe(false);
    await waitFor(() => expect(bar().textContent).not.toContain("CPU"));
    expect(d.callsOf("cancel").length).toBeGreaterThan(0);
    expect(document.querySelector(".shell.has-statusbar")).not.toBeNull();

    fireEvent.click(within(section).getByRole("checkbox", { name: "Claude Code and Codex usage" }));
    expect(screen.queryByRole("contentinfo", { name: "Status bar" })).toBeNull();
    expect(document.querySelector(".shell.has-statusbar")).toBeNull();
  });

  it("collapses to icons and the most important number on a phone", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    d.setUsage(claude());
    const conn = fakeConnection(d);
    const fleet = new Fleet();
    fleet.setClient(conn.connect());
    await waitFor(() => expect(fleet.entries()[0]!.state.loaded).toBe(true));
    render(<StatusBar fleet={fleet} entries={fleet.entries()} machine="" machineLabel={() => "laptop"} narrow />);
    await waitFor(() => expect(bar().textContent).toContain("23%"));
    const text = bar().textContent!;
    expect(text).not.toContain("CPU");
    expect(text).not.toContain("Disk");
    expect(text).not.toContain("MB/s");
    expect(bar().querySelectorAll("svg").length).toBeGreaterThanOrEqual(2);
    // The fuller window only.
    await waitFor(() => expect(within(bar()).getByRole("button", { name: /Claude/ }).textContent).toBe("Claude27%"));
    // One bar, for that window.
    expect(within(bar()).getByRole("button", { name: /Claude/ }).querySelectorAll(".sb-bar")).toHaveLength(1);
  });
});

describe("live usage, stale numbers and accounts", () => {
  // The Claude button once a snapshot arrived (before that, the "nothing reported yet" dash).
  const claudeButton = async () => {
    await waitFor(() => expect(within(bar()).getByRole("button", { name: /^Claude\s*5h/ })).toBeTruthy());
    return within(bar()).getByRole("button", { name: /^Claude\s*5h/ });
  };
  const remoteOf = (d: FakeDaemon, name: string) => {
    const remote = new FakeDaemon({ hostname: name });
    const m = d.addMachine({ name, target: { case: "ssh", value: { host: name } } }, remote);
    d.connectMachine(m.id);
    return remote;
  };

  it("shows live numbers plainly and says where they come from", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const now = Date.now();
    d.setUsage({ ...claude(now, 20_000), source: "live", liveEnabled: true, accountKey: "k1" });
    start(d);
    const btn = await claudeButton();
    expect(btn.querySelector(".sb-value.aged")).toBeNull();
    act(() => btn.focus());
    expect(screen.getByRole("tooltip").textContent).toMatch(/\. Live from Anthropic, updated just now\.$/);
    act(() => btn.blur());
    fireEvent.click(btn);
    const region = within(screen.getByRole("dialog", { name: "Claude Code usage" })).getByRole("region", { name: "Claude Code" });
    expect(region.querySelector(".sb-source")!.textContent).toBe("Live from Anthropic · updated just now");
    // Live is on: no hint to turn it on.
    expect(region.textContent).not.toContain(liveOffHint("claude-code"));
  });

  it("dims numbers seen over 10 minutes ago and names their age and machine", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const now = Date.now();
    d.setUsage(claude(now, 37 * 60_000));
    start(d);
    const btn = await claudeButton();
    // Both windows dim; no out-of-date underline (they still hold), no extra icon.
    expect(btn.querySelectorAll(".sb-value.aged")).toHaveLength(2);
    expect(btn.querySelector(".sb-value.stale")).toBeNull();
    expect(btn.textContent).toContain("as of 37 min ago");
    act(() => btn.focus());
    expect(screen.getByRole("tooltip").textContent).toMatch(/\. As of 37 min ago, from laptop\.$/);
    act(() => btn.blur());
    fireEvent.click(btn);
    const panel = screen.getByRole("dialog", { name: "Claude Code usage" });
    const region = within(panel).getByRole("region", { name: "Claude Code" });
    expect(region.querySelector(".sb-source")!.textContent).toBe("Reported by Claude Code in sessions Aven started · as of 37 min ago");
    // Live is off: a hint and a way to the setting.
    expect(region.textContent).toContain(liveOffHint("claude-code"));
    fireEvent.click(within(region).getByRole("button", { name: "Live usage settings" }));
    expect(screen.queryByRole("dialog", { name: "Claude Code usage" })).toBeNull();
    const section = await screen.findByRole("region", { name: "Status bar" });
    expect(within(section).getByRole("checkbox", { name: liveUsageLabel("claude", "laptop") })).toBeTruthy();
  });

  it("keeps the last numbers and says why when live usage fails", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const now = Date.now();
    d.setUsage({ ...claude(now, 12 * 60_000), source: "live", liveEnabled: true, liveError: "Claude login expired: run claude once" });
    start(d);
    const btn = await claudeButton();
    expect(btn.querySelectorAll(".sb-value.aged")).toHaveLength(2);
    act(() => btn.focus());
    expect(screen.getByRole("tooltip").textContent).toMatch(/As of 12 min ago, from laptop\. Live usage unavailable: Claude login expired: run claude once\.$/);
    act(() => btn.blur());
    fireEvent.click(btn);
    const region = within(screen.getByRole("dialog", { name: "Claude Code usage" })).getByRole("region", { name: "Claude Code" });
    expect(region.querySelector(".sb-live-error")!.textContent).toBe("Live usage unavailable: Claude login expired: run claude once");
    expect(region.querySelector(".sb-source")!.textContent).toBe("Live from Anthropic · updated 12 min ago");
  });

  it("shows one row per account, the newest, with the other machines as also on", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    const now = Date.now();
    d.setUsage({ ...claude(now, 40 * 60_000), accountKey: "acct-a" });
    const remote = remoteOf(d, "build-01");
    remote.usage.set("claude-code", create(UsageSnapshotSchema, { ...claude(now, 10_000), source: "live", liveEnabled: true, accountKey: "acct-a" }));
    const other = remoteOf(d, "gpu-02");
    // Another account (its own key): never merged.
    other.usage.set("claude-code", create(UsageSnapshotSchema, { ...claude(now, 60_000), accountKey: "acct-b" }));
    start(d);
    const btn = await claudeButton();
    await waitFor(() => {
      act(() => btn.focus());
      expect(screen.getByRole("tooltip").textContent).toContain("Live from Anthropic, updated just now");
    });
    act(() => btn.blur());
    fireEvent.click(btn);
    const region = within(screen.getByRole("dialog", { name: "Claude Code usage" })).getByRole("region", { name: "Claude Code" });
    const rows = region.querySelectorAll(".sb-account");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("build-01 · also on laptop");
    expect(rows[1]!.textContent).toContain("gpu-02");
    expect(rows[1]!.textContent).not.toContain("also on");
  });

  it("matches accounts by key, else by identical reset times", () => {
    const now = Date.UTC(2026, 11, 11, 12);
    const snap = (init: object) => create(UsageSnapshotSchema, { ...claude(now), ...init });
    expect(sameAccount(snap({ accountKey: "a" }), snap({ accountKey: "b" }))).toBe(false);
    expect(sameAccount(snap({ accountKey: "a" }), snap({ accountKey: "a" }))).toBe(true);
    // No key on one side: the same reset minute.
    expect(sameAccount(snap({ accountKey: "a" }), snap({}))).toBe(true);
    const moved = snap({ windows: [{ id: "five_hour", windowMinutes: 300, usedPercent: 4, resetsAtUnixMs: BigInt(now + 3 * H) }] });
    expect(sameAccount(snap({}), moved)).toBe(false);
    expect(sameAccount(snap({ windows: [] }), snap({ windows: [] }))).toBe(false);
    const list = [
      { machine: "a", snapshot: snap({ observedAtUnixMs: BigInt(now - 1000) }) },
      { machine: "b", snapshot: snap({ observedAtUnixMs: BigInt(now - 10) }) },
      { machine: "c", snapshot: moved },
    ];
    const acc = usageAccounts(list, "claude-code");
    expect(acc.map((a) => [a.entry.machine, a.also.map((o) => o.machine)])).toEqual([
      ["b", ["a"]],
      ["c", []],
    ]);
  });

  it("refreshes every machine from the panel", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    d.setUsage(claude());
    start(d);
    const btn = await claudeButton();
    fireEvent.click(btn);
    const panel = screen.getByRole("dialog", { name: "Claude Code usage" });
    fireEvent.click(within(panel).getByRole("button", { name: "Refresh usage" }));
    await waitFor(() => expect(d.callsOf("refreshUsage")).toHaveLength(1));
    await waitFor(() => expect(within(panel).getByRole("button", { name: "Refresh usage" })).toBeTruthy());
  });

  it("turns live usage on per machine in Settings › Status bar", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    start(d);
    await openFromSidebar("Settings");
    const section = screen.getByRole("region", { name: "Status bar" });
    expect(section.textContent).toContain(LIVE_USAGE_HELP);
    const box = await within(section).findByRole("checkbox", { name: liveUsageLabel("claude", "laptop") });
    await waitFor(() => expect((box as HTMLInputElement).disabled).toBe(false));
    expect((box as HTMLInputElement).checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(d.usageSettings.liveClaude).toBe(true));
    expect(d.usageSettings.liveCodex).toBe(false);
    expect((box as HTMLInputElement).checked).toBe(true);
  });
});
