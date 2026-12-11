// ?files: the fix-login worktree holds one file of every preview type (under preview/) and binary changes
// in Changes: the untracked app icon from the owner's report, a modified, an added and a deleted image,
// and an untracked font. JPEG, WebP and WebM are drawn here at load (a canvas and MediaRecorder);
// the rest are the committed fixtures (../fixtures/make.mjs).
import type { FakeDaemon } from "../fakeDaemon.js";

const fixtures = import.meta.glob("../fixtures/*", { query: "?url", import: "default", eager: true }) as Record<string, string>;

async function bytes(name: string): Promise<Uint8Array> {
  const url = fixtures[`../fixtures/${name}`];
  if (!url) throw new Error(`no fixture ${name}`);
  // Vite inlines small assets as data: URLs; decode them here (a CSP's connect-src would refuse fetching one).
  const m = /^data:[^,]*?(;base64)?,(.*)$/s.exec(url);
  if (m) return m[1] ? Uint8Array.from(atob(m[2]!), (c) => c.charCodeAt(0)) : new TextEncoder().encode(decodeURIComponent(m[2]!));
  return new Uint8Array(await (await fetch(url)).arrayBuffer());
}

function scene(c: OffscreenCanvas | HTMLCanvasElement, t = 0): void {
  const g = c.getContext("2d") as CanvasRenderingContext2D;
  const { width: w, height: h } = c;
  const sky = g.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, "#9fb8a6");
  sky.addColorStop(1, "#e9efe4");
  g.fillStyle = sky;
  g.fillRect(0, 0, w, h);
  g.fillStyle = "#4a6844";
  g.beginPath();
  g.moveTo(0, h);
  for (let x = 0; x <= w; x += 8) g.lineTo(x, h * 0.62 + Math.sin(x / 60 + t) * h * 0.06);
  g.lineTo(w, h);
  g.fill();
  g.fillStyle = "#d6ad70";
  g.beginPath();
  g.arc(w * (0.2 + 0.6 * ((t / 6) % 1)), h * 0.28, h * 0.09, 0, Math.PI * 2);
  g.fill();
}

async function drawn(type: "image/jpeg" | "image/webp", w: number, h: number): Promise<Uint8Array> {
  const c = new OffscreenCanvas(w, h);
  scene(c);
  return new Uint8Array(await (await c.convertToBlob({ type, quality: 0.85 })).arrayBuffer());
}

/** A second of video from a canvas, as WebM; empty when MediaRecorder is missing. */
async function recorded(): Promise<Uint8Array> {
  if (typeof MediaRecorder === "undefined") return new Uint8Array();
  const c = document.createElement("canvas");
  c.width = 320;
  c.height = 180;
  const stream = c.captureStream(24);
  const rec = new MediaRecorder(stream, { mimeType: "video/webm" });
  const parts: Blob[] = [];
  rec.ondataavailable = (e) => parts.push(e.data);
  const done = new Promise<void>((r) => (rec.onstop = () => r()));
  rec.start();
  const t0 = performance.now();
  await new Promise<void>((r) => {
    const tick = () => {
      const t = (performance.now() - t0) / 1000;
      scene(c, t * 3);
      if (t < 1.2) requestAnimationFrame(tick);
      else r();
    };
    tick();
  });
  rec.stop();
  await done;
  return new Uint8Array(await new Blob(parts, { type: "video/webm" }).arrayBuffer());
}

export async function seedFiles(daemon: FakeDaemon): Promise<void> {
  const wt = [...daemon.worktrees.values()].find((w) => w.branch === "fix-login");
  if (!wt) return;
  const root = wt.path;
  const put = (p: string, d: Uint8Array | string) => daemon.fs.put(`${root}/${p}`, d);
  const icon = await bytes("icon-512.png");
  const oldIcon = await bytes("icon-512-old.png");
  const font = await bytes("Inter.woff2");

  // Changes: what the owner saw, and the other image cases.
  put("apps/desktop/build/icons/512x512.png", icon);
  put("assets/icon.png", icon);
  daemon.gitFiles.set(`${wt.id}::assets/icon.png`, oldIcon);
  put("docs/logo-dark.png", icon);
  daemon.gitFiles.set(`${wt.id}::docs/logo-dark.png`, icon);
  daemon.gitFiles.set(`${wt.id}:HEAD:assets/banner.png`, oldIcon);
  put("assets/fonts/Inter.woff2", font);
  const bin = (p: string, a = `a/${p}`, b = `b/${p}`) => `diff --git a/${p} b/${p}\nBinary files ${a} and ${b} differ\n`;
  daemon.gitDiffs.set(`${wt.id}:work:apps/desktop/build/icons/512x512.png`, bin("apps/desktop/build/icons/512x512.png", "/dev/null"));
  daemon.gitDiffs.set(`${wt.id}:work:assets/icon.png`, bin("assets/icon.png"));
  daemon.gitDiffs.set(`${wt.id}:staged:docs/logo-dark.png`, `new file mode 100644\n${bin("docs/logo-dark.png", "/dev/null")}`);
  daemon.gitDiffs.set(`${wt.id}:staged:assets/banner.png`, `deleted file mode 100644\n${bin("assets/banner.png", undefined, "/dev/null")}`);
  daemon.gitDiffs.set(`${wt.id}:work:assets/fonts/Inter.woff2`, bin("assets/fonts/Inter.woff2", "/dev/null"));
  const ch = (path: string, status: string, code: string) => ({ path, status, code, added: -1, removed: -1, binary: true });
  daemon.gitChanges.set(wt.id, {
    staged: [ch("docs/logo-dark.png", "A", "A."), ch("assets/banner.png", "D", "D.")],
    unstaged: [ch("assets/icon.png", "M", ".M")],
    untracked: [ch("apps/desktop/build/icons/512x512.png", "?", "??"), ch("assets/fonts/Inter.woff2", "?", "??")],
  });

  // One file of each viewer type.
  for (const name of ["icon-512.png", "logo.svg", "guide.pdf", "tone.wav", "usage.csv", "usage.tsv", "report.docx", "report-macros.docm", "locked.docx", "budget.xlsx", "budget.ods", "budget-macros.xlsm", "roadmap.pptx", "Inter.woff2", "bundle.zip", "avend", "app.icns"]) {
    put(`preview/${name}`, await bytes(name));
  }
  put("preview/ICON.PNG", icon);
  put("preview/photo.jpg", await drawn("image/jpeg", 960, 540));
  put("preview/photo.webp", await drawn("image/webp", 640, 360));
  const webm = await recorded();
  if (webm.length > 0) put("preview/clip.webm", webm);
  put("preview/Makefile", "build:\n\tgo build ./...\n\ntest:\n\tgo test ./...\n");
  put("preview/.env.example", "AVEN_HOME=~/.aven\nAVEN_LOG=info\n");
  put("preview/LICENSE", "Apache License\nVersion 2.0, January 2004\n");
  put("preview/config.json", JSON.stringify({ name: "aven", remotes: ["linux", "macos"], port: 7420, debug: false }, null, 2) + "\n");
  put("preview/pnpm-lock.lock", "lockfileVersion: '9.0'\n");
}
