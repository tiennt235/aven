// Checks that every WebGL terminal canvas has a backing store of CSS size × devicePixelRatio, in
// Electron at a real device scale factor (1, then 2): two split terminals, a third opened after the
// fonts have loaded, then a devicePixelRatio change both ways through the zoom factor (the same
// matchMedia resolution change and device-pixel resize a move to another display gives).
//
//   pnpm --filter @aven/ui exec vite build --config src/test/harness/vite.config.ts --outDir <dir>
//   node scripts/check-webgl-dpr.cjs <dir> [shots dir]       (Linux: needs xvfb-run)
//
// Exits 1 when a canvas is off. Not Playwright or CDP deviceScaleFactor emulation: there the
// browser reports device-pixel-content-box sizes in CSS pixels, xterm's WebGL renderer sizes its
// canvas from them, and canvases come out at 1x on a "2x" page that no real display shows.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

// Under node: runs itself in Electron once per scale factor. Under Electron: one check.
// Electron puts its own switches (--no-sandbox) before the script path: the arguments follow it.
const self = process.argv.findIndex((a) => a.endsWith("check-webgl-dpr.cjs"));
const [dir, shots] = process.argv.slice(self + 1).filter((a) => !a.startsWith("--"));
if (!dir) throw new Error("usage: node scripts/check-webgl-dpr.cjs <built harness dir> [shots dir]");

if (!process.versions.electron) {
  const electron = require(require.resolve("electron", { paths: [path.join(__dirname, "../apps/desktop")] }));
  let failed = false;
  // One Electron at a time: the scale factor is fixed for the life of the process.
  for (const scale of ["1", "2"]) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "aven-webgl-dpr-"));
    const args = ["--no-sandbox", __filename, path.resolve(dir), ...(shots ? [path.resolve(shots)] : [])];
    // On Linux in a virtual display of its own, so no window shows up on a desktop in use.
    const [cmd, argv] = process.platform === "linux" ? ["xvfb-run", ["-a", "-s", "-screen 0 2880x1800x24", electron, ...args]] : [electron, args];
    const r = spawnSync(cmd, argv, { stdio: "inherit", env: { ...process.env, AVEN_CHECK_SCALE: scale, AVEN_CHECK_PROFILE: profile } });
    // Electron's helper processes can still write to the profile for a moment after it exits.
    for (const pause of [0, 1500]) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
      fs.rmSync(profile, { recursive: true, force: true });
    }
    if (r.status !== 0) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

const scale = process.env.AVEN_CHECK_SCALE ?? "1";
const { app, BrowserWindow } = require("electron");
app.setPath("userData", process.env.AVEN_CHECK_PROFILE ?? path.join(os.tmpdir(), "aven-webgl-dpr"));
app.commandLine.appendSwitch("force-device-scale-factor", scale);
for (const [k, v] of [["use-angle", "swiftshader"], ["enable-unsafe-swiftshader"], ["ignore-gpu-blocklist"]]) app.commandLine.appendSwitch(k, v);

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

app.whenReady().then(async () => {
  try {
    const w = new BrowserWindow({ width: 1440, height: 900 });
    const wc = w.webContents;
    if (process.env.DEBUG) wc.on("console-message", (e) => console.log("page:", e.message));
    const check = async (label) => {
      await wait(1200);
      const rows = await wc.executeJavaScript(`[...document.querySelectorAll(".terminal-pane:not([hidden])")].map((p) => {
        const c = p.querySelector(".xterm-screen canvas:not(.xterm-link-layer)");
        const r = c?.getBoundingClientRect();
        return { session: p.dataset.session, renderer: p.dataset.renderer, dpr: devicePixelRatio, cell: p.dataset.cell, css: r ? [r.width, r.height] : null, backing: c ? [c.width, c.height] : null };
      })`);
      if (rows.length === 0) failed++, console.log(`FAIL scale ${scale} ${label}: no terminal`);
      for (const x of rows) {
        const ok = x.renderer === "webgl" && x.css && x.backing.every((v, i) => Math.abs(v - Math.round(x.css[i] * x.dpr)) <= 1);
        if (!ok) failed++;
        console.log(`${ok ? "ok  " : "FAIL"} scale ${scale} ${label}: ${x.session} ${x.renderer} dpr ${x.dpr} cell ${x.cell} css ${x.css?.map((v) => v.toFixed(1)).join("×")} backing ${x.backing?.join("×")}`);
      }
    };
    const shoot = async (name) => {
      if (!shots) return;
      fs.mkdirSync(shots, { recursive: true });
      // The first lines of the first terminal, at the page's device pixels.
      const img = await wc.capturePage({ x: 0, y: 36, width: 440, height: 220 });
      fs.writeFileSync(path.join(shots, `scale${scale}-${name}.png`), img.toPNG());
    };
    const port = server.address().port;
    await wc.loadURL(`http://127.0.0.1:${port}/terminal.html?gpu=on&split`);
    await wc.executeJavaScript("document.fonts.ready.then(() => true)");
    await wc.executeJavaScript("harness.claude(0), harness.claude(1), true");
    await check("A and B at open");
    // No font finishes loading for a terminal opened now.
    await wc.executeJavaScript("harness.add(), harness.claude(2), true");
    await check("C after fonts loaded");
    await shoot(`dpr${scale}`);
    // A devicePixelRatio change both ways: 1 → 2 → 1 at scale 1, 2 → 1 → 2 at scale 2.
    const other = scale === "1" ? 2 : 0.5;
    wc.setZoomFactor(other);
    await check(`zoom ${other}`);
    await shoot(`zoom${other}`);
    wc.setZoomFactor(1);
    await check("zoom 1");
  } catch (e) {
    failed++;
    console.log(`FAIL scale ${scale}: ${e && e.stack ? e.stack : e}`);
  } finally {
    server.close();
    app.exit(failed ? 1 : 0);
  }
});
