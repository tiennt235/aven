// Dev harness, not shipped: two TerminalPanes as tabs over the fake daemon,
// with a Claude Code-like TUI feed, for render checks in a headless browser.
// Open terminal.html?gpu=on|off|auto&lig=1&split; drive it through window.harness.
// For a 2x page use a real scale factor (--force-device-scale-factor=2, or Electron as in
// scripts/check-webgl-dpr.cjs), not Playwright/CDP deviceScaleFactor emulation: under emulation the
// browser reports device-pixel-content-box sizes in CSS pixels, and xterm's WebGL renderer sizes its
// canvas from them, so canvases drop to 1x after the first resize. No real display does that.
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AvenClient, Session } from "@aven/protocol";
import "../../styles.css";
import { getSettings, setSetting } from "../../settings.js";
import { getThemeState, setThemeChoice } from "../../theme/engine.js";
import { TerminalPane } from "../../TerminalPane.js";
import { FakeDaemon, fakeConnection } from "../fakeDaemon.js";
import { claudeCodeScreen, colorStorm, tuiFrame } from "./tui.js";

const params = new URLSearchParams(location.search);
const split = params.has("split");
setSetting("terminalGpu", (params.get("gpu") ?? "on") as "on" | "off" | "auto");
setSetting("terminalLigatures", params.has("lig"));
// Render comparisons: ?bold=600&contrast=1 is the look before Bold (700) and contrast 4.5;
// ?theme=<id>&mode=light|dark picks a built-in theme.
if (params.get("bold")) setSetting("terminalFontWeightBold", params.get("bold") as never);
if (params.get("contrast")) setSetting("terminalMinimumContrast", Number(params.get("contrast")) as never);
if (params.get("theme") || params.get("mode")) setThemeChoice({ themeId: params.get("theme") ?? "aven-green", mode: (params.get("mode") ?? "dark") as "light" | "dark" });

const daemon = new FakeDaemon();
const project = daemon.addProject({ name: "demo", path: "/home/dev/demo" });
const wt = [...daemon.worktrees.values()].find((w) => w.projectId === project.id)!;
const sessions = [daemon.addSession({ worktreeId: wt.id, title: "claude" }), daemon.addSession({ worktreeId: wt.id, title: "zsh" })];
const conn = fakeConnection(daemon);
const client = conn.connect();

let setActive: (i: number) => void = () => {};
let setList: (s: Session[]) => void = () => {};
let frame = 0;
const harness = {
  daemon,
  sessions,
  show: (i: number) => setActive(i),
  /** Opens one more terminal tab and shows it, like starting a new agent. */
  add: () => {
    sessions.push(daemon.addSession({ worktreeId: wt.id, title: `zsh ${sessions.length}` }));
    setList([...sessions]);
    setActive(sessions.length - 1);
  },
  /** One redraw of the TUI into session i (cursor-addressed, colors, wide glyphs). */
  frame: (i = 0) => daemon.appendOutput(sessions[i]!.id, tuiFrame(frame++)),
  /** Fills the WebGL atlas with random colored glyphs (then clears the screen). */
  storm: (i = 0, seed = 1) => daemon.appendOutput(sessions[i]!.id, colorStorm(seed)),
  write: (i: number, text: string) => daemon.appendOutput(sessions[i]!.id, text),
  /** A still Claude Code screen into session i, in Claude Code's dark or light theme. */
  claude: (i = 0, dark = getThemeState().applied.scheme !== "light") => daemon.appendOutput(sessions[i]!.id, claudeCodeScreen(dark)),
  /** The effective settings (display defaults included), for render reports. */
  settings: () => getSettings(),
  /** Flips light and dark. */
  theme: () => setThemeChoice({ mode: getThemeState().choice.mode === "light" ? "dark" : "light" }),
};
Object.assign(window, { harness });

function Tabs({ client, initial }: { client: AvenClient; initial: Session[] }) {
  const [active, set] = useState(0);
  const [sessions, list] = useState(initial);
  useEffect(() => void ((setActive = set), (setList = list)), []);
  return (
    <div style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column", background: "var(--term-bg)" }}>
      <div style={{ display: "flex", gap: 8, padding: 6 }}>
        {sessions.map((s, i) => (
          <button key={s.id} type="button" className="btn" data-tab={i} onClick={() => set(i)}>
            {s.title}
          </button>
        ))}
      </div>
      {/* ?split: both terminals visible side by side (they share one WebGL atlas). */}
      <div style={{ display: "flex", flex: 1 }}>
        {sessions.map((s, i) => (
          <div key={s.id} style={{ position: "relative", flex: split ? 1 : i === active ? 1 : 0 }}>
            <TerminalPane client={client} session={s} visible={split || i === active} onClose={() => {}} />
          </div>
        ))}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Tabs client={client} initial={[...sessions]} />);
