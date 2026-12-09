// Harness stand-ins for the desktop shell: an iframe placed where Electron
// would place a WebContentsView, and a fake headless Chromium that paints
// screencast frames.
import type { BrowserHost, WebTabEvent } from "../../browserHost.js";
import { FakeCdpBrowser } from "../fakeCdp.js";

export function iframeBrowserHost(): BrowserHost {
  const frames = new Map<string, HTMLIFrameElement>();
  const subs = new Set<(e: WebTabEvent) => void>();
  const emit = (e: WebTabEvent) => subs.forEach((cb) => cb(e));
  const state = (tabId: string, url: string, title: string, loading: boolean) =>
    emit({ type: "state", tabId, url, title, loading, canGoBack: false, canGoForward: false });
  const load = (tabId: string, url: string) => {
    const f = frames.get(tabId);
    if (!f || !url) return;
    state(tabId, url, "", true);
    f.srcdoc = fakePage(url);
    setTimeout(() => state(tabId, url, pageTitle(url), false), 400);
  };
  return {
    create(tabId, url) {
      const f = document.createElement("iframe");
      // Above all page UI, like a native view; the UI hides it under menus and dialogs.
      f.style.cssText = "position:fixed;border:0;display:none;background:#fff;z-index:80";
      document.body.appendChild(f);
      frames.set(tabId, f);
      load(tabId, url);
    },
    navigate: load,
    back() {},
    forward() {},
    reload(tabId) {
      const f = frames.get(tabId);
      if (f) f.srcdoc = f.srcdoc;
    },
    toggleDevTools() {},
    close(tabId) {
      frames.get(tabId)?.remove();
      frames.delete(tabId);
    },
    setBounds(tabId, b) {
      const f = frames.get(tabId);
      if (!f) return;
      if (!b) return void (f.style.display = "none");
      Object.assign(f.style, { display: "block", left: `${b.x}px`, top: `${b.y}px`, width: `${b.width}px`, height: `${b.height}px` });
    },
    onEvent(cb) {
      subs.add(cb);
      return () => subs.delete(cb);
    },
  };
}

function pageTitle(url: string): string {
  const u = new URL(url);
  return u.port === "5173" || u.port.startsWith("41") ? "Aven login · Vite" : u.host;
}

function fakePage(url: string): string {
  return `<!doctype html><html><body style="margin:0;font:15px system-ui,sans-serif;color:#1d1c1a;background:#fafaf7">
<header style="display:flex;align-items:center;gap:12px;padding:14px 24px;background:#2f6f5e;color:#fff"><b>acme</b><span style="opacity:.8">Dashboard</span><span style="margin-left:auto;opacity:.8">${url}</span></header>
<main style="max-width:420px;margin:56px auto;padding:28px;background:#fff;border:1px solid #ddd;border-radius:10px">
<h2 style="margin:0 0 16px">Sign in</h2>
<label>Email<input style="display:block;width:100%;box-sizing:border-box;margin:6px 0 14px;padding:8px;border:1px solid #ccc;border-radius:6px" value="dev@example.com"></label>
<label>Password<input type="password" style="display:block;width:100%;box-sizing:border-box;margin:6px 0 18px;padding:8px;border:1px solid #ccc;border-radius:6px" value="secret"></label>
<button style="width:100%;padding:10px;border:0;border-radius:6px;background:#2f6f5e;color:#fff;font-weight:600">Continue</button>
</main></body></html>`;
}

/** A headless browser whose frames are drawn: a page with the current URL. */
export function paintedCdpBrowser(): FakeCdpBrowser {
  const c = document.createElement("canvas");
  c.width = 1280;
  c.height = 800;
  return new FakeCdpBrowser((b) => {
    const g = c.getContext("2d")!;
    g.fillStyle = "#f4f6fb";
    g.fillRect(0, 0, 1280, 800);
    g.fillStyle = "#1f2937";
    g.fillRect(0, 0, 1280, 64);
    g.fillStyle = "#fff";
    g.font = "600 24px sans-serif";
    g.fillText("API admin", 32, 41);
    g.font = "16px monospace";
    g.fillStyle = "#9ca3af";
    g.fillText(b.url, 220, 40);
    g.fillStyle = "#111827";
    g.font = "600 30px sans-serif";
    g.fillText("Cache hit rate", 48, 130);
    const bars = [62, 71, 68, 80, 86, 91, 89, 94];
    bars.forEach((v, i) => {
      g.fillStyle = "#3b82f6";
      g.fillRect(64 + i * 140, 700 - v * 5.5, 96, v * 5.5);
      g.fillStyle = "#374151";
      g.font = "16px sans-serif";
      g.fillText(`${v}%`, 92 + i * 140, 690 - v * 5.5);
    });
    return c.toDataURL("image/jpeg", 0.8).split(",")[1]!;
  });
}
