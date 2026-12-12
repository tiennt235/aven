// Checks that the app shell never scrolls (DESIGN.md, "Layout": the shell never scrolls; regions do), in
// Electron with real layout, which jsdom does not have. On Settings with Ask Aven docked over a long thread
// that ends in a theme card: open it with the shortcut, wheel the thread past both ends, focus the composer,
// and document.scrollingElement must stay at 0. Then the same with the root's overflow rule switched off,
// where the document must be no taller than the window (nothing in the shell overflows it at the source).
// At phone width (390×844) the assistant is a sheet that must cover the visual viewport, so the composer
// stays above an on-screen keyboard (a pinch zoom stands in for the keyboard: both shrink the visual viewport).
//
//   pnpm --filter @aven/ui exec vite build --config src/test/harness/vite.config.ts --outDir <dir>
//   node scripts/check-layout.cjs <dir> [shots dir]       (Linux: needs xvfb-run)
//
// Also the instant window's new-tab menu (KindRow), with Codex not installed, at the default and the narrowest
// window and as a phone sheet: it never scrolls sideways, keeps every icon inside it and stays inside the window.
//
// Terminals (terminal.html, two side by side): the last row sits 8px above the host's bottom edge (plus 1px snap room),
// after window resizes and after one pane changes height as a divider drag would; the remainder of the height
// that rows do not fill goes above the first row, never as a band under the prompt.
//
// Exits 1 when a check fails.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const self = process.argv.findIndex((a) => a.endsWith("check-layout.cjs"));
const [dir, shots] = process.argv.slice(self + 1).filter((a) => !a.startsWith("--"));
if (!dir) throw new Error("usage: node scripts/check-layout.cjs <built harness dir> [shots dir]");

if (!process.versions.electron) {
  const electron = require(require.resolve("electron", { paths: [path.join(__dirname, "../apps/desktop")] }));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "aven-check-layout-"));
  const args = ["--no-sandbox", __filename, path.resolve(dir), ...(shots ? [path.resolve(shots)] : [])];
  const [cmd, argv] = process.platform === "linux" ? ["xvfb-run", ["-a", "-s", "-screen 0 1920x1200x24", electron, ...args]] : [electron, args];
  const r = spawnSync(cmd, argv, { stdio: "inherit", env: { ...process.env, AVEN_CHECK_PROFILE: profile } });
  // Electron's helper processes can still write to the profile for a moment after it exits.
  for (const pause of [0, 1500]) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
    fs.rmSync(profile, { recursive: true, force: true });
  }
  process.exit(r.status === 0 ? 0 : 1);
}

const { app, BrowserWindow } = require("electron");
app.setPath("userData", process.env.AVEN_CHECK_PROFILE ?? path.join(os.tmpdir(), "aven-check-layout"));

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const root = path.resolve(dir);
const server = http
  .createServer((req, res) => {
    const p = path.join(root, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!p.startsWith(root) || !fs.existsSync(p) || !fs.statSync(p).isFile()) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": types[path.extname(p)] ?? "application/octet-stream" }).end(fs.readFileSync(p));
  })
  .listen(0, "127.0.0.1");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const expect = (ok, label, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
};

app.whenReady().then(async () => {
  try {
    const w = new BrowserWindow({ width: 1920, height: 1080, useContentSize: true, show: true });
    const wc = w.webContents;
    if (process.env.DEBUG) wc.on("console-message", (e) => console.log("page:", e.message));
    const js = (src) => wc.executeJavaScript(src);
    const key = async (keyCode, modifiers = []) => {
      wc.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      wc.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      await wait(400);
    };
    const until = async (cond, label) => {
      for (let i = 0; i < 150; i++) {
        if (await js(cond)) return true;
        await wait(100);
      }
      throw new Error(`timed out waiting for ${label}`);
    };
    // A shortcut sent right after a load can land before the app listens for it (the web client wires its
    // shortcuts after the first daemon frames), so press again until what it opens is there.
    const pressUntil = async (keyCode, modifiers, cond, label) => {
      for (let i = 0; i < 6; i++) {
        await key(keyCode, modifiers);
        for (let j = 0; j < 30; j++) {
          if (await js(cond)) return true;
          await wait(100);
        }
      }
      throw new Error(`timed out waiting for ${label}`);
    };
    const shoot = async (name) => {
      if (!shots) return;
      fs.mkdirSync(shots, { recursive: true });
      fs.writeFileSync(path.join(shots, `${name}.png`), (await wc.capturePage()).toPNG());
    };
    const scroll = () => js(`({ top: document.scrollingElement.scrollTop, y: window.scrollY, h: document.scrollingElement.scrollHeight, vh: innerHeight })`);
    const wheelThread = async () => {
      const r = await js(`(() => { const b = document.querySelector(".asst-body").getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
      for (const dy of [400, -400]) {
        for (let i = 0; i < 25; i++) {
          wc.sendInputEvent({ type: "mouseWheel", x: r.x, y: r.y, deltaX: 0, deltaY: dy, wheelTicksY: dy / 100, canScroll: true });
          await wait(20);
        }
        await wait(300);
      }
    };
    const port = server.address().port;

    // 1. Desktop: Settings, Ask Aven docked, long thread with a theme card.
    for (const rootRule of [true, false]) {
      const what = rootRule ? "shell" : "without the root rule";
      await wc.loadURL(`http://127.0.0.1:${port}/index.html?asstlong`);
      await until(`!!document.querySelector(".shell")`, "the shell");
      if (!rootRule) await js(`document.head.appendChild(Object.assign(document.createElement("style"), { textContent: "html, body, #root { overflow: visible !important; }" })), true`);
      await js(`document.querySelector('.sidebar button[aria-label="Settings"]').click(), true`);
      await until(`!!document.querySelector(".page.settings")`, "Settings");
      // Settings › About, as in the report.
      await js(`[...document.querySelectorAll(".page.settings a, .page.settings button")].find((e) => e.textContent.trim() === "About")?.click(), true`);
      await pressUntil("J", [process.platform === "darwin" ? "meta" : "control"], `!!document.querySelector(".asst-panel .asst-card")`, "the assistant thread with its card");
      await wait(400);
      let s = await scroll();
      expect(s.top === 0 && s.y === 0, `${what}: open Ask Aven`, `scrollTop ${s.top}, document ${s.h}px in ${s.vh}px`);
      await wheelThread();
      s = await scroll();
      expect(s.top === 0 && s.y === 0, `${what}: wheel the thread past both ends`, `scrollTop ${s.top}`);
      await js(`document.querySelector(".asst-composer textarea").blur(), document.querySelector(".asst-composer textarea").focus(), true`);
      await js(`document.querySelector(".asst-card").scrollIntoView({ block: "end" }), true`);
      s = await scroll();
      expect(s.top === 0 && s.y === 0, `${what}: focus the composer and scroll the card into view`, `scrollTop ${s.top}`);
      if (!rootRule) expect(s.h <= s.vh, "nothing makes the document taller than the window", `document ${s.h}px in ${s.vh}px`);
      if (rootRule) await shoot("desktop-settings-assistant");
    }

    // 2. Phone: the sheet follows the visual viewport.
    w.setContentSize(390, 844);
    await wait(300);
    await wc.loadURL(`http://127.0.0.1:${port}/index.html?asstlong&web`);
    await until(`!!document.querySelector(".shell")`, "the shell");
    await pressUntil("J", [process.platform === "darwin" ? "meta" : "control"], `!!document.querySelector(".asst-panel.sheet .asst-card")`, "the assistant sheet");
    wc.debugger.attach("1.3");
    const sheet = () =>
      js(`(() => {
        const vv = visualViewport, p = document.querySelector(".asst-panel.sheet").getBoundingClientRect(), c = document.querySelector(".asst-composer").getBoundingClientRect();
        return { vvTop: vv.offsetTop, vvH: vv.height, top: p.top, h: p.height, composerBottom: c.bottom, scrollTop: document.scrollingElement.scrollTop };
      })()`);
    // A pinch zoom, like a keyboard over the lower half: the visual viewport is 422px tall, the layout one stays 844.
    // Page scale needs a mobile viewport.
    await wc.debugger.sendCommand("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await wait(300);
    await wc.debugger.sendCommand("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
    await wait(300);
    await js(`document.querySelector(".asst-composer textarea").focus(), true`);
    await wait(400);
    const z = await sheet();
    expect(z.vvH < 500, "phone: the visual viewport shrank (stand-in for the keyboard)", `${z.vvH}px`);
    expect(Math.abs(z.top - z.vvTop) <= 1 && Math.abs(z.h - z.vvH) <= 1, "phone: the sheet covers the visual viewport", `sheet ${z.top}+${z.h}, visual viewport ${z.vvTop}+${z.vvH}`);
    expect(z.composerBottom <= z.vvTop + z.vvH + 1, "phone: the composer is inside the visual viewport", `composer bottom ${z.composerBottom}`);
    expect(z.scrollTop === 0, "phone: the shell did not scroll", `scrollTop ${z.scrollTop}`);
    await wc.debugger.sendCommand("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
    await wait(300);
    const back = await sheet();
    expect(back.top === 0 && Math.abs(back.h - 844) <= 1, "phone: the sheet fills the window again", `sheet ${back.top}+${back.h}`);
    await shoot("phone-sheet");
    await wc.debugger.sendCommand("Emulation.clearDeviceMetricsOverride");
    wc.debugger.detach();

    // 3. The instant window's new-tab menu.
    for (const [name, size, layout] of [
      ["default window", [1440, 900], null],
      ["narrowest window", [1440, 900], { x: 600, y: 200, w: 360, h: 320, minimized: false, maximized: false }],
      ["phone sheet", [390, 844], null],
    ]) {
      w.setContentSize(...size);
      await wait(300);
      await wc.loadURL(`http://127.0.0.1:${port}/index.html?nocodex${size[0] < 720 ? "&web" : ""}`);
      await js(`localStorage.clear(), ${layout ? `localStorage.setItem("aven.instant.window", ${JSON.stringify(JSON.stringify(layout))}),` : ""} true`);
      wc.reload();
      await until(`!!document.querySelector(".shell")`, "the shell");
      await pressUntil("`", ["control", "shift"], `!!document.querySelector(".instant-window .instant-add:not(:disabled)")`, "the instant window");
      await js(`document.querySelector(".instant-window .instant-add").click(), true`);
      await until(`!!document.querySelector(".instant-menu.at-tabs")`, "the new-tab menu");
      await js(`document.querySelector('.instant-menu.at-tabs [data-kind="codex"]').focus(), true`);
      await wait(200);
      const m = await js(`(() => {
        const m = document.querySelector(".instant-menu.at-tabs"), win = document.querySelector(".instant-window").getBoundingClientRect(), b = m.getBoundingClientRect();
        const icons = [...m.querySelectorAll(".kind-btn")].map((i) => i.getBoundingClientRect());
        return { sw: m.scrollWidth, cw: m.clientWidth, caption: m.querySelector(".kind-row-caption").textContent,
          iconsIn: icons.every((i) => i.width >= 31 && i.left >= b.left && i.right <= b.right),
          inWindow: b.left >= win.left && b.right <= win.right && b.right <= innerWidth };
      })()`);
      expect(m.sw <= m.cw, `instant menu, ${name}: no sideways overflow`, `scrollWidth ${m.sw}, clientWidth ${m.cw}`);
      expect(m.iconsIn, `instant menu, ${name}: every icon whole and inside the menu`);
      expect(m.inWindow, `instant menu, ${name}: inside the instant window and the viewport`);
      expect(m.caption === "Codex: not installed", `instant menu, ${name}: caption`, m.caption);
      await shoot(`instant-menu-${name.replace(/ /g, "-")}`);
    }

    // Terminals: no band under the last row (DESIGN.md, Terminal grid).
    w.setContentSize(1200, 800);
    await wc.loadURL(`http://127.0.0.1:${port}/terminal.html?gpu=off&split`);
    await js(`document.fonts.ready.then(() => true)`);
    await until(`document.querySelectorAll(".terminal-pane .xterm-screen").length === 2`, "two terminals");
    const grid = async (label) => {
      await wait(500);
      const panes = await js(`[...document.querySelectorAll(".terminal-pane:not([hidden])")].map((p) => {
        const h = p.querySelector(".terminal-host").getBoundingClientRect(), s = p.querySelector(".xterm-screen").getBoundingClientRect();
        const cell = s.height / Number(p.dataset.grid.split("x")[1]);
        return { below: h.bottom - s.bottom, above: s.top - h.top, cell };
      })`);
      for (const [i, x] of panes.entries()) {
        const detail = `${x.above.toFixed(1)}px above the first row, ${x.below.toFixed(1)}px below the last, cell ${x.cell.toFixed(1)}`;
        expect(Math.abs(x.below - 9) < 0.5, `terminal ${i + 1}, ${label}: the last row 8px above the bottom edge`, detail);
        expect(x.above >= 6 - 0.5 && x.above < 6 + x.cell, `terminal ${i + 1}, ${label}: the remainder above the first row`, detail);
      }
    };
    for (const h of [800, 771, 787, 803]) {
      w.setContentSize(1200, h);
      await grid(`window ${h}px tall`);
    }
    // A column split's divider changes a pane's height.
    await js(`document.querySelector(".terminal-pane").parentElement.style.marginTop = "37px", true`);
    await grid("a pane 37px shorter");
    await shoot("terminals-split");
  } catch (e) {
    failed++;
    console.log(`FAIL: ${e && e.stack ? e.stack : e}`);
  } finally {
    server.close();
    app.exit(failed ? 1 : 0);
  }
});
