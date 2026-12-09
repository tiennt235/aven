import { isLoopback, type Store } from "./store.js";

/**
 * Makes a URL a session printed on a machine reachable from the host: a
 * localhost URL on a remote machine gets a host port forward and is
 * rewritten to it, keeping path, query and fragment. Other URLs pass
 * through ("0.0.0.0" becomes 127.0.0.1, which browsers can open).
 *
 * The machine asked for this, not the user: unless the user turned on
 * auto-forward for it, the forward is temporary (not saved, on a free
 * local port rather than the one the machine named).
 */
export async function hostReachable(raw: string, machineId: string, hostStore: Store): Promise<string> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !isLoopback(u.hostname)) return raw;
  const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  if (!machineId) {
    if (u.hostname === "0.0.0.0" || u.hostname === "[::]") u.hostname = "127.0.0.1";
    return u.toString();
  }
  const fw = hostStore.getState().autoForward.has(machineId)
    ? await hostStore.startPortForward(machineId, port)
    : await hostStore.startTemporaryForward(machineId, port);
  const local = new URL(fw.localUrl || `http://127.0.0.1:${fw.localPort}`);
  u.hostname = local.hostname;
  u.port = local.port;
  return u.toString();
}

/**
 * What a session or agent may ask Aven to open: http, https and mailto.
 * file: and other schemes would go to whatever program the OS picks for
 * them, which could run something on this computer.
 */
export function isOpenable(url: string): boolean {
  try {
    return ["http:", "https:", "mailto:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/**
 * What Aven itself opens outside the app: the above, plus Obsidian's "open
 * a note" action (obsidian://open?vault=…&file=…) from the knowledge graph.
 * The desktop main process checks the same before it opens anything.
 */
export function isExternal(url: string): boolean {
  if (isOpenable(url)) return true;
  try {
    const u = new URL(url);
    return u.protocol === "obsidian:" && u.host === "open" && (u.pathname === "" || u.pathname === "/");
  } catch {
    return false;
  }
}

export function isWebUrl(url: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** What the user typed in an address bar, as a URL: "localhost:3000" → "http://localhost:3000/". */
export function normalizeAddress(text: string): string {
  const t = text.trim();
  if (!t) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || t.startsWith("about:")) return t;
  const local = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(t) || /^[\w.-]+:\d+(\/|$)/.test(t);
  return `${local ? "http" : "https"}://${t}`;
}
