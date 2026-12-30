import { extOf, joinPath } from "./files.js";
import type { Store } from "./store.js";

/** Files that open rendered in the browser; their source opens only to edit (or at a line). */
export function isHtml(path: string): boolean {
  return ["html", "htm"].includes(extOf(path));
}

export interface ServedFile {
  machine: string;
  /** Absolute, on that machine. */
  path: string;
}

/**
 * HTML files the host daemon serves for the browser (open_file_preview),
 * and which file a served URL shows: the page itself or one it links to.
 */
export class HtmlPreviews {
  /** By base URL. A daemon that restarted serves the same folder at another one. */
  private readonly served = new Map<string, { machine: string; root: string }>();

  constructor(private readonly host: Store) {}

  /** The URL of a file on machine ("" for the host), with links reaching as far as root (its worktree). */
  async open(machine: string, path: string, root: string): Promise<string> {
    const p = await this.host.openFilePreview(machine, path, root);
    // A paired device gets a path on the origin it is connected to.
    const abs = (u: string) => new URL(u, window.location.href).toString();
    this.served.set(abs(p.baseUrl), { machine, root: p.root });
    return abs(p.url);
  }

  /** The file a URL shows; null for a page Aven does not serve. */
  fileOf(url: string): ServedFile | null {
    for (const [base, { machine, root }] of this.served) {
      if (!url.startsWith(base)) continue;
      let rel = url.slice(base.length).replace(/[?#].*$/, "");
      if (rel === "" || rel.endsWith("/")) rel += "index.html";
      try {
        const path = joinPath(root, decodeURIComponent(rel));
        return { machine, path: /^[a-z]:\\/i.test(root) ? path.replaceAll("/", "\\") : path };
      } catch {
        return null;
      }
    }
    return null;
  }
}
