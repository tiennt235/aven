import { isLoopback, type Store } from "./store.js";

/** How a localhost URL from a remote machine reached the host. */
export interface Reached {
  url: string;
  /** Set when a forward carries it: the machine's port and the host's. */
  forward?: { host: string; remotePort: number; localPort: number; reused: boolean } | undefined;
}

/**
 * Makes a URL a session printed on a machine reachable from the host: a
 * localhost URL on a remote machine gets a host port forward and is
 * rewritten to it, keeping path, query and fragment. Other URLs pass
 * through ("0.0.0.0" becomes 127.0.0.1, which browsers can open).
 *
 * Unless the user turned on auto-forward for the machine, the forward is
 * temporary (not saved). When the machine asked for it, it takes any free
 * local port rather than the one the machine named; when the user did
 * (userOpened: a link clicked in a terminal), it takes the same number
 * when free, else the next one up. An existing forward is reused.
 */
export async function reachFromHost(raw: string, machineId: string, hostStore: Store, userOpened = false): Promise<Reached> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { url: raw };
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !isLoopback(u.hostname)) return { url: raw };
  const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  if (!machineId) {
    if (u.hostname === "0.0.0.0" || u.hostname === "[::]") u.hostname = "127.0.0.1";
    return { url: u.toString() };
  }
  const host = u.hostname;
  const reused = !!hostStore.forwardOf(machineId, port);
  const fw = hostStore.getState().autoForward.has(machineId)
    ? await hostStore.startPortForward(machineId, port)
    : await hostStore.startTemporaryForward(machineId, port, userOpened);
  const local = new URL(fw.localUrl || `http://127.0.0.1:${fw.localPort}`);
  u.hostname = local.hostname;
  u.port = local.port;
  return { url: u.toString(), forward: { host, remotePort: port, localPort: fw.localPort, reused } };
}

/** reachFromHost's URL alone, for a URL the machine asked to open. */
export async function hostReachable(raw: string, machineId: string, hostStore: Store): Promise<string> {
  return (await reachFromHost(raw, machineId, hostStore)).url;
}

/**
 * What to tell the user after a terminal link was forwarded, or null when
 * the port kept its number on a forward that already existed:
 * "localhost:3000 on devbox → localhost:3001 here (3000 is in use)".
 */
export function forwardNotice(f: NonNullable<Reached["forward"]>, machine: string): string | null {
  const from = `${f.host}:${f.remotePort} on ${machine}`;
  if (f.localPort === f.remotePort) return f.reused ? null : `Forwarded ${from} to localhost:${f.localPort} here`;
  const why = f.reused ? "already forwarded" : `${f.remotePort} is in use`;
  return `${from} → localhost:${f.localPort} here (${why})`;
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
