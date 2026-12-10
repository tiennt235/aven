import { createContext } from "react";
import type { AvenClient } from "@aven/protocol";
import { CHUNK } from "./files.js";
import { pasteSafe } from "./paste.js";

/**
 * Images pasted and files dropped into a terminal go to the session's
 * machine as files, and the terminal gets their paths. Agent CLIs (Claude
 * Code, Codex) read an image given as a path; their own Ctrl+V reads the
 * clipboard of the machine they run on, which for a remote is not this one.
 *
 * Clipboard images: ~/.cache/aven/paste/<yyyymmdd-hhmmss>-<4 hex>.png.
 * Dropped files keep their names in a folder of their own:
 * ~/.cache/aven/paste/<yyyymmdd-hhmmss>-<4 hex>/<name>.
 * avend deletes what is older than 7 days (files.RunPasteCleanup).
 */
export const PASTE_DIR = "~/.cache/aven/paste";
export const PASTE_MAX_BYTES = 20 * 1024 * 1024;

/** What terminals need from the shell around them; App provides it. */
export interface TerminalEnv {
  /** Desktop: the clipboard's image as PNG bytes (Electron clipboard in main), null when it has none. */
  readClipboardImage?: (() => Promise<Uint8Array | null>) | undefined;
  /** Desktop: whether the clipboard holds an image, without reading it. */
  clipboardHasImage?: (() => Promise<boolean>) | undefined;
  /** Desktop: the host path of a File dropped from the OS. */
  hostPathForFile?: ((f: File) => string | null) | undefined;
  toast?: ((t: { text: string; bad?: boolean }) => void) | undefined;
  machineLabel?: ((machineId: string) => string) | undefined;
  /**
   * A link clicked in a terminal: open it in the host's browser, Aven's
   * browser pane, or ("default") where Settings › openUrlsIn says. A
   * localhost link on a remote machine is forwarded first.
   */
  openLink?: ((url: string, where: "system" | "aven" | "default", from: { machineId: string; sessionId: string }) => void) | undefined;
  /** Copies text through the shell's clipboard. */
  copyText?: ((text: string) => Promise<void>) | undefined;
}

export const TerminalEnvContext = createContext<TerminalEnv>({});

/** One thing to paste: an image from the clipboard (no name) or a dropped file. */
export interface PasteItem {
  blob: Blob;
  /** The dropped file's name; undefined for a clipboard image (it gets a generated one). */
  name?: string | undefined;
}

const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

export function isPastableImage(type: string): boolean {
  return type in IMAGE_EXT;
}

/** 20261209-143005-a3f9: local time, then 4 random hex digits. */
export function pasteStamp(d = new Date(), rand: () => number = Math.random): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const hex = Math.floor(rand() * 0x10000)
    .toString(16)
    .padStart(4, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${hex}`;
}

/** The path as one shell word: as is when it has nothing special, else in single quotes. */
export function shellQuote(p: string): string {
  if (/^[\w@%+=:,./~-]+$/.test(p)) return p;
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

/**
 * What goes into the terminal for these paths: space-separated words, then a
 * space. No Enter. A path can carry a name from the drop or the remote, so it
 * goes through pasteSafe like other outside text: no control key or
 * paste marker gets through. term.paste brackets it when the program asked.
 * Hidden Unicode stays: without it the path would name another file.
 */
export function pasteText(paths: string[]): string {
  return `${pasteSafe(paths.map(shellQuote).join(" "), { hidden: false }).text} `;
}

/** A name a dropped file can take as one path segment. */
function safeName(name: string): string {
  const n = name.replace(/[/\\\0]/g, "_").trim();
  return n && n !== "." && n !== ".." ? n : "file";
}

/** "3.4 MB" */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function abortError(): Error {
  const e = new Error("Upload cancelled");
  e.name = "AbortError";
  return e;
}

/**
 * Uploads items to the client's machine: the folder 0700, each file 0600,
 * in CHUNK-sized writes so a slow link shows progress and can be cancelled
 * between chunks (the partial file is then deleted). Resolves with the
 * absolute paths the daemon wrote, in order.
 */
export async function uploadPaste(
  client: AvenClient,
  items: PasteItem[],
  opts: { signal?: AbortSignal | undefined; onProgress?: ((done: number, total: number) => void) | undefined; now?: Date } = {},
): Promise<string[]> {
  const { signal, onProgress } = opts;
  const stamp = pasteStamp(opts.now);
  const total = items.reduce((n, i) => n + i.blob.size, 0);
  const dropped = items.some((i) => i.name !== undefined);
  const folder = dropped ? `${PASTE_DIR}/${stamp}` : PASTE_DIR;
  await client.makeDir(PASTE_DIR, true, 0o700);
  if (folder !== PASTE_DIR) await client.makeDir(folder, false, 0o700);
  const paths: string[] = [];
  let done = 0;
  let current = "";
  try {
    for (const [n, item] of items.entries()) {
      const name =
        item.name !== undefined ? safeName(item.name) : `${items.length > 1 ? `${stamp}-${n + 1}` : stamp}.${IMAGE_EXT[item.blob.type] ?? "png"}`;
      current = `${folder}/${name}`;
      let offset = 0;
      let path = "";
      do {
        if (signal?.aborted) throw abortError();
        const data = new Uint8Array(await item.blob.slice(offset, offset + CHUNK).arrayBuffer());
        const e = await client.writeFile({ path: current, data, offset: BigInt(offset), truncate: offset === 0, mode: 0o600 });
        path = e.path;
        offset += data.length;
        done += data.length;
        onProgress?.(done, total);
      } while (offset < item.blob.size);
      paths.push(path || current);
    }
    return paths;
  } catch (e) {
    if (signal?.aborted) {
      // Best effort: what this paste left behind goes now, not in a week.
      await client.deletePath(dropped ? folder : current, dropped).catch(() => {});
      throw abortError();
    }
    throw e;
  }
}

/** Web clients: an image from the async clipboard API, where the browser allows it. */
export async function readBrowserClipboardImage(): Promise<Blob | null> {
  const read = globalThis.navigator?.clipboard?.read?.bind(navigator.clipboard);
  if (!read) return null;
  try {
    for (const item of await read()) {
      const type = item.types.find(isPastableImage);
      if (type) return await item.getType(type);
    }
  } catch {
    // Permission refused or no clipboard access.
  }
  return null;
}

/** Web clients: whether the clipboard has an image, asked only when reading it needs no prompt. */
export async function browserClipboardHasImage(): Promise<boolean> {
  try {
    const p = await globalThis.navigator?.permissions?.query({ name: "clipboard-read" as PermissionName });
    if (p?.state !== "granted") return false;
    const items = await navigator.clipboard.read();
    return items.some((i) => i.types.some(isPastableImage));
  } catch {
    return false;
  }
}
