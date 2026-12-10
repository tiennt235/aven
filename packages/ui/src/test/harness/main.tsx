// Dev harness, not shipped: the real UI against the in-memory fake daemon.
// Run: pnpm --filter @aven/ui harness
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AgentStatus } from "@aven/protocol";
import { App } from "../../index.js";
import type { UpdatesHost, UpdateState, UpdateView } from "../../updates/index.js";
import "../../styles.css";
import { fakeConnection } from "../fakeDaemon.js";
import { sampleDaemon } from "../sample.js";
import { iframeBrowserHost, paintedCdpBrowser } from "./shell.js";

const params = new URLSearchParams(location.search);
const daemon = params.has("empty") ? new (await import("../fakeDaemon.js")).FakeDaemon() : sampleDaemon();
// ?bigvault: a generated 5k-note vault in place of the sample one (graph performance).
if (params.has("bigvault")) {
  const { generateVault } = await import("../graphFixture.js");
  const v = [...daemon.vaults.values()][0];
  if (v) daemon.setVaultGraph(v.id, generateVault(Number(params.get("bigvault")) || 5000));
}
if (params.has("noauth")) {
  daemon.github = { ...daemon.github, authenticated: false, login: "", source: "", error: "gh: not logged in to any GitHub hosts" };
}
const conn = fakeConnection(daemon);
conn.connect();

// Keep the working agent busy so live output is visible.
const working = [...daemon.agents.values()].find((a) => a.status === AgentStatus.WORKING);
if (working) {
  let n = 0;
  setInterval(() => daemon.appendOutput(working.sessionId, `  ok  github/checks_test.go:${40 + (n++ % 60)}\r\n`), 1500);
}

const cdp = paintedCdpBrowser();
const opened: string[] = [];
// ?web: no embedded browser, like the web client.
const browserHost = params.has("web") ? undefined : iframeBrowserHost();

// ?clipimage: the desktop clipboard holds a screenshot (terminal "Paste image"); a 1x1 PNG.
const clipPng = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (ch) => ch.charCodeAt(0));
const clipboard = params.has("clipimage") ? { read: async () => clipPng, has: async () => true } : undefined;

// ?mode=dark|light: the theme mode, as Settings › Appearance stores it in the web client.
const mode = params.get("mode");
if (mode === "dark" || mode === "light") localStorage.setItem("aven.theme", JSON.stringify({ themeId: "aven-green", mode, accent: null }));

// ?update=available|downloading|ready|error: a desktop updater in that state (the update card, the pill).
// downloading presses Retry on a failed download first, the way a download shows on the card.
const updateParam = params.get("update");
let updateView: UpdateView = { status: { state: "idle" }, currentVersion: "0.3.0", channel: "prerelease", auto: true, lastChecked: null };
const updateSubs = new Set<(v: UpdateView) => void>();
const setUpdate = (status: UpdateState) => ((updateView = { ...updateView, status }), updateSubs.forEach((cb) => cb(updateView)));
const updates: UpdatesHost | undefined = updateParam
  ? { send: (c) => console.log("update command", c), onView: (cb) => (updateSubs.add(cb), () => updateSubs.delete(cb)), request: () => updateSubs.forEach((cb) => cb(updateView)) }
  : undefined;
if (updateParam) {
  localStorage.removeItem("aven.update.later");
  const v = "0.4.0";
  setTimeout(() => {
    if (updateParam === "available") setUpdate({ state: "available", version: v, notes: "• Update card in the corner when a new version is out\n• Fixes", manual: true });
    if (updateParam === "ready") setUpdate({ state: "ready", version: v });
    if (updateParam === "error" || updateParam === "downloading") {
      // Separate tasks, as the shell's IPC events arrive.
      setUpdate({ state: "downloading", version: v, percent: 71 });
      setTimeout(() => setUpdate({ state: "error", message: "net::ERR_CONNECTION_RESET while downloading Aven-0.4.0-arm64-mac.zip" }), 100);
    }
    if (updateParam === "downloading") {
      setTimeout(() => {
        [...document.querySelectorAll<HTMLButtonElement>(".update-card button")].find((b) => b.textContent === "Retry")?.click();
        setTimeout(() => setUpdate({ state: "downloading", version: v, percent: 62 }), 100);
      }, 400);
    }
  }, 800);
}

Object.assign(window, { daemon, conn, cdp, opened, setUpdate });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App
      connection={conn}
      pickDirectory={params.has("picker") ? async () => "/home/dev/src/picked" : undefined}
      openExternal={(url) => void opened.push(url)}
      readClipboardImage={clipboard?.read}
      clipboardHasImage={clipboard?.has}
      browserHost={browserHost}
      cdpSocket={cdp.factory}
      localClient={!params.has("web")}
      updates={updates}
    />
  </StrictMode>,
);
