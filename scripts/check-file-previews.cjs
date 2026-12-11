// Opens files in the built desktop app, against a real avend, and checks they render under the
// renderer's own CSP (file:// page, sandboxed preload): an image, a PDF, a video, a Word document,
// a spreadsheet, and the Changes panel's Before | After image diff, whose Before side comes from git
// through read_git_file.
//
//   pnpm build:daemon && pnpm --filter @aven/desktop build
//   node scripts/check-file-previews.cjs [shots dir]          (Linux: needs xvfb-run)
//
// Exits 1 when a preview does not render. Everything lives in one temp dir (AVEN_HOME, the git
// repo, the Electron profile), removed at the end.
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const root = path.join(__dirname, "..");
const desktop = path.join(root, "apps/desktop");
const fixtures = path.join(root, "packages/ui/src/test/fixtures");
const self = process.argv.findIndex((a) => a.endsWith("check-file-previews.cjs"));
const [shots] = process.argv.slice(self + 1).filter((a) => !a.startsWith("--"));

if (!process.versions.electron) {
  const bin = path.join(root, "daemon/bin/host", process.platform === "win32" ? "avend.exe" : "avend");
  const main = path.join(desktop, "out/main/index.js");
  for (const f of [bin, main]) if (!fs.existsSync(f)) throw new Error(`${f} is missing: run pnpm build:daemon && pnpm --filter @aven/desktop build`);
  // Short: a unix socket path has to fit in 104 bytes.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "avfp-"));
  const home = path.join(tmp, "home");
  const repo = path.join(tmp, "repo");
  const git = (...a) => execFileSync("git", ["-c", "user.name=check", "-c", "user.email=check@localhost", "-C", repo, ...a]);
  fs.mkdirSync(path.join(repo, "assets"), { recursive: true });
  fs.mkdirSync(path.join(repo, "preview"));
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  fs.copyFileSync(path.join(fixtures, "icon-512-old.png"), path.join(repo, "assets/icon.png"));
  for (const f of ["icon-512.png", "guide.pdf", "report.docx", "budget.xlsx"]) fs.copyFileSync(path.join(fixtures, f), path.join(repo, "preview", f));
  git("add", "-A");
  git("commit", "-qm", "fixtures");
  // An unstaged change: Before is the index's 256px icon, After the work tree's 512px one.
  fs.copyFileSync(path.join(fixtures, "icon-512.png"), path.join(repo, "assets/icon.png"));

  const env = { ...process.env, AVEN_HOME: home, AVEN_DAEMON_BIN: bin, AVEN_CHECK_REPO: repo, AVEN_CHECK_PROFILE: path.join(tmp, "profile") };
  // The app would start avend detached and leave it running; started here, it is stopped here.
  const sock = path.join(home, "run", "avend.sock");
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  const daemon = spawn(bin, ["serve", "-socket", sock, "-db", path.join(home, "avend.db"), "-worktree-root", path.join(tmp, "wt")], {
    env,
    stdio: ["ignore", fs.openSync(path.join(tmp, "avend.log"), "a"), fs.openSync(path.join(tmp, "avend.log"), "a")],
  });
  let status = 1;
  try {
    for (let i = 0; i < 100 && !fs.existsSync(sock); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    addProject(sock, repo);
    const electron = require(require.resolve("electron", { paths: [desktop] }));
    const args = ["--no-sandbox", __filename, ...(shots ? [path.resolve(shots)] : [])];
    const [cmd, argv] = process.platform === "linux" ? ["xvfb-run", ["-a", "-s", "-screen 0 1440x900x24", electron, ...args]] : [electron, args];
    status = spawnSync(cmd, argv, { stdio: "inherit", env, timeout: 180_000 }).status ?? 1;
  } finally {
    daemon.kill();
    // Electron's helpers and avend can still write for a moment after they exit.
    for (const pause of [500, 1500]) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  process.exit(status);
}

/** add_project over the daemon's socket, encoded by hand so this script needs no protobuf build. */
function addProject(sock, repo) {
  const varint = (n) => {
    const b = [];
    for (; n > 127; n >>>= 7) b.push((n & 127) | 128);
    return [...b, n];
  };
  const p = Buffer.from(repo);
  const req = [0x0a, ...varint(p.length), ...p]; // AddProjectRequest.path = 1
  const frame = Buffer.from([0x08, 0x01, 0xaa, 0x01, ...varint(req.length), ...req]); // id = 1, add_project = 21
  const script = `
    const WebSocket = require(${JSON.stringify(require.resolve("ws", { paths: [desktop] }))});
    const ws = new WebSocket("ws://avend/rpc", { createConnection: () => require("node:net").connect(${JSON.stringify(sock)}) });
    ws.on("open", () => ws.send(Buffer.from(${JSON.stringify(frame.toString("base64"))}, "base64")));
    ws.on("message", (d) => {
      // ServerFrame: id = 1, then project = 20 or error = 3, among other fields.
      const rd = (o) => { let n = 0, k = 0; for (;;) { const b = d[o.i++]; n += (b & 127) * 2 ** k; k += 7; if (b < 128) return n; } };
      const o = { i: 0 }, f = {};
      while (o.i < d.length) {
        const t = rd(o), wt = t & 7;
        if (wt === 0) f[t >>> 3] = rd(o);
        else if (wt === 2) { const n = rd(o); f[t >>> 3] = d.subarray(o.i, o.i + n); o.i += n; }
        else break;
      }
      if (f[1] !== 1) return;
      if (f[20]) process.exit(0);
      console.error("add_project failed:", Buffer.from(f[3] ?? d).toString("latin1").replace(/[^ -~]+/g, " "));
      process.exit(1);
    });
    ws.on("error", (e) => { console.error(e.message); process.exit(1); });
    setTimeout(() => { console.error("add_project: no answer"); process.exit(1); }, 15000);`;
  execFileSync(process.execPath, ["-e", script], { stdio: "inherit" });
}

const { app, BrowserWindow } = require("electron");
app.setPath("userData", process.env.AVEN_CHECK_PROFILE);
const repo = process.env.AVEN_CHECK_REPO;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;

// Helpers run in the page: find, click and wait the way a person would.
const H = `
const sl = (ms) => new Promise((r) => setTimeout(r, ms));
const all = (s, root = document) => [...root.querySelectorAll(s)];
const label = (b) => (b.getAttribute("aria-label") || b.textContent || "").trim();
const until = async (what, f) => { for (let i = 0; i < 60; i++) { const v = f(); if (v) return v; await sl(250); } throw new Error("no " + what); };
const btn = (re) => all("button,[role=tab]").find((b) => re.test(label(b)));
const panelTab = async (re) => (await until("panel tab " + re, () => all("[role=tab]").find((t) => re.test(label(t))))).click();
const treeRow = (p) => until("tree row " + p, () => document.querySelector('[role=treeitem][data-path="' + p + '"] > .tree-row'));
const openFile = async (rel) => {
  await panelTab(/^Files/);
  const dir = ${JSON.stringify(repo)} + "/" + rel.split("/")[0];
  const d = await treeRow(dir);
  if (d.parentElement.getAttribute("aria-expanded") !== "true") d.click();
  (await treeRow(${JSON.stringify(repo)} + "/" + rel)).click();
};
const openChange = async (rel) => {
  await panelTab(/^Changes/);
  (await until("change " + rel, () => all(".chg-row").find((b) => label(b).startsWith(rel + ",")))).click();
};`;

app.whenReady().then(async () => {
  try {
    // A one-second WebM, recorded here: no encoder is needed on the machine.
    const rec = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    await rec.loadURL("about:blank");
    const webm = await rec.webContents.executeJavaScript(`(async () => {
      const c = Object.assign(document.createElement("canvas"), { width: 320, height: 180 });
      const g = c.getContext("2d");
      const r = new MediaRecorder(c.captureStream(30), { mimeType: "video/webm" });
      const parts = [];
      r.ondataavailable = (e) => parts.push(e.data);
      const done = new Promise((ok) => (r.onstop = ok));
      r.start();
      for (let i = 0; i < 30; i++) { g.fillStyle = "hsl(" + i * 8 + " 40% 50%)"; g.fillRect(0, 0, 320, 180); await new Promise((ok) => setTimeout(ok, 33)); }
      r.stop();
      await done;
      const b = new Uint8Array(await new Blob(parts).arrayBuffer());
      let s = ""; for (const x of b) s += String.fromCharCode(x);
      return btoa(s);
    })()`);
    fs.writeFileSync(path.join(repo, "preview/clip.webm"), Buffer.from(webm, "base64"));

    // The app itself: main process, preload, file:// renderer, its CSP.
    await import(path.join(desktop, "out/main/index.js"));
    let w;
    while (!(w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed()))) await wait(100);
    // Closed only now: with no window left before the app's own handlers exist, Electron quits.
    rec.destroy();
    const wc = w.webContents;
    const violations = [];
    wc.on("console-message", (e) => {
      if (/Content Security Policy|Refused to/i.test(e.message)) violations.push(e.message.slice(0, 300));
      if (process.env.DEBUG) console.log("page:", e.message);
    });
    if (wc.isLoading()) await new Promise((r) => wc.once("did-finish-load", r));
    const run = (js) => wc.executeJavaScript(`(async () => {${H}\n${js}})()`);
    // The project's one worktree, then its details panel.
    await run(`(await until("worktree main", () => all("aside *").find((e) => e.children.length === 0 && e.textContent.trim() === "main"))).click();
      if (!all("[role=tab]").some((t) => /^Files/.test(label(t)))) btn(/details|panel/i)?.click();`);

    const cases = [
      ["image", `await openFile("preview/icon-512.png");
        const i = await until("decoded image", () => all(".file-viewer img").find((i) => i.naturalWidth > 0));
        return i.naturalWidth + "x" + i.naturalHeight;`, (v) => v === "512x512"],
      ["pdf", `await openFile("preview/guide.pdf");
        const c = await until("drawn page", () => all(".file-viewer canvas.pdf-page").find((c) => c.width > 0 && c.getContext("2d").getImageData(0, 0, c.width, c.height).data.some((x, k) => k % 4 !== 3 && x < 128)));
        return all(".file-viewer canvas.pdf-page").length + " pages, first " + c.width + "x" + c.height;`, (v) => /^2 pages/.test(v)],
      ["video", `await openFile("preview/clip.webm");
        const v = await until("video metadata", () => all(".file-viewer video").find((v) => v.readyState >= 1 && v.videoWidth > 0));
        return v.videoWidth + "x" + v.videoHeight;`, (v) => v === "320x180"],
      ["docx", `await openFile("preview/report.docx");
        const a = await until("document", () => document.querySelector(".file-viewer .office-doc h1"));
        const img = await until("inline image", () => all(".file-viewer .office-doc img").find((i) => i.naturalWidth > 0));
        return a.textContent + ", image " + img.naturalWidth + "px, " + all(".file-viewer .office-doc td").length + " cells";`, (v) => /^Quarterly report, image \d+px, [1-9]/.test(v)],
      ["xlsx", `await openFile("preview/budget.xlsx");
        const t = await until("sheet grid", () => document.querySelector(".file-viewer .grid-frozen"));
        const tabs = all(".file-viewer .sheet-tabs [role=tab]").map(label).join("/");
        return tabs + ": " + t.innerText.replace(/\\s+/g, " ").trim() + " | " + all(".file-viewer tbody tr")[1]?.innerText.replace(/\\s+/g, " ").trim();`, (v) => /^Budget\/Owners\/Empty: .*Item.*Total.*\| 2 Part 1 3 1\.25 3\.75$/.test(v)],
      ["image diff", `await openChange("assets/icon.png");
        const imgs = await until("both sides", () => { const i = all(".image-diff img"); return i.length === 2 && i.every((x) => x.naturalWidth > 0) && i; });
        return all(".image-side-label").map((l) => l.textContent).join(" | ") + ": " + imgs.map((i) => i.naturalWidth + "x" + i.naturalHeight).join(" | ");`, (v) => v === "Before | After: 256x256 | 512x512"],
    ];
    for (const [name, js, ok] of cases) {
      let v;
      try {
        v = await run(js);
      } catch (e) {
        v = "error: " + String(e.message ?? e).split("\n")[0];
      }
      const pass = typeof v === "string" && ok(v);
      if (!pass) failed++;
      console.log(`${pass ? "ok  " : "FAIL"} ${name}: ${v}`);
      if (shots) {
        fs.mkdirSync(shots, { recursive: true });
        await wait(300);
        fs.writeFileSync(path.join(shots, `electron-${name.replace(/ /g, "-")}.png`), (await wc.capturePage()).toPNG());
      }
    }
    if (violations.length) failed++, console.log(`FAIL CSP violations:\n  ${violations.join("\n  ")}`);
    else console.log("ok   no CSP violations");
  } catch (e) {
    failed++;
    console.log(`FAIL ${e && e.stack ? e.stack : e}`);
  } finally {
    app.exit(failed ? 1 : 0);
  }
});
